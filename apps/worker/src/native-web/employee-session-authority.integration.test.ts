import { randomUUID } from 'node:crypto';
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
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from '../../../../packages/database/src/core/client.ts';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { dEntryHttpProblem } from '../d-entry/http.js';
import { prepareDelegatedInboxPrompt } from './account-host/tasks.js';
import {
  createEmployeeSessionAuthority,
  NativePromptReprepare,
} from './employee-session-authority.js';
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
      await expect(
        n.authority.prepareDispatch(
          context,
          host,
          targetB,
          b.nativeSessionId,
          signal,
        ),
      ).resolves.toMatchObject({ sessionStarted: false });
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
      const nativeInspect = vi.spyOn(n.port, 'inspect');
      const presetCalls = n.preset.mock.calls.length;
      await expect(
        n.authority.authorizeEnqueue(context, host, a.nativeSessionId, signal),
      ).resolves.toEqual(a);
      await expect(
        n.authority.authorizeEnqueue(
          { ...context, workspaceId: randomUUID() },
          host,
          a.nativeSessionId,
          signal,
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await expect(
        n.authority.authorizeEnqueue(context, host, childId, signal),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await expect(
        n.authority
          .authorizeEnqueue(context, host, randomUUID(), signal)
          .catch(dEntryHttpProblem),
      ).resolves.toEqual({ status: 404, code: 'RESOURCE_NOT_FOUND' });
      expect(n.preset).toHaveBeenCalledTimes(presetCalls);
      expect(nativeInspect).not.toHaveBeenCalled();
      nativeInspect.mockRestore();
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
      n.preset.mockImplementationOnce(async () => {
        await db`update allrice_employee_instances set revision=revision+1
          where id=${employeeA.id}`;
      });
      const beforeRevisionChange = await n.authority.prepareDispatch(
        context,
        host,
        a,
        a.nativeSessionId,
        signal,
      );
      expect(beforeRevisionChange.sessionStarted).toBe(true);
      const nativeOffer = vi.fn(async () => ({ kind: 'accepted' }));
      await expect(
        beforeRevisionChange.withInboxAuthority(nativeOffer),
      ).rejects.toBeInstanceOf(NativePromptReprepare);
      const shortLogin = await createSession(f.user);
      const shortContext = await authenticateSession(shortLogin.token, {
        organizationId: f.org,
        workspaceId: f.workspace,
      });
      if (!shortContext) throw Error('fixture_short_login');
      const withExpiringLogin = await n.authority.prepareDispatch(
        shortContext,
        host,
        a,
        a.nativeSessionId,
        signal,
      );
      const guestPreparation = vi.fn();
      await expect(
        withExpiringLogin.withInboxAuthority(async (active, tx) => {
          await prepareDelegatedInboxPrompt(
            shortContext,
            a.workspaceId,
            tx,
            active,
            async () => {
              guestPreparation();
              // Expire only after the initial authority checks. The read
              // after preparation must use this transaction to see the cut.
              await tx`update allrice_sessions set expires_at=clock_timestamp()
                where id=${shortContext.sessionId}`;
            },
          );
          return nativeOffer();
        }),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      expect(guestPreparation).toHaveBeenCalledOnce();
      expect(nativeOffer).not.toHaveBeenCalled();
      const prepared = await n.authority.prepareDispatch(
        context,
        host,
        a,
        a.nativeSessionId,
        signal,
      );
      const replacement = {
        ...host,
        instanceId: randomUUID(),
        leaseEpoch: host.leaseEpoch + 1,
      };
      await db`update person_virtual_machines
        set instance_id=${replacement.instanceId}, lease_epoch=${replacement.leaseEpoch}
        where vm_id=${host.vmId}`;
      await expect(
        prepared.withInboxAuthority(nativeOffer),
      ).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      await expect(
        n.authority.authorizeEnqueue(context, host, a.nativeSessionId, signal),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      const current = await n.authority.prepareDispatch(
        context,
        replacement,
        a,
        a.nativeSessionId,
        signal,
      );
      await revokeSession(login.token);
      await expect(
        current.withInboxAuthority(nativeOffer),
      ).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      expect(nativeOffer).not.toHaveBeenCalled();
      await expect(
        n.authority.authorizeEnqueue(
          context,
          replacement,
          a.nativeSessionId,
          signal,
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await expect(
        n.authority.dispatch(
          context,
          replacement,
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
