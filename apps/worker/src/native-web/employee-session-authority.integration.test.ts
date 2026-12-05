import { randomUUID } from 'node:crypto';
import type { DEntryAccountHostKey, RequestContext } from '@allrice/contracts';
import * as accountDb from '@allrice/database';
import {
  authenticateSession,
  createChatSession,
  createEmployeeInstance,
  createSession,
  dEntryReleasePolicyKey,
  readDEntryEmployeeSessionOrigin,
  revokeSession,
} from '@allrice/database';
import type { DEntryEmployeeSessionNativePort } from '@allrice/d-entry-principal/policy';
import type { Context } from '@deepseek-ai/cordis';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import * as database from '../../../../packages/database/src/core/client.ts';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { createAccountHostTaskRuntime } from './account-host/tasks.js';
import { createEmployeeSessionAuthority } from './employee-session-authority.js';
import { createNativeEmployeeSessionPort } from './employee-session-native.js';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;

it('reattaches a verified blank native birth instead of creating a second Session', async () => {
  const sessionId = randomUUID();
  const workspaceId = randomUUID();
  const agentPreset = 'recipient-revision-one';
  const path = '/work/employees/' + randomUUID();
  const attachSession = vi.fn(async () => {});
  const create = vi.fn();
  const context = {
    effect() {},
    sessions: { get: () => undefined },
    sessionPersistence: { stat: async () => ({ header: { id: sessionId } }) },
    sessionController: {
      create,
      inspect: async () => ({ meta: { cwd: path, agentPreset }, events: [] }),
    },
    workspaceRegistry: {
      get: () => ({ path, attachSession }),
      archivedSessionIds: [],
    },
  } as unknown as Context;
  const port = createNativeEmployeeSessionPort(context, []);
  await expect(
    port.create({ sessionId, workspaceId, agentPreset }),
  ).resolves.toEqual({ sessionId, agentPreset });
  await expect(
    port.create({ sessionId, workspaceId, agentPreset: 'another-preset' }),
  ).rejects.toThrow('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
  expect(attachSession).toHaveBeenCalledExactlyOnceWith(sessionId);
  expect(create).not.toHaveBeenCalled();
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function nativeFixture() {
  const sessions = new Map<
    string,
    Awaited<ReturnType<DEntryEmployeeSessionNativePort['inspect']>>
  >();
  const paths = new Map<string, string>();
  const preset = vi.fn<DEntryEmployeeSessionNativePort['ensurePreset']>(
    async () => {},
  );
  const create = vi.fn<DEntryEmployeeSessionNativePort['create']>(
    async ({ workspaceId, agentPreset, sessionId = randomUUID() }) => {
      if (sessions.has(sessionId)) {
        if (sessions.get(sessionId)?.agentPreset !== agentPreset)
          throw Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
        return { sessionId, agentPreset };
      }
      sessions.set(sessionId, {
        nativeSessionId: sessionId,
        parentNativeSessionId: null,
        nativeWorkspaceId: workspaceId,
        cwd: paths.get(workspaceId),
        agentPreset,
        liveAgentPreset: agentPreset,
        started: false,
        subagent: false,
      });
      return { sessionId, agentPreset };
    },
  );
  const select = vi.fn<DEntryEmployeeSessionNativePort['selectBlankPreset']>(
    async (id, agentPreset) => {
      const current = sessions.get(id)!;
      if (current.started) throw Error('agent-preset/locked');
      sessions.set(id, {
        ...current,
        agentPreset,
        liveAgentPreset: agentPreset,
      });
    },
  );
  const port: DEntryEmployeeSessionNativePort = {
    ensurePreset: preset,
    create,
    inspect: async (id) => sessions.get(id)!,
    selectBlankPreset: select,
  };
  return {
    authority: createEmployeeSessionAuthority(port),
    port,
    sessions,
    paths,
    create,
    select,
    preset,
  };
}

suite('MET-299 account Host employee origin on real PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;

  beforeAll(async () => {
    vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', 'sha256:' + 'a'.repeat(64));
    fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
  }, 120_000);

  afterAll(async () => {
    try {
      await fixture?.close();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it(
    'pins birth ownership and preset, rejects forged dispatch, and preserves old and sibling drafts after a revision',
    { timeout: 30_000 },
    async () => {
      const { db } = fixture;
      const f = await createRunAuthorityFixture(db, { configure: false });
      const login = await createSession(f.user);
      const context = await authenticateSession(login.token, {
        organizationId: f.org,
        workspaceId: f.workspace,
      });
      if (!context) throw Error('fixture_login');
      await db`insert into allrice_settings(scope_type,key,value)
      values ('system',${dEntryReleasePolicyKey},${db.json({
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections: [{ organizationId: f.org, personId: f.user }],
      })})`;
      const host = {
        organizationId: f.org,
        personId: f.user,
        vmId: randomUUID(),
        instanceId: randomUUID(),
        leaseEpoch: 1,
      };

      const n = nativeFixture();
      const signal = new AbortController().signal;
      const employee = (name: string) =>
        createEmployeeInstance(context, {
          expectedOwnerId: f.user,
          workspaceId: f.workspace,
          requestId: randomUUID(),
          profile: { name },
        });
      type Employee = Awaited<ReturnType<typeof employee>>;
      async function thread(value: Employee, workspace = randomUUID()) {
        const root = await createChatSession(
          context!,
          {
            workspaceId: f.workspace,
            employeeInstanceId: value.id,
            title: 'Stage A test',
          },
          { executionGeneration: '4.0' },
        );
        const target = {
          organizationId: f.org,
          personId: f.user,
          vmId: host.vmId,
          workspaceId: f.workspace,
          employeeInstanceId: value.id,
          threadId: root.id,
          nativeWorkspaceId: workspace,
          cwd: '/work/employees/' + value.id,
        };
        n.paths.set(workspace, target.cwd);
        return target;
      }
      const employeeA = await employee('Stage A original');
      const employeeB = await employee('Stage A sibling');
      await db`insert into person_virtual_machines
      (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
      values (${host.personId},${host.vmId},${host.organizationId},'running','warm',true,${host.instanceId},1,'{}')`;
      const targetA = await thread(employeeA);
      const targetB = await thread(employeeB);
      const a = await n.authority.open(context, host, targetA, signal);
      const b = await n.authority.open(context, host, targetB, signal);
      expect(a.preset.agentPreset).not.toBe(b.preset.agentPreset);
      expect((await readDEntryEmployeeSessionOrigin(a))?.binding).toEqual(a);
      expect(
        await readDEntryEmployeeSessionOrigin({
          ...a,
          organizationId: randomUUID(),
        }),
      ).toBeNull();
      expect(
        await readDEntryEmployeeSessionOrigin({ ...a, vmId: randomUUID() }),
      ).toBeNull();

      const send = vi.fn(async (id: string) => ({ accepted: id }));
      await expect(
        n.authority.dispatch(
          context,
          host,
          targetA,
          b.nativeSessionId,
          signal,
          send,
        ),
      ).rejects.toThrow('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
      await expect(
        n.authority.open(context, host, targetB, signal, a.nativeSessionId),
      ).rejects.toThrow('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
      expect(send).not.toHaveBeenCalled();

      const observedA = n.sessions.get(a.nativeSessionId)!;
      n.sessions.set(a.nativeSessionId, {
        ...observedA,
        agentPreset: 'standard',
        liveAgentPreset: 'standard',
      });
      await expect(
        n.authority.dispatch(
          context,
          host,
          targetA,
          a.nativeSessionId,
          signal,
          send,
        ),
      ).resolves.toEqual({ accepted: a.nativeSessionId });
      expect(n.select).toHaveBeenCalledExactlyOnceWith(
        a.nativeSessionId,
        a.preset.agentPreset,
        signal,
      );
      n.sessions.set(a.nativeSessionId, {
        ...observedA,
        started: true,
        liveAgentPreset: 'standard',
      });
      await expect(
        n.authority.dispatch(
          context,
          host,
          targetA,
          a.nativeSessionId,
          signal,
          send,
        ),
      ).rejects.toThrow('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
      expect(n.select).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
      n.sessions.set(a.nativeSessionId, { ...observedA, started: true });

      const childId = randomUUID();
      n.sessions.set(childId, {
        ...observedA,
        nativeSessionId: childId,
        parentNativeSessionId: a.nativeSessionId,
        subagent: true,
      });
      await expect(
        n.authority.inherit(
          context,
          host,
          targetB,
          b.nativeSessionId,
          childId,
          signal,
        ),
      ).rejects.toThrow('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
      const child = await n.authority.inherit(
        context,
        host,
        targetA,
        a.nativeSessionId,
        childId,
        signal,
      );
      expect(child.preset).toEqual(a.preset);
      await expect(
        db`update allrice_d_entry_employee_sessions set preset_id=${b.preset.agentPreset} where native_session_id=${a.nativeSessionId}`,
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        db`update allrice_d_entry_employee_presets set instructions='replacement' where id=${a.preset.agentPreset}`,
      ).rejects.toMatchObject({ code: '23514' });

      await db`update allrice_employee_instances set revision=revision+1,
      profile=profile || '{"name":"Stage A upgraded"}'::jsonb where id=${employeeA.id}`;
      const targetNext = await thread(employeeA, targetA.nativeWorkspaceId);
      const next = await n.authority.open(context, host, targetNext, signal);
      expect(next.preset.agentPreset).not.toBe(a.preset.agentPreset);
      expect(
        (await readDEntryEmployeeSessionOrigin(next))?.preset.instructions,
      ).toContain('Stage A upgraded');
      expect(
        (await readDEntryEmployeeSessionOrigin(a))?.preset.instructions,
      ).toContain('Stage A original');
      await expect(
        n.authority.open(context, host, targetA, signal, a.nativeSessionId),
      ).resolves.toEqual(a);
      await expect(
        n.authority.dispatch(
          context,
          host,
          targetB,
          b.nativeSessionId,
          signal,
          send,
        ),
      ).resolves.toEqual({ accepted: b.nativeSessionId });
      expect(n.sessions.get(b.nativeSessionId)?.liveAgentPreset).toBe(
        b.preset.agentPreset,
      );
      await expect(
        n.authority.dispatch(
          context,
          { ...host, leaseEpoch: 2 },
          targetA,
          a.nativeSessionId,
          signal,
          send,
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      const raced = await thread(employeeA, targetA.nativeWorkspaceId);
      const entered = gate();
      const release = gate();
      const allocate = n.create.getMockImplementation()!;
      n.create.mockImplementationOnce(async (request) => {
        entered.resolve();
        await release.promise;
        return allocate(request);
      });
      const first = n.authority.open(context, host, raced, signal);
      try {
        await Promise.race([entered.promise, first]);
        const onlyCreate = n.create.mock.calls.length;
        await expect(
          n.authority.open(context, host, raced, signal),
        ).rejects.toThrow('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
        expect(n.create).toHaveBeenCalledTimes(onlyCreate);
      } finally {
        release.resolve();
        await first;
      }
      await expect(
        n.authority.open(context, host, raced, signal),
      ).resolves.toEqual(await first);

      const unsent = await thread(employeeA, targetA.nativeWorkspaceId);
      n.preset.mockRejectedValueOnce(
        Error('native preset was temporarily unavailable'),
      );
      const beforeUnsent = n.create.mock.calls.length;
      await expect(
        n.authority.open(context, host, unsent, signal),
      ).rejects.toThrow('native preset was temporarily unavailable');
      expect(n.create).toHaveBeenCalledTimes(beforeUnsent);
      await expect(
        n.authority.open(context, host, unsent, signal),
      ).resolves.toMatchObject({ threadId: unsent.threadId });

      const unknown = await thread(employeeA, targetA.nativeWorkspaceId);
      n.create.mockRejectedValueOnce(Error('native create ACK lost'));
      await expect(
        n.authority.open(context, host, unknown, signal),
      ).rejects.toThrow('native create ACK lost');
      const afterLoss = n.create.mock.calls.length;
      await expect(
        n.authority.open(context, host, unknown, signal),
      ).rejects.toThrow('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
      expect(n.create).toHaveBeenCalledTimes(afterLoss);

      await expect(
        n.authority.open(context, host, targetA, signal),
      ).resolves.toEqual(a);
      expect(n.create).toHaveBeenCalledTimes(afterLoss);
      const delegated = await thread(employeeB, targetB.nativeWorkspaceId);
      const beforeDelegation = n.sessions.size;
      const operationId = delegated.threadId;
      n.create.mockImplementationOnce(async (request) => {
        await allocate(request);
        throw Error('native delegation create ACK lost');
      });
      const openDelegation = () =>
        n.authority.open(
          context,
          host,
          delegated,
          signal,
          undefined,
          operationId,
        );
      await expect(openDelegation()).rejects.toThrow(
        'native delegation create ACK lost',
      );
      await db`update allrice_employee_instances set revision=revision+1
        where id=${employeeB.id}`;
      await expect(openDelegation()).resolves.toMatchObject({
        employeeInstanceId: employeeB.id,
        nativeSessionId: operationId,
      });
      expect(n.sessions.size).toBe(beforeDelegation + 1);
      expect(n.create).toHaveBeenLastCalledWith(
        expect.objectContaining({
          agentPreset: b.preset.agentPreset,
          sessionId: operationId,
        }),
      );
      const unopened = await thread(employeeB, targetB.nativeWorkspaceId);
      n.create.mockRejectedValueOnce(
        Error('native request lost before create'),
      );
      const openUnopened = () =>
        n.authority.open(
          context,
          host,
          unopened,
          signal,
          undefined,
          unopened.threadId,
        );
      await expect(openUnopened()).rejects.toThrow(
        'native request lost before create',
      );
      expect(n.sessions.has(unopened.threadId)).toBe(false);
      await db`update allrice_employee_instances set revision=revision+1 where id=${employeeB.id}`;
      await expect(openUnopened()).resolves.toMatchObject({
        nativeSessionId: unopened.threadId,
        employeeInstanceId: employeeB.id,
      });

      const revised = await thread(employeeB, targetB.nativeWorkspaceId);
      const beforeRevision = n.create.mock.calls.length;
      n.preset.mockImplementationOnce(async () => {
        await db`update allrice_employee_instances set revision=revision+1,
          profile=profile || '{"name":"Updated delegation recipient"}'::jsonb
          where id=${employeeB.id}`;
      });
      const openRevised = () =>
        n.authority.open(
          context,
          host,
          revised,
          signal,
          undefined,
          revised.threadId,
        );
      await expect(openRevised()).rejects.toThrow(
        'PRINCIPAL_EMPLOYEE_SESSION_DENIED',
      );
      expect(n.create).toHaveBeenCalledTimes(beforeRevision);
      const newBirth = await openRevised();
      expect(newBirth.nativeSessionId).toBe(revised.threadId);
      expect(
        (await readDEntryEmployeeSessionOrigin(newBirth))?.preset.instructions,
      ).toContain('Updated delegation recipient');
      await revokeSession(login.token);
      await expect(
        n.authority.dispatch(
          context,
          host,
          targetA,
          a.nativeSessionId,
          signal,
          send,
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      expect(send).toHaveBeenCalledTimes(2);
    },
  );
});

suite('account prompt preparation with real PostgreSQL', () => {
  let isolated: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
  const selections: { organizationId: string; personId: string }[] = [];
  const closeTests: (() => Promise<unknown>)[] = [];
  const makeQueue = accountDb.createDEntryTaskQueue;

  beforeAll(async () => {
    vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', 'sha256:' + 'a'.repeat(64));
    isolated = await createRuntimeFixtureDatabase({
      ownSchemaOnly: true,
      ownDatabase: true,
    });
    if (!isolated.databaseUrl) throw Error('fixture database required');
    vi.spyOn(database, 'getDatabase').mockReturnValue(isolated.db);
    vi.stubEnv('DATABASE_URL', isolated.databaseUrl);
    const gate = accountDb.createDEntryCutoverGateStore(isolated.db);
    const cutover = {
      cutoverId: randomUUID(),
      generation: '42',
      fence: randomUUID(),
      plan: 'a'.repeat(64),
    };
    await gate.freeze(cutover);
    await gate.openOnce(cutover, 'b'.repeat(64), async () => 'b'.repeat(64));
  }, 120_000);

  afterEach(async () => {
    for (const close of closeTests.splice(0).reverse()) await close();
    vi.mocked(accountDb.createDEntryTaskQueue).mockRestore?.();
  });

  afterAll(async () => {
    try {
      await accountDb.closeDEntryAuthorityFeeds();
    } finally {
      try {
        if (isolated)
          expect(await isolated.close()).toMatchObject({
            isolatedDatabaseRemoved: true,
          });
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
      }
    }
  }, 30_000);

  async function setup() {
    const { db } = isolated;
    const f = await createRunAuthorityFixture(db, { configure: false });
    selections.push({ organizationId: f.org, personId: f.user });
    await db`insert into allrice_settings(scope_type,key,value)
      values ('system',${accountDb.dEntryReleasePolicyKey},${db.json({
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections,
      })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
    const login = await accountDb.createSession(f.user);
    const loaded = await accountDb.authenticateSession(login.token, {
      organizationId: f.org,
      workspaceId: f.workspace,
    });
    if (!loaded) throw Error('fixture login required');
    const context = loaded;
    const stop = new AbortController();
    const active = stop.signal;
    const host: DEntryAccountHostKey = {
      organizationId: f.org,
      personId: f.user,
      vmId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
      generation: randomUUID(),
    };
    const jobId = randomUUID();
    const employee = await accountDb.createEmployeeInstance(context, {
      expectedOwnerId: f.user,
      workspaceId: f.workspace,
      requestId: randomUUID(),
      profile: { name: '只读资料排程员' },
    });
    const thread = await accountDb.createChatSession(
      context,
      {
        workspaceId: f.workspace,
        employeeInstanceId: employee.id,
        title: '测试发送到原生回执',
      },
      { executionGeneration: '4.0' },
    );
    await db`insert into person_virtual_machines
      (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
      values (${host.personId},${host.vmId},${host.organizationId},'running','warm',true,${host.instanceId},${host.leaseEpoch},'{}')`;
    await db`insert into allrice_d_entry_account_hosts
      (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
      values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},${host.generation},'running',${jobId},clock_timestamp())`;
    const cwd = '/work/employees/' + employee.id;
    const nativeWorkspaceId = randomUUID();
    const nativeSessionId = randomUUID();
    let guestPreset: string | undefined;
    const sessions = {
      ensurePreset: vi.fn<DEntryEmployeeSessionNativePort['ensurePreset']>(
        async () => {},
      ),
      async create({ agentPreset }) {
        guestPreset = agentPreset;
        return { sessionId: nativeSessionId, agentPreset };
      },
      inspect: vi.fn<DEntryEmployeeSessionNativePort['inspect']>(
        async (id) => ({
          nativeSessionId: id,
          parentNativeSessionId: null,
          nativeWorkspaceId,
          cwd,
          agentPreset: guestPreset,
          liveAgentPreset: guestPreset,
          started: false,
          subagent: false,
        }),
      ),
      selectBlankPreset: vi.fn<
        DEntryEmployeeSessionNativePort['selectBlankPreset']
      >(async (_id, preset) => {
        guestPreset = preset;
      }),
    } satisfies DEntryEmployeeSessionNativePort;
    const binding = await createEmployeeSessionAuthority(
      sessions,
      host,
      true,
    ).open(
      context,
      host,
      {
        organizationId: host.organizationId,
        personId: host.personId,
        vmId: host.vmId,
        workspaceId: f.workspace,
        employeeInstanceId: employee.id,
        nativeWorkspaceId,
        cwd,
        threadId: thread.id,
      },
      active,
    );
    sessions.ensurePreset.mockClear();
    sessions.inspect.mockClear();

    const store = accountDb.createDEntryAccountHostStore(db, undefined, {
      requireCutover: true,
    });
    const queue = makeQueue(db, store, { requireCutover: true });
    const timings = new Map<
      string,
      { start: number; enqueue?: number; arm?: number; ack?: number }
    >();
    vi.spyOn(accountDb, 'createDEntryTaskQueue').mockImplementation(
      (...args) => {
        const actual = makeQueue(...args);
        return {
          ...actual,
          async enqueuePrompt(...args) {
            const result = await actual.enqueuePrompt(...args);
            const sample = timings.get(args[2].requestId);
            if (sample) sample.enqueue ??= performance.now();
            return result;
          },
          async arm(...args) {
            const armed = await actual.arm(...args);
            const sample = armed && timings.get(armed.requestId);
            if (sample) sample.arm = performance.now();
            return armed;
          },
        };
      },
    );

    const facts = new Map<
      string,
      {
        messageId: string;
        cursor: number;
        terminal: 'succeeded';
        scopeId: string;
      }
    >();
    let beforeOffer:
      | {
          reached: ReturnType<typeof gate>;
          release: ReturnType<typeof gate>;
        }
      | undefined;
    let cursor = 0;
    type CreateHostTask = typeof createAccountHostTaskRuntime;
    type Guest = Parameters<ReturnType<CreateHostTask>>[1];
    type Owner = Parameters<ReturnType<CreateHostTask>>[2];
    type Native = Parameters<CreateHostTask>[2];
    const invoke = vi.fn(async (requestId: string, scopeId: string) => {
      const sample = timings.get(requestId);
      if (sample) sample.ack = performance.now();
      facts.set(requestId, {
        messageId: randomUUID(),
        cursor: ++cursor,
        terminal: 'succeeded',
        scopeId,
      });
      return { ok: true, value: { accepted: true } };
    });
    const owner = {
      modelAdapterId: 'fixture-account',
      revoked: active,
      jobExited: active,
      acquirePrincipal: vi.fn<Owner['acquirePrincipal']>(
        (issue) =>
          ({
            async run() {
              const scope = {
                async invoke(call: {
                  args: { request: { requestId: string } };
                }) {
                  return invoke(call.args.request.requestId, issue.scopeId);
                },
                async close() {},
              };
              return scope as unknown as Awaited<
                ReturnType<ReturnType<Owner['acquirePrincipal']>['run']>
              >;
            },
            async close() {},
          }) as ReturnType<Owner['acquirePrincipal']>,
      ),
      observeAccountPrompt: vi.fn<Owner['observeAccountPrompt']>((wanted) => {
        const hold = beforeOffer;
        hold?.reached.resolve();
        return {
          ready: hold?.release.promise ?? Promise.resolve(),
          settled: Promise.resolve('ended' as const),
          inserted: () => facts.has(wanted.requestId),
          async readInsertedMessageId() {
            return facts.get(wanted.requestId)?.messageId;
          },
          async assertInserted(messageId, signal) {
            signal.throwIfAborted();
            expect(facts.get(wanted.requestId)?.messageId).toBe(messageId);
          },
          async assertClaimed() {
            throw Error('unexpected model claim in inbox fixture');
          },
          async confirmedReplay() {
            return !facts.has(wanted.requestId);
          },
          async close() {},
        } satisfies ReturnType<Owner['observeAccountPrompt']>;
      }),
      async readNativeActivity() {
        return { complete: true, work: new Set() };
      },
    } satisfies Pick<
      Owner,
      | 'modelAdapterId'
      | 'revoked'
      | 'jobExited'
      | 'acquirePrincipal'
      | 'observeAccountPrompt'
      | 'readNativeActivity'
    > as unknown as Owner;
    const entry = {
      host,
      owner,
      job: { jobId },
      stop,
    } as Parameters<ReturnType<CreateHostTask>>[0];
    const native = {
      async assertCarrier(_entry, _owner, signal) {
        signal.throwIfAborted();
      },
      async readInbox(_entry, id, wanted) {
        if (id !== nativeSessionId) return null;
        const fact = wanted.requestId
          ? facts.get(wanted.requestId)
          : [...facts.values()].find(
              (row) => row.messageId === wanted.messageId,
            );
        if (!fact || (wanted.scopeId && wanted.scopeId !== fact.scopeId))
          return null;
        return { ...fact, observedCursor: fact.cursor };
      },
      async antActivity() {
        return { busy: false, revision: 1 };
      },
      readStoredTeamPreference() {
        return async () => true;
      },
    } satisfies Pick<
      Native,
      'assertCarrier' | 'readInbox' | 'antActivity' | 'readStoredTeamPreference'
    >;
    const runtime = createAccountHostTaskRuntime(
      {
        store,
        configuration: { nativeMemoryEnabled: false },
      } as Parameters<CreateHostTask>[0],
      new Map([[host.personId, entry]]),
      native as unknown as Native,
    )(entry, { host, jobId, sessions } as unknown as Guest, owner);
    closeTests.push(async () => {
      beforeOffer?.release.resolve();
      await runtime.close();
    });

    function send(
      requestId: string,
      current = context,
      sessionId = nativeSessionId,
    ) {
      if (!timings.has(requestId))
        timings.set(requestId, { start: performance.now() });
      const request = {
        sessionId,
        requestId,
        content: [{ type: 'text', text: '请提醒我核对今天的研发样品。' }],
        mode: 'queue',
      };
      return runtime.prompt(
        current,
        JSON.stringify({
          type: 'client-request',
          rpcId: randomUUID(),
          method: 'session/prompt',
          payload: { args: { request } },
        }),
        AbortSignal.timeout(15_000),
      );
    }

    return {
      active,
      binding,
      context,
      db,
      host,
      queue,
      sessions,
      timings,
      invoke,
      timing(requestId: string) {
        const sample = timings.get(requestId);
        if (
          !sample ||
          sample.enqueue === undefined ||
          sample.arm === undefined ||
          sample.ack === undefined
        )
          throw Error('incomplete prompt timing');
        return {
          enqueueMs: sample.enqueue - sample.start,
          armToAckMs: sample.ack - sample.arm,
          rpcToAckMs: sample.ack - sample.start,
        };
      },
      async waitState(requestId: string, state: string) {
        await vi.waitFor(
          async () => {
            const [row] = await db`select state from allrice_d_entry_task_queue
              where person_id=${host.personId} and request_id=${requestId}`;
            expect(row?.state).toBe(state);
          },
          { timeout: 8_000 },
        );
      },
      async withdraw(current: RequestContext = context) {
        await db`update allrice_sessions set revoked_at=clock_timestamp() where id=${current.sessionId}`;
      },
      hidePreset() {
        guestPreset = undefined;
      },
      holdBeforeOffer() {
        const reached = gate();
        const release = gate();
        beforeOffer = { reached, release };
        return { reached: reached.promise, release: release.resolve };
      },
      send,
    };
  }

  it('records enqueue commit and armed native ACK for repeated prompts', async () => {
    const f = await setup();
    const samples = [];
    for (let run = 0; run < 13; run++) {
      const id = randomUUID();
      const response = await f.send(id);
      expect(await response.json()).toMatchObject({
        result: { ok: true, value: { accepted: true } },
      });
      await f.waitState(id, 'succeeded');
      if (run > 2) samples.push(f.timing(id));
    }
    expect(f.invoke).toHaveBeenCalledTimes(13);
    console.log(
      'WAVE2_ACK_TIMINGS ' +
        JSON.stringify({
          samples,
          ensurePreset: f.sessions.ensurePreset.mock.calls.length,
          inspect: f.sessions.inspect.mock.calls.length,
        }),
    );
  }, 90_000);

  it('declines cross-scope and stale roots or a withdrawn login before enqueue', async () => {
    const f = await setup();
    await expect(
      f.send(randomUUID(), { ...f.context, organizationId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    await expect(
      f.send(randomUUID(), { ...f.context, workspaceId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    await expect(
      f.send(randomUUID(), f.context, randomUUID()),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    await f.withdraw();
    await expect(f.send(randomUUID())).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    expect(
      await f.db`select id from allrice_d_entry_task_queue where person_id=${f.host.personId}`,
    ).toEqual([]);
    expect(f.invoke).not.toHaveBeenCalled();
  }, 30_000);

  it('rechecks the queued login and the login of the armed attempt before offer', async () => {
    const f = await setup();
    const secondLogin = await accountDb.createSession(f.host.personId);
    const second = await accountDb.authenticateSession(secondLogin.token, {
      organizationId: f.host.organizationId,
      workspaceId: f.binding.workspaceId,
    });
    if (!second) throw Error('second fixture login required');
    const hold = f.holdBeforeOffer();
    const id = randomUUID();
    const request = f.send(id).catch((error: unknown) => error);
    const queuedId = randomUUID();
    const queued = f.send(queuedId, second).catch((error: unknown) => error);
    try {
      await hold.reached;
      await f.waitState(id, 'dispatching');
      await f.waitState(queuedId, 'queued');
      await f.withdraw();
      await f.withdraw(second);
    } finally {
      hold.release();
    }
    expect(await request).toMatchObject({
      code: 'authorization_denied',
    });
    expect(await queued).toMatchObject({
      code: 'authorization_denied',
    });
    await f.waitState(id, 'failed');
    await f.waitState(queuedId, 'failed');
    expect(f.invoke).not.toHaveBeenCalled();
  }, 30_000);

  it.each(['root', 'employee'] as const)(
    'denies a prepared prompt when its %s is retired before offer',
    async (retired) => {
      const f = await setup();
      const hold = f.holdBeforeOffer();
      const id = randomUUID();
      const request = f.send(id);
      try {
        await hold.reached;
        if (retired === 'root')
          await f.db`delete from allrice_d_entry_employee_sessions
            where vm_id=${f.host.vmId} and native_session_id=${f.binding.nativeSessionId}`;
        else
          await f.db`update allrice_employee_instances set archived_at=clock_timestamp()
            where id=${f.binding.employeeInstanceId}`;
      } finally {
        hold.release();
      }
      expect(await (await request).json()).toMatchObject({
        result: { ok: false },
      });
      expect(f.invoke).not.toHaveBeenCalled();
    },
    30_000,
  );

  it('prevents a stale Host generation from committing a prompt', async () => {
    const f = await setup();
    await f.db`update allrice_d_entry_account_hosts set generation=${randomUUID()}
      where person_id=${f.host.personId} and generation=${f.host.generation}`;
    await expect(f.send(randomUUID())).rejects.toThrow();
    expect(
      await f.db`select id from allrice_d_entry_task_queue where person_id=${f.host.personId}`,
    ).toEqual([]);
    expect(f.invoke).not.toHaveBeenCalled();
  }, 30_000);

  it('repairs a blank preset and accepts an identical concurrent replay once', async () => {
    const f = await setup();
    f.hidePreset();
    const id = randomUUID();
    const responses = await Promise.all([f.send(id), f.send(id)]);
    for (const response of responses)
      expect(await response.json()).toMatchObject({
        result: { ok: true, value: { accepted: true } },
      });
    await f.waitState(id, 'succeeded');
    expect(f.invoke).toHaveBeenCalledOnce();
    expect(f.sessions.selectBlankPreset).toHaveBeenCalled();
    expect(
      await f.db`select id from allrice_d_entry_task_queue where person_id=${f.host.personId}`,
    ).toHaveLength(1);
  }, 30_000);
});
