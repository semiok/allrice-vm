import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { DSH_INSTALLED_DISTRIBUTION } from '@allrice/contracts';
import {
  assertDEntryAccountHostWriter,
  authenticateSession,
  createChatSession,
  createDEntryAccountHostStore,
  createDEntryCutoverGateStore,
  createEmployeeInstance,
  createSession,
  dEntryReleasePolicyKey,
  inspectUnconfirmedDEntryRoots,
  openDEntryAccountThread,
  observeDEntryChildBirth,
  readDEntryEmployeeSessionOrigin,
  revokeSession,
  withDEntryChildBirthObservation,
} from '@allrice/database';
import {
  createDEntryEmployeeSessionGate,
  type DEntryEmployeeSessionNativePort,
} from '@allrice/d-entry-principal/policy';
import type { Context } from '@deepseek-ai/cordis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from '../../../../packages/database/src/core/client.ts';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { dEntryHttpProblem } from '../d-entry/http.js';
import {
  createEmployeeSessionAuthority,
  NativePromptReprepare,
  type EmployeeInboxTransaction,
  type EmployeeSessionNativePort,
} from './employee-session-authority.js';
import { createNativeEmployeeSessionPort } from './employee-session-native.js';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;

it.each(['observed', 'legacy', 'misplaced'] as const)(
  'verifies the %s create receipt against the real placement contract',
  async (mode) => {
    const sessionId = randomUUID();
    const target = {
      organizationId: randomUUID(),
      personId: randomUUID(),
      workspaceId: randomUUID(),
      employeeInstanceId: randomUUID(),
      vmId: randomUUID(),
      threadId: randomUUID(),
      nativeWorkspaceId: 'workspace',
      cwd: '/work/employees/fixture',
    };
    const preset = {
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
      agentPreset: 'employee',
      instructions: 'fixture',
    };
    const observation = {
      nativeSessionId: sessionId,
      parentNativeSessionId: null,
      subagent: false,
      started: false,
      nativeWorkspaceId: target.nativeWorkspaceId,
      cwd: target.cwd,
      agentPreset: preset.agentPreset,
      liveAgentPreset: undefined,
    };
    const assertCurrent = vi.fn(async () => {});
    const inspect = vi.fn(async () => observation);
    const create = vi.fn<DEntryEmployeeSessionNativePort['create']>(
      async () => {
        expect(assertCurrent).toHaveBeenCalledOnce();
        return {
          sessionId,
          agentPreset: preset.agentPreset,
          ...(mode !== 'legacy' && {
            observation: {
              ...observation,
              ...(mode === 'misplaced' && { cwd: '/wrong/root' }),
            },
          }),
        };
      },
    );
    const gate = createDEntryEmployeeSessionGate({
      ensurePreset: async () => {},
      create,
      inspect,
      selectBlankPreset: async () => {},
    });
    const signal = new AbortController().signal;
    const opened = gate.create(
      target,
      preset,
      signal,
      assertCurrent,
      () => {},
      sessionId,
      true,
    );
    if (mode === 'misplaced')
      await expect(opened).rejects.toThrow('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
    else
      await expect(opened).resolves.toMatchObject({
        ...target,
        nativeSessionId: sessionId,
      });
    expect(create).toHaveBeenCalledExactlyOnceWith({
      workspaceId: target.nativeWorkspaceId,
      agentPreset: preset.agentPreset,
      sessionId,
      inspect: true,
    });
    expect(inspect).toHaveBeenCalledTimes(mode === 'legacy' ? 1 : 0);
  },
);

it('reattaches a verified blank native birth instead of creating a second Session', async () => {
  const sessionId = randomUUID();
  const workspaceId = randomUUID();
  const agentPreset = 'recipient-revision-one';
  const path = '/work/employees/' + randomUUID();
  const attachSession = vi.fn(async () => {});
  const create = vi.fn();
  const disposeObservation = vi.fn();
  const observeSession = vi.fn(async () => ({
    header: { id: sessionId, cwd: path, agentPreset },
    inheritedEventCount: 0,
    events: [],
    [Symbol.dispose]: disposeObservation,
  }));
  const context = {
    effect() {},
    sessions: { get: () => undefined },
    sessionPersistence: { stat: async () => ({ header: { id: sessionId } }) },
    sessionController: { create },
    sessionQuery: { observeSession },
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
  expect(observeSession).toHaveBeenCalledWith(sessionId, {
    projectionMode: 'none',
    signal: undefined,
  });
  expect(disposeObservation).toHaveBeenCalledTimes(2);
});

function delegatedRoot(operationId: string) {
  return { operationId, lockSender: async () => () => {} };
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function nativeFixture(
  runtimeArtifact: EmployeeSessionNativePort['runtimeArtifact'] = {
    runtimeGeneration: DSH_INSTALLED_DISTRIBUTION.generation,
    artifactId: 'sha256:' + 'b'.repeat(64),
  },
) {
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
      return { sessionId, agentPreset, freshBirth: true };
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
  const port: EmployeeSessionNativePort = {
    runtimeArtifact,
    ensurePreset: preset,
    create,
    async createAuthorized(args, active, authorizeSend) {
      let response:
        ReturnType<DEntryEmployeeSessionNativePort['create']> | undefined;
      await authorizeSend(() => {
        active.throwIfAborted();
        response = this.create(args);
      });
      if (!response) throw Error('Fixture lost the authorized native create');
      return response;
    },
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

      const vmArtifact = {
        runtimeGeneration: DSH_INSTALLED_DISTRIBUTION.generation,
        artifactId: 'sha256:' + 'c'.repeat(64),
      };
      const n = nativeFixture(vmArtifact);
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
      const birthArtifactOf = async (nativeSessionId: string) => {
        const [stored] =
          await db`select birth_artifact from allrice_d_entry_employee_sessions
          where vm_id=${host.vmId} and native_session_id=${nativeSessionId}`;
        return stored?.birth_artifact;
      };
      expect(await birthArtifactOf(a.nativeSessionId)).toEqual({
        birthGeneration: vmArtifact.runtimeGeneration,
        artifactId: vmArtifact.artifactId,
      });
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
      expect(await birthArtifactOf(child.nativeSessionId)).toBeNull();
      const observedChildId = randomUUID();
      const freshChild = {
        ...observedA,
        nativeSessionId: observedChildId,
        parentNativeSessionId: a.nativeSessionId,
        subagent: true,
      };
      n.sessions.set(observedChildId, freshChild);
      const inspectFreshChild = vi
        .spyOn(n.port, 'inspect')
        .mockImplementation(async (id) => {
          const observed = n.sessions.get(id)!;
          if (id === observedChildId)
            observeDEntryChildBirth(vmArtifact, observed);
          return observed;
        });
      try {
        await withDEntryChildBirthObservation(
          a,
          observedChildId,
          vmArtifact,
          () =>
            n.authority.inherit(
              context,
              host,
              targetA,
              a.nativeSessionId,
              observedChildId,
              signal,
            ),
        );
        expect(await birthArtifactOf(observedChildId)).toEqual({
          birthGeneration: vmArtifact.runtimeGeneration,
          artifactId: vmArtifact.artifactId,
        });
      } finally {
        inspectFreshChild.mockRestore();
      }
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
      const openDelegation = () =>
        n.authority.open(
          context,
          host,
          delegated,
          signal,
          undefined,
          delegatedRoot(operationId),
        );
      n.preset.mockRejectedValueOnce(
        Error('interrupted before Guest dispatch'),
      );
      await expect(openDelegation()).rejects.toThrow(
        'interrupted before Guest dispatch',
      );
      expect(n.sessions.size).toBe(beforeDelegation);
      expect(
        await db`select c.operation_id from allrice_d_entry_employee_root_claims c
          join allrice_audit_events a on a.resource_id=c.thread_id
          where c.thread_id=${delegated.threadId} and a.action='d_entry_root.dispatch'`,
      ).toEqual([]);

      n.create.mockImplementationOnce(async (request) => {
        await allocate(request);
        throw Error('native delegation create ACK lost');
      });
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
          delegatedRoot(unopened.threadId),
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
          delegatedRoot(revised.threadId),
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
      const guestPreparation = gate();
      const guestStarted = gate();
      vi.spyOn(n.port, 'inspect').mockImplementationOnce(async (id) => {
        guestStarted.resolve();
        await guestPreparation.promise;
        return n.sessions.get(id)!;
      });
      const preparing = withExpiringLogin.withInboxAuthority(nativeOffer);
      const rejected = expect(preparing).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      try {
        await guestStarted.promise;
        await db.begin(async (tx) => {
          // The same row Gateway completion takes must remain available while
          // the Guest is paused. NOWAIT makes the interleaving deterministic.
          await tx`select vm_id from person_virtual_machines where vm_id=${host.vmId} for update nowait`;
          await tx`update allrice_sessions set expires_at=clock_timestamp() where id=${shortContext.sessionId}`;
        });
      } finally {
        guestPreparation.resolve();
      }
      await rejected;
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

  it(
    'releases PG authority locks before delayed sessions.inspect in open and inherit while failing closed on revocation (PG-B03)',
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
        })})
        on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
      const host = {
        organizationId: f.org,
        personId: f.user,
        vmId: randomUUID(),
        instanceId: randomUUID(),
        leaseEpoch: 1,
        generation: randomUUID(),
      };
      const emp = await createEmployeeInstance(context, {
        expectedOwnerId: f.user,
        workspaceId: f.workspace,
        requestId: randomUUID(),
        profile: { name: 'PG-B03 session inspect' },
      });
      await db`insert into person_virtual_machines
        (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
        values (${host.personId},${host.vmId},${host.organizationId},'running','warm',true,${host.instanceId},1,'{}')`;
      await db`insert into allrice_d_entry_account_hosts
        (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
        values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},
          ${host.generation},'running',${'job-' + randomUUID()},clock_timestamp())`;
      const store = createDEntryAccountHostStore(db);
      const makeTarget = async () => {
        const root = await createChatSession(
          context,
          {
            workspaceId: f.workspace,
            employeeInstanceId: emp.id,
            title: 'PG-B03 thread',
          },
          { executionGeneration: '4.0' },
        );
        const nativeWorkspaceId = randomUUID();
        return {
          organizationId: f.org,
          personId: f.user,
          vmId: host.vmId,
          workspaceId: f.workspace,
          employeeInstanceId: emp.id,
          threadId: root.id,
          nativeWorkspaceId,
          cwd: '/work/employees/' + emp.id,
        };
      };

      const n = nativeFixture();
      let inspectDelayMs = 0;
      let onInspectEntered: (() => void) | undefined;
      const delayedPort: DEntryEmployeeSessionNativePort = {
        ...n.port,
        async inspect(id, workspaceId, sig) {
          onInspectEntered?.();
          if (inspectDelayMs > 0) await sleep(inspectDelayMs);
          return n.port.inspect(id, workspaceId, sig);
        },
      };
      const authority = createEmployeeSessionAuthority(
        delayedPort,
        host,
        false,
      );
      const signal = new AbortController().signal;

      const runConcurrentWriters = async (threadId: string) => {
        await store.withWriter(host, async ({ tx }) => {
          await tx`set local lock_timeout = '500ms'`;
          const [locked] =
            await tx`select id from allrice_chat_sessions where id=${threadId} for update`;
          expect(locked?.id).toBe(threadId);
        });
        await db.begin(async (tx) => {
          await tx`set local lock_timeout = '500ms'`;
          await assertDEntryAccountHostWriter(tx, host, false);
        });
      };

      // 1) open (create) with 850ms delayed sessions.inspect
      const target1 = await makeTarget();
      n.paths.set(target1.nativeWorkspaceId, target1.cwd);
      inspectDelayMs = 850;
      const createEntered = gate();
      onInspectEntered = () => createEntered.resolve();
      const opening = authority.open(context, host, target1, signal);
      await createEntered.promise;
      await runConcurrentWriters(target1.threadId);
      const rootBinding = await opening;
      expect(rootBinding.threadId).toBe(target1.threadId);

      // 2) open (existing) with 850ms delayed sessions.inspect
      const existingEntered = gate();
      onInspectEntered = () => existingEntered.resolve();
      const reopening = authority.open(context, host, target1, signal);
      await existingEntered.promise;
      await runConcurrentWriters(target1.threadId);
      await expect(reopening).resolves.toEqual(rootBinding);

      // 3) inherit (subagent child) with 850ms delayed sessions.inspect
      const childId = randomUUID();
      n.sessions.set(childId, {
        nativeSessionId: childId,
        parentNativeSessionId: rootBinding.nativeSessionId,
        nativeWorkspaceId: rootBinding.nativeWorkspaceId,
        cwd: rootBinding.cwd,
        agentPreset: rootBinding.preset.agentPreset,
        liveAgentPreset: rootBinding.preset.agentPreset,
        started: false,
        subagent: true,
      });
      const inheritEntered = gate();
      onInspectEntered = () => inheritEntered.resolve();
      const inheriting = authority.inherit(
        context,
        host,
        target1,
        rootBinding.nativeSessionId,
        childId,
        signal,
      );
      await inheritEntered.promise;
      await runConcurrentWriters(target1.threadId);
      const childBinding = await inheriting;
      expect(childBinding.parentNativeSessionId).toBe(
        rootBinding.nativeSessionId,
      );

      // 3b) dispatch with 850ms delayed sessions.inspect releases PG locks and completes
      const dispatchEntered = gate();
      onInspectEntered = () => dispatchEntered.resolve();
      const dispatched = authority.dispatch(
        context,
        host,
        target1,
        rootBinding.nativeSessionId,
        signal,
        async (id) => ({ dispatched: id }),
      );
      await dispatchEntered.promise;
      await runConcurrentWriters(target1.threadId);
      await expect(dispatched).resolves.toEqual({
        dispatched: rootBinding.nativeSessionId,
      });

      // 4) Fail-closed on employee archive during delayed inherit
      const child2Id = randomUUID();
      n.sessions.set(child2Id, {
        nativeSessionId: child2Id,
        parentNativeSessionId: rootBinding.nativeSessionId,
        nativeWorkspaceId: rootBinding.nativeWorkspaceId,
        cwd: rootBinding.cwd,
        agentPreset: rootBinding.preset.agentPreset,
        liveAgentPreset: rootBinding.preset.agentPreset,
        started: false,
        subagent: true,
      });
      const archiveEntered = gate();
      onInspectEntered = () => archiveEntered.resolve();
      const archivedInherit = authority.inherit(
        context,
        host,
        target1,
        rootBinding.nativeSessionId,
        child2Id,
        signal,
      );
      await archiveEntered.promise;
      await db`update allrice_employee_instances set archived_at=now() where id=${emp.id}`;
      await expect(archivedInherit).rejects.toMatchObject({
        code: 'instance_archived',
      });
      expect(
        await readDEntryEmployeeSessionOrigin({
          ...host,
          nativeSessionId: child2Id,
        }),
      ).toBeNull();

      // 5) Fail-closed on login revocation during delayed open (create)
      await db`update allrice_employee_instances set archived_at=null where id=${emp.id}`;
      const target2 = await makeTarget();
      n.paths.set(target2.nativeWorkspaceId, target2.cwd);
      const revokeEntered = gate();
      onInspectEntered = () => revokeEntered.resolve();
      const revokedOpen = authority.open(context, host, target2, signal);
      await revokeEntered.promise;
      await revokeSession(login.token);
      await expect(revokedOpen).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      const pinned =
        await db`select native_session_id from allrice_d_entry_employee_sessions where thread_id=${target2.threadId}`;
      expect(pinned).toEqual([]);
    },
  );

  it(
    'enforces single-root claim isolation across two authorities, preserves pre-0283 claims fail-closed, blocks Guest create after revocation, and recovers delegated roots after purge-disk',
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
      await db`delete from allrice_settings
        where scope_type='system' and scope_id is null and key=${dEntryReleasePolicyKey}`;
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
      const emp = await createEmployeeInstance(context, {
        expectedOwnerId: f.user,
        workspaceId: f.workspace,
        requestId: randomUUID(),
        profile: { name: 'Lost ACK Recovery Employee' },
      });
      await db`insert into person_virtual_machines
        (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt,verified_web_slot_capacity)
        values (${host.personId},${host.vmId},${host.organizationId},'running','warm',true,${host.instanceId},1,'{}',20)`;
      const signal = new AbortController().signal;
      const n = nativeFixture();
      const allocate = n.create.getMockImplementation()!;
      const selection = {
        workspaceId: f.workspace,
        employeeInstanceId: emp.id,
      };
      const reopenDraft = (operationId: string) =>
        openDEntryAccountThread(
          context,
          selection,
          operationId,
          signal,
          undefined,
          'draft',
        );
      const makeThread = async (title: string, operationId?: string) => {
        const threadId = operationId
          ? (await reopenDraft(operationId)).threadId
          : (
              await createChatSession(
                context,
                { ...selection, title },
                { executionGeneration: '4.0' },
              )
            ).id;
        const wsId = randomUUID();
        const target = {
          organizationId: f.org,
          personId: f.user,
          vmId: host.vmId,
          workspaceId: f.workspace,
          employeeInstanceId: emp.id,
          threadId,
          nativeWorkspaceId: wsId,
          cwd: '/work/employees/' + emp.id,
        };
        n.paths.set(wsId, target.cwd);
        return target;
      };

      const unresolved = async (threadId: string) =>
        (
          await db.begin((tx) => inspectUnconfirmedDEntryRoots(tx, true, false))
        ).some(({ thread_id }) => thread_id === threadId);

      for (const commitAcknowledged of [true, false]) {
        const target = await makeThread('Interrupted first Claim');
        const cancelled = new AbortController();
        const error = Error('Interrupted first Claim');
        const begin = db.begin.bind(db);
        const observeBegin = vi.spyOn(db, 'begin');
        const createAuthorized = vi.fn(n.port.createAuthorized!);
        const authority = createEmployeeSessionAuthority({
          ...n.port,
          async ensurePreset(...args) {
            await n.port.ensurePreset(...args);
            // The next transaction is the Gate's Claim. Interpose after
            // real PostgreSQL commits and before the Gate can call create.
            observeBegin.mockImplementationOnce((async (
              work: (tx: EmployeeInboxTransaction) => Promise<unknown>,
            ) => {
              const result = await begin(work);
              if (!commitAcknowledged) throw error;
              cancelled.abort(error);
              return result;
            }) as typeof db.begin);
          },
          createAuthorized,
        });
        try {
          await expect(
            authority.open(
              context,
              host,
              target,
              cancelled.signal,
              undefined,
              delegatedRoot(target.threadId),
            ),
          ).rejects.toBe(error);
        } finally {
          observeBegin.mockRestore();
        }
        expect(createAuthorized).not.toHaveBeenCalled();
        expect(
          await db`select action from allrice_audit_events
          where resource_id=${target.threadId} and action in ('d_entry_root.dispatch','d_entry_root.unsent')
          order by action`,
        ).toEqual([
          { action: 'd_entry_root.dispatch' },
          ...(commitAcknowledged ? [{ action: 'd_entry_root.unsent' }] : []),
        ]);
        expect(await unresolved(target.threadId)).toBe(!commitAcknowledged);
      }

      for (const { stage, competingRecovery } of [
        { stage: 'send authorization', competingRecovery: false },
        { stage: 'Owner preflight', competingRecovery: false },
        { stage: 'Owner preflight', competingRecovery: true },
      ]) {
        const target = await makeThread('Unsent fixed root');
        const error = Error(`Fixture ${stage} rejected the request`);
        const firstPrepared = gate();
        const rejectFirst = gate();
        const retryPrepared = gate();
        const allowRetry = gate();
        const creation = n.port.createAuthorized!;
        const first = createEmployeeSessionAuthority({
          ...n.port,
          async createAuthorized(args, active, authorizeSend) {
            firstPrepared.resolve();
            await rejectFirst.promise;
            if (stage === 'Owner preflight') throw error;
            return creation.call(this, args, active, authorizeSend);
          },
        });
        const retry = createEmployeeSessionAuthority({
          ...n.port,
          async createAuthorized(args, active, authorizeSend) {
            retryPrepared.resolve();
            await allowRetry.promise;
            return creation.call(this, args, active, authorizeSend);
          },
        });
        const open = (
          authority: typeof first,
          proof = delegatedRoot(target.threadId),
        ) => authority.open(context, host, target, signal, undefined, proof);
        let revoked = false;
        const firstAttempt = open(first, {
          operationId: target.threadId,
          lockSender: async () => () => {
            if (revoked) throw error;
          },
        });
        let recovery: ReturnType<typeof open> | undefined;
        const createsBefore = n.create.mock.calls.length;
        try {
          await Promise.race([firstPrepared.promise, firstAttempt]);
          if (competingRecovery) {
            recovery = open(retry);
            await Promise.race([retryPrepared.promise, recovery]);
          }
          revoked = true;
          rejectFirst.resolve();
          await expect(firstAttempt).rejects.toBe(error);
          expect(n.create.mock.calls.length).toBe(createsBefore);
          expect(await unresolved(target.threadId)).toBe(competingRecovery);
          if (!recovery) {
            recovery = open(retry);
            await Promise.race([retryPrepared.promise, recovery]);
            expect(await unresolved(target.threadId)).toBe(true);
          }
          allowRetry.resolve();
          await expect(recovery).resolves.toMatchObject({
            nativeSessionId: target.threadId,
          });
          expect(n.create.mock.calls.length).toBe(createsBefore + 1);
          expect(await unresolved(target.threadId)).toBe(false);
        } finally {
          rejectFirst.resolve();
          allowRetry.resolve();
          await Promise.allSettled([firstAttempt, recovery]);
        }
      }

      const cutover = createDEntryCutoverGateStore(db);
      const plan = {
        cutoverId: randomUUID(),
        generation: '41',
        fence: randomUUID(),
        plan: 'a'.repeat(64),
      };
      await cutover.freeze(plan);
      await cutover.openOnce(plan, 'b'.repeat(64), async () => 'b'.repeat(64));

      // Case 1 (P1-1): Two SEPARATE authority instances (as in openWorkbenchRoot) race BEFORE
      // the first Guest create dispatch! Gate request 1 in ensurePreset before native.create runs,
      // launch request 2 concurrently on authority2 -> request 2 is immediately rejected by PG's
      // unique (thread_id, vm_id) claim without invoking Guest create; request 1 finishes ->
      // total native creates === 1 and total PG root pins === 1!
      const racedOperationId = randomUUID();
      const racedThread = await makeThread(
        'Two-authority pre-dispatch race',
        racedOperationId,
      );
      const req1BeforeDispatch = gate();
      const releaseReq1 = gate();
      let racedCreates = 0;
      const sharedGuestPort: DEntryEmployeeSessionNativePort = {
        ...n.port,
        ensurePreset: vi.fn(async (snap, active) => {
          await n.port.ensurePreset(snap, active);
        }),
        create: vi.fn(async (req) => {
          racedCreates += 1;
          return allocate(req);
        }),
      };
      const port1: DEntryEmployeeSessionNativePort = {
        ...sharedGuestPort,
        ensurePreset: async (snap, active) => {
          await sharedGuestPort.ensurePreset(snap, active);
          req1BeforeDispatch.resolve();
          await releaseReq1.promise;
        },
      };
      const authority1 = createEmployeeSessionAuthority(port1);
      const authority2 = createEmployeeSessionAuthority(sharedGuestPort);
      const p1 = authority1.open(context, host, racedThread, signal);
      let res1: Awaited<typeof p1>;
      try {
        await req1BeforeDispatch.promise;
        await expect(reopenDraft(racedOperationId)).resolves.toEqual({
          ...selection,
          threadId: racedThread.threadId,
        });
        // Request 2 arrives via a SEPARATE authority instance BEFORE Request 1 dispatches create!
        await expect(
          authority2.open(context, host, racedThread, signal),
        ).rejects.toThrow('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
        expect(racedCreates).toBe(0);
      } finally {
        releaseReq1.resolve();
        res1 = await p1;
      }
      expect(racedCreates).toBe(1);
      const pinnedRaced = await db<{ native_session_id: string }[]>`
        select native_session_id from allrice_d_entry_employee_sessions
        where thread_id=${racedThread.threadId} and vm_id=${host.vmId}
          and parent_native_session_id is null`;
      expect(pinnedRaced).toEqual([
        { native_session_id: res1.nativeSessionId },
      ]);
      await expect(
        authority2.open(context, host, racedThread, signal),
      ).resolves.toMatchObject({ nativeSessionId: res1.nativeSessionId });
      expect(racedCreates).toBe(1);
      expect(
        await db`select id from allrice_chat_sessions where id=${racedOperationId}`,
      ).toEqual([{ id: racedThread.threadId }]);

      // Case 2 (P1-2): Pre-0283 unpinned ordinary claim (random UUID operation_id) where old
      // Guest may already have created a session and ACK was lost -> new code MUST fail closed,
      // preserve the original claim row untouched, and create ZERO new Guest sessions!
      const legacyThread = await makeThread('Pre-0283 unpinned legacy claim');
      const legacyRandomOpId = randomUUID();
      const legacyPresetId = (
        await db<
          { id: string }[]
        >`select id from allrice_d_entry_employee_presets
          where employee_instance_id=${emp.id} order by id limit 1`
      )[0]!.id;
      await db`insert into allrice_d_entry_employee_root_claims
        (thread_id, operation_id, vm_id, native_workspace_id, preset_id)
        values (${legacyThread.threadId}, ${legacyRandomOpId}, ${host.vmId}, ${legacyThread.nativeWorkspaceId}, ${legacyPresetId})`;
      const createsBeforeLegacy = n.create.mock.calls.length;
      await expect(
        n.authority.open(context, host, legacyThread, signal),
      ).rejects.toThrow('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
      expect(n.create.mock.calls.length).toBe(createsBeforeLegacy);
      const preservedLegacyClaim = await db<{ operation_id: string }[]>`
        select operation_id from allrice_d_entry_employee_root_claims
        where thread_id=${legacyThread.threadId} and vm_id=${host.vmId}`;
      expect(preservedLegacyClaim).toEqual([
        { operation_id: legacyRandomOpId },
      ]);

      // Case 3 (P1-3): Revoking login AFTER initial admission & ensurePreset and BEFORE Guest
      // create/attach must stop all Guest mutation (attachSpy NOT called) AND leave PG unpinned!
      const revokedThread = await makeThread('Revoked before Guest create');
      const secondLogin = await createSession(f.user);
      const revocableCtx = (await authenticateSession(secondLogin.token, {
        organizationId: f.org,
        workspaceId: f.workspace,
      }))!;
      const workspaceSessionIds: string[] = [];
      const attachSpy = vi.fn(async (id: string) => {
        workspaceSessionIds.push(id);
      });
      const revokedPort: DEntryEmployeeSessionNativePort = {
        ...n.port,
        ensurePreset: async (snap, active) => {
          await n.port.ensurePreset(snap, active);
          // Revoke the caller's login right AFTER initial admission & ensurePreset,
          // right BEFORE gate.create calls assertCurrent / native.create!
          await revokeSession(secondLogin.token);
        },
        create: vi.fn(async ({ sessionId, agentPreset }) => {
          const id = sessionId ?? randomUUID();
          await attachSpy(id);
          return { sessionId: id, agentPreset };
        }),
      };
      const revokedAuthority = createEmployeeSessionAuthority(revokedPort);
      await expect(
        revokedAuthority.open(revocableCtx, host, revokedThread, signal),
      ).rejects.toThrow();
      expect(attachSpy).not.toHaveBeenCalled();
      expect(workspaceSessionIds).toEqual([]);
      const revokedPins = await db<{ native_session_id: string }[]>`
        select native_session_id from allrice_d_entry_employee_sessions
        where thread_id=${revokedThread.threadId} and vm_id=${host.vmId}`;
      expect(revokedPins).toEqual([]);
      const revokedClaims = await db<{ operation_id: string }[]>`
        select operation_id from allrice_d_entry_employee_root_claims
        where thread_id=${revokedThread.threadId} and vm_id=${host.vmId}`;
      expect(revokedClaims).toEqual([]);

      // Case 4 (Post-purge V2 delegated lost-ACK recovery): After purge-disk proof on V1,
      // reopening an existing thread on V2 with delegatedOperationId recovers cleanly across
      // a lost create ACK using the exact threadId with 1 native session on V2 while preserving V1!
      const delegatedThread = await makeThread('Post-purge delegated root');
      const v1Delegated = await n.authority.open(
        context,
        host,
        delegatedThread,
        signal,
        undefined,
        delegatedRoot(delegatedThread.threadId),
      );
      expect(v1Delegated.nativeSessionId).toBe(delegatedThread.threadId);
      const v2VmId = randomUUID();
      const v2InstanceId = randomUUID();
      await db`insert into allrice_audit_events
        (organization_id, workspace_id, actor_id, action, resource_type, resource_id, decision, reason, metadata)
        values (${f.org}, ${f.workspace}, ${f.user}, 'person_vm.platform.purge-disk.succeeded',
          'person_vm', ${host.vmId}, 'allowed', 'purge_disk_complete', ${db.json({ personId: f.user })})`;
      await db`update person_virtual_machines
        set vm_id=${v2VmId}, instance_id=${v2InstanceId}, lease_epoch=lease_epoch+1,
          phase='running', disk_retained=true, native_created=true, egress_receipt='{}', lease_owner=null
        where person_id=${f.user} and organization_id=${f.org}`;
      const v2Host = {
        ...host,
        vmId: v2VmId,
        instanceId: v2InstanceId,
        leaseEpoch: host.leaseEpoch + 1,
      };
      const v2Target = { ...delegatedThread, vmId: v2VmId };
      let v2Creates = 0;
      const v2Sessions = new Map<
        string,
        { nativeSessionId: string; agentPreset: string }
      >();
      const runtimeArtifact = {
        runtimeGeneration: DSH_INSTALLED_DISTRIBUTION.generation,
        artifactId: 'sha256:' + 'b'.repeat(64),
      };
      const v2Port: EmployeeSessionNativePort = {
        ...n.port,
        runtimeArtifact,
        create: vi.fn(async (req) => {
          const id = req.sessionId!;
          if (v2Sessions.has(id)) {
            const existing = v2Sessions.get(id)!;
            return {
              sessionId: existing.nativeSessionId,
              agentPreset: existing.agentPreset,
            };
          }
          v2Creates += 1;
          v2Sessions.set(id, {
            nativeSessionId: id,
            agentPreset: req.agentPreset,
          });
          n.sessions.set(id, {
            nativeSessionId: id,
            parentNativeSessionId: null,
            cwd: v2Target.cwd,
            nativeWorkspaceId: v2Target.nativeWorkspaceId,
            agentPreset: req.agentPreset,
            liveAgentPreset: req.agentPreset,
            started: false,
            subagent: false,
          });
          throw Error('v2 delegated create ACK lost after Guest persisted');
        }),
      };
      const v2Authority = createEmployeeSessionAuthority(v2Port);
      // The browser's ordinary history path may never use delegated
      // replacement semantics, even after the old disk was purged.
      await expect(
        v2Authority.open(
          context,
          v2Host,
          v2Target,
          signal,
          undefined,
          undefined,
          'workbench',
        ),
      ).rejects.toMatchObject({ code: 'not_found' });
      expect(v2Creates).toBe(0);
      expect(
        await db`select archived_at from allrice_chat_sessions where id=${v2Target.threadId}`,
      ).toEqual([{ archived_at: null }]);
      const open = (
        authority: ReturnType<typeof createEmployeeSessionAuthority>,
      ) =>
        authority.open(
          context,
          v2Host,
          v2Target,
          signal,
          undefined,
          delegatedRoot(v2Target.threadId),
        );
      await expect(open(v2Authority)).rejects.toThrow(
        'v2 delegated create ACK lost after Guest persisted',
      );
      expect(v2Creates).toBe(1);
      expect(
        await db.begin((tx) => inspectUnconfirmedDEntryRoots(tx, true, false)),
      ).toContainEqual(
        expect.objectContaining({
          thread_id: v2Target.threadId,
          vm_id: v2VmId,
        }),
      );
      vi.stubEnv('ALLRICE_SERVICE_ROLE', 'worker');
      const v2Recovered = await (async () => {
        try {
          const otherGuest = createEmployeeSessionAuthority({
            ...v2Port,
            runtimeArtifact: {
              ...runtimeArtifact,
              artifactId: 'sha256:' + 'c'.repeat(64),
            },
          });
          await expect(open(otherGuest)).rejects.toThrow(
            'DSH_NATIVE_D_ENTRY_BIRTH_EVIDENCE_MISSING',
          );
          expect(v2Port.create).toHaveBeenCalledTimes(1);
          const binding = await open(v2Authority);
          await expect(
            readDEntryEmployeeSessionOrigin(binding),
          ).resolves.toMatchObject({ binding });
          expect(
            await db`select birth_artifact from allrice_d_entry_employee_sessions
            where vm_id=${v2VmId} and native_session_id=${v2Target.threadId}`,
          ).toEqual([
            {
              birth_artifact: {
                birthGeneration: runtimeArtifact.runtimeGeneration,
                artifactId: runtimeArtifact.artifactId,
              },
            },
          ]);
          return binding;
        } finally {
          vi.stubEnv('ALLRICE_SERVICE_ROLE', undefined);
        }
      })();
      expect(v2Recovered.vmId).toBe(v2VmId);
      expect(v2Recovered.nativeSessionId).toBe(v2Target.threadId);
      expect(v2Creates).toBe(1);
      expect(
        (await readDEntryEmployeeSessionOrigin(v1Delegated))?.binding,
      ).toEqual(v1Delegated);
      expect(
        (await readDEntryEmployeeSessionOrigin(v2Recovered))?.binding,
      ).toEqual(v2Recovered);

      const operationId = randomUUID();
      const chosen = await openDEntryAccountThread(
        context,
        { workspaceId: f.workspace, employeeInstanceId: emp.id },
        operationId,
        signal,
      );
      const freshTarget = { ...v2Target, threadId: chosen.threadId };
      const inspectNewRoot = vi.spyOn(n.port, 'inspect');
      const ordinary = await n.authority.open(
        context,
        v2Host,
        freshTarget,
        signal,
        undefined,
        undefined,
        'workbench',
      );
      expect(inspectNewRoot).toHaveBeenCalledOnce();
      expect(inspectNewRoot.mock.calls[0]?.[0]).toBe(ordinary.nativeSessionId);
      inspectNewRoot.mockRestore();
      const temporaryPort = createEmployeeSessionAuthority({
        ...n.port,
        inspect: async () => {
          throw new DOMException('Guest read timed out', 'TimeoutError');
        },
      });
      await expect(
        temporaryPort.open(
          context,
          v2Host,
          freshTarget,
          signal,
          undefined,
          undefined,
          'workbench',
        ),
      ).rejects.toMatchObject({ name: 'TimeoutError' });
      expect(
        await db`select archived_at from allrice_chat_sessions where id=${operationId}`,
      ).toEqual([{ archived_at: null }]);
      expect(
        await n.authority.open(
          context,
          v2Host,
          freshTarget,
          signal,
          undefined,
          undefined,
          'workbench',
        ),
      ).toEqual(ordinary);
    },
  );
});
