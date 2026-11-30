import { randomUUID } from 'node:crypto';
import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import {
  authenticateSession,
  createChatSession,
  createDEntryTaskQueue,
  createEmployeeInstance,
  createSession,
  DataAccessError,
  dEntryReleasePolicyKey,
  revokeSession,
  type DEntryTaskClaim,
} from '@allrice/database';
import type { DEntryEmployeeSessionNativePort } from '@allrice/d-entry-principal/policy';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from '../../../../packages/database/src/core/client.ts';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { createEmployeeSessionAuthority } from './employee-session-authority.js';
import {
  createEmployeeTaskDispatcher,
  type DEntryTaskNativeInbox,
} from './employee-task-queue.js';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;
const signal = new AbortController().signal;

function witness(task: DEntryTaskClaim) {
  return {
    executionId: task.id,
    attemptId: task.attempt!.attemptId,
    receiptId: randomUUID(),
  };
}

suite('A4 account queue and A1 dispatch against PostgreSQL', () => {
  let isolated: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
  const selections: { organizationId: string; personId: string }[] = [];

  beforeAll(async () => {
    vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', 'sha256:' + 'a'.repeat(64));
    isolated = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    vi.spyOn(database, 'getDatabase').mockReturnValue(isolated.db);
  }, 120_000);

  afterAll(async () => {
    try {
      await isolated?.close();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  }, 30_000);

  async function setup() {
    const { db } = isolated;
    const f = await createRunAuthorityFixture(db, { configure: false });
    selections.push({ organizationId: f.org, personId: f.user });
    await db`insert into allrice_settings(scope_type,key,value)
      values ('system',${dEntryReleasePolicyKey},${db.json({
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections,
      })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
    const login = await createSession(f.user);
    const context = await authenticateSession(login.token, {
      organizationId: f.org,
      workspaceId: f.workspace,
    });
    if (!context) throw Error('fixture_login');
    const initial = {
      organizationId: f.org,
      personId: f.user,
      vmId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
    };
    let host = initial;
    const paths = new Map<string, string>();
    const sessions = new Map<
      string,
      Awaited<ReturnType<DEntryEmployeeSessionNativePort['inspect']>>
    >();
    const sessionNative: DEntryEmployeeSessionNativePort = {
      async ensurePreset() {},
      async create({ workspaceId, agentPreset }) {
        const id = randomUUID();
        sessions.set(id, {
          nativeSessionId: id,
          parentNativeSessionId: null,
          nativeWorkspaceId: workspaceId,
          cwd: paths.get(workspaceId),
          agentPreset,
          liveAgentPreset: agentPreset,
          started: false,
          subagent: false,
        });
        return { sessionId: id, agentPreset };
      },
      async inspect(id) {
        const found = sessions.get(id);
        if (!found) throw Error('fixture_missing_native_session');
        return found;
      },
      async selectBlankPreset(id, agentPreset) {
        const found = sessions.get(id)!;
        sessions.set(id, {
          ...found,
          agentPreset,
          liveAgentPreset: agentPreset,
        });
      },
    };
    const sessionAuthority = createEmployeeSessionAuthority(sessionNative);
    async function makeEmployee(name: string) {
      const employee = await createEmployeeInstance(context!, {
        expectedOwnerId: f.user,
        workspaceId: f.workspace,
        requestId: randomUUID(),
        profile: { name },
      });
      const workspace = randomUUID();
      const cwd = '/work/employees/' + employee.id;
      paths.set(workspace, cwd);
      return async () => {
        const thread = await createChatSession(
          context!,
          {
            workspaceId: f.workspace,
            employeeInstanceId: employee.id,
            title: 'queue fixture',
          },
          { executionGeneration: '4.0' },
        );
        return sessionAuthority.open(
          context!,
          host,
          {
            vmId: host.vmId,
            personId: host.personId,
            organizationId: host.organizationId,
            workspaceId: f.workspace,
            employeeInstanceId: employee.id,
            nativeWorkspaceId: workspace,
            cwd,
            threadId: thread.id,
          },
          signal,
        );
      };
    }
    const employeeA = await makeEmployee('Queue A');
    const employeeB = await makeEmployee('Queue B');
    await db`insert into person_virtual_machines
      (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
      values (${host.personId},${host.vmId},${host.organizationId},'running','warm',true,${host.instanceId},1,'{}')`;
    const a = await employeeA();
    const b = await employeeB();
    const queue = createDEntryTaskQueue(db);
    const send = vi.fn<DEntryTaskNativeInbox['send']>(async (task) => ({
      ...witness(task),
      kind: 'accepted',
    }));
    const observe = vi.fn<DEntryTaskNativeInbox['observe']>(async () => ({
      kind: 'unknown',
    }));
    const resume = vi.fn<DEntryTaskNativeInbox['resume']>(async (task) => ({
      ...witness(task),
      kind: 'accepted',
    }));
    const scheduled = new Map<string, string>();
    const worker = (lease = host) =>
      createEmployeeTaskDispatcher({
        host: lease,
        lifetime: signal,
        queue: createDEntryTaskQueue(db),
        sessionNative,
        sessionAuthority,
        nativeInbox: { send, observe, resume },
        scheduleAuthority: {
          async withCurrent(_host, binding, occurrence, active, operation) {
            if (scheduled.get(occurrence) !== binding.nativeSessionId)
              throw new DataAccessError('authorization_denied');
            return operation(active);
          },
        },
      });
    function prompt(
      binding: DEntryEmployeeSessionBinding,
      requestId = randomUUID(),
      text = 'private prompt',
    ) {
      return queue.enqueuePrompt(
        context!,
        binding,
        { requestId, input: { text } },
        signal,
      );
    }
    const submitScheduled = async (binding: DEntryEmployeeSessionBinding) => {
      const occurrence = randomUUID();
      scheduled.set(occurrence, binding.nativeSessionId);
      const job = await queue.enqueueSchedule(
        binding,
        {
          requestId: occurrence,
          input: { text: 'scheduled prompt' },
        },
        async (_tx, current, requestId) => {
          if (scheduled.get(requestId) !== current.nativeSessionId)
            throw new DataAccessError('authorization_denied');
        },
        signal,
      );
      return { ...job, occurrence };
    };
    return {
      queue,
      context,
      initial,
      login,
      a,
      b,
      employeeA,
      prompt,
      submitScheduled,
      send,
      observe,
      resume,
      scheduled,
      worker,
      sessions,
      async state(id: string) {
        const [row] =
          await db`select state from allrice_d_entry_task_queue where id=${id}`;
        return row?.state;
      },
      async takeover() {
        host = {
          ...host,
          instanceId: randomUUID(),
          leaseEpoch: host.leaseEpoch + 1,
        };
        await db`update person_virtual_machines set instance_id=${host.instanceId},lease_epoch=${host.leaseEpoch}
          where person_id=${host.personId}`;
        return host;
      },
    };
  }

  it('shares N across employees and schedules, admits the oldest eligible task and serializes a Session', async () => {
    const f = await setup();
    expect((await f.queue.read(f.context)).activeLimit).toBe(4);
    expect(await f.queue.readHostActivity(f.initial)).toEqual({
      queued: 0,
      active: 0,
      uncertain: 0,
    });
    await f.queue.configureAccount(f.initial.personId, 2);
    const a1 = await f.prompt(f.a);
    const a2 = await f.prompt(f.a);
    const a3 = await f.employeeA();
    const submissions = await Promise.all([
      f.submitScheduled(f.b),
      f.prompt(a3),
    ]);
    const worker = f.worker();
    const dispatched = await Promise.all(
      Array.from({ length: 8 }, () => worker.dispatchOne(signal)),
    );
    expect(dispatched.filter(Boolean)).toHaveLength(2);
    const sent = f.send.mock.calls.map(([task]) => task);
    expect(sent.map((task) => task.id)).toContain(a1.id);
    expect(sent.map((task) => task.id)).not.toContain(a2.id);
    expect(
      submissions.some(({ id }) => sent.some((task) => task.id === id)),
    ).toBe(true);
    expect(await f.queue.readHostActivity(f.initial)).toEqual({
      queued: 2,
      active: 2,
      uncertain: 0,
    });

    await f.queue.configureAccount(f.initial.personId, 1);
    const first = sent.find((task) => task.id === a1.id)!;
    const other = sent.find((task) => task.id !== a1.id)!;
    await expect(
      worker.finish(first, { ...witness(first), kind: 'succeeded' }),
    ).resolves.toBe(true);
    await expect(worker.dispatchOne(signal)).resolves.toBe(false);
    await expect(
      worker.finish(other, { ...witness(other), kind: 'succeeded' }),
    ).resolves.toBe(true);
    await expect(worker.dispatchOne(signal)).resolves.toBe(true);
    expect(f.send.mock.lastCall![0].id).toBe(a2.id);
  }, 30_000);

  it('linearizes cancellation against a claim and projects neither input nor native identifiers', async () => {
    const f = await setup();
    const first = await f.prompt(f.a);
    const view = await f.queue.read(f.context);
    expect(view.tasks).toEqual([
      expect.objectContaining({
        id: first.id,
        state: 'queued',
        threadId: f.a.threadId,
      }),
    ]);
    expect(JSON.stringify(view)).not.toContain('private prompt');
    expect(JSON.stringify(view)).not.toContain(f.a.nativeSessionId);
    expect(
      await f.queue.read(f.context, undefined, f.b.threadId),
    ).toMatchObject({ tasks: [] });

    const [cancel, reserved] = await Promise.all([
      f.queue.cancel(f.context, first.id),
      f.queue.reserve(f.initial),
    ]);
    if (cancel === 'cancelled') {
      expect(reserved).toBeNull();
      expect(await f.queue.cancel(f.context, first.id)).toBe('cancelled');
    } else {
      expect(reserved?.id).toBe(first.id);
      expect(await f.queue.arm(f.initial, reserved!, 'dispatch')).toMatchObject(
        { id: first.id },
      );
    }
    const second = await f.prompt(f.b);
    await expect(f.queue.cancel(f.context, second.id)).resolves.toBe(
      'cancelled',
    );
    const reloaded = createDEntryTaskQueue(isolated.db);
    expect((await reloaded.reserve(f.initial))?.id).not.toBe(second.id);
  }, 30_000);

  it('scopes state and mutations to the current account and deduplicates exact submissions', async () => {
    const a = await setup();
    const b = await setup();
    const request = randomUUID();
    const original = await a.prompt(a.a, request);
    expect(await a.prompt(a.a, request)).toEqual(original);
    await expect(a.prompt(a.a, request, 'different')).rejects.toThrow(
      'D_ENTRY_TASK_REQUEST_CONFLICT',
    );
    await expect(b.queue.cancel(b.context, original.id)).rejects.toThrow(
      'not_found',
    );
    await expect(b.queue.read(b.context)).resolves.toMatchObject({ tasks: [] });
    expect(() =>
      b.queue.enqueuePrompt(
        b.context,
        a.a,
        { requestId: request, input: {} },
        signal,
      ),
    ).toThrow('authorization_denied');
    const other = await b.prompt(b.a, request);
    expect(other.id).not.toBe(original.id);
    const positions = await isolated.db<{ position: string }[]>`select position
      from allrice_d_entry_task_queue where id in ${isolated.db([other.id, original.id])}`;
    expect(positions.map(({ position }) => position)).toEqual(['1', '1']);
    await a.queue.configureAccount(a.initial.personId, 1);
    await b.queue.configureAccount(b.initial.personId, 1);
    const rows = await Promise.all([
      a.queue.reserve(a.initial),
      b.queue.reserve(b.initial),
    ]);
    expect(rows.map((row) => row?.id)).toEqual([original.id, other.id]);
  }, 30_000);

  it('requeues a fenced prior reservation without replaying an ambiguous inbox write', async () => {
    const f = await setup();
    await f.queue.configureAccount(f.initial.personId, 1);
    const job = await f.prompt(f.a);
    const old = await f.queue.reserve(f.initial);
    const newHost = await f.takeover();
    await expect(f.queue.arm(f.initial, old!, 'dispatch')).resolves.toBeNull();
    const current = f.worker(newHost);
    await expect(current.recoverOne(signal)).resolves.toBe(true);
    expect(await f.state(job.id)).toBe('queued');
    f.send.mockRejectedValueOnce(Error('lost inbox ACK'));
    await expect(current.dispatchOne(signal)).rejects.toThrow('lost inbox ACK');
    const dispatched = f.send.mock.lastCall![0];
    expect(dispatched.id).toBe(job.id);
    expect(await f.state(job.id)).toBe('uncertain');
    await f.prompt(f.b);
    await expect(current.dispatchOne(signal)).resolves.toBe(false);

    const nextHost = await f.takeover();
    const next = f.worker(nextHost);
    await expect(next.recoverOne(signal)).resolves.toBe(true);
    await expect(next.dispatchOne(signal)).resolves.toBe(false);
    await expect(
      current.finish(dispatched, { ...witness(dispatched), kind: 'succeeded' }),
    ).resolves.toBe(false);
    f.observe.mockImplementationOnce(async (task) => ({
      ...witness(task),
      kind: 'not-accepted',
    }));
    await expect(next.recheckUncertain(job.id, signal)).resolves.toBe(true);
    expect(await f.state(job.id)).toBe('queued');
    await expect(next.dispatchOne(signal)).resolves.toBe(true);
    expect(f.send.mock.lastCall![0].id).toBe(job.id);
    expect(f.send.mock.lastCall![0].attempt?.attemptId).not.toBe(
      dispatched.attempt?.attemptId,
    );
  }, 30_000);

  it('uses the durable checkpoint and keeps the slot if a resume was not accepted', async () => {
    const f = await setup();
    await f.queue.configureAccount(f.initial.personId, 1);
    const job = await f.prompt(f.a);
    await f.worker().dispatchOne(signal);
    const original = f.send.mock.lastCall![0];
    f.observe.mockImplementationOnce(async (task) => ({
      ...witness(task),
      kind: 'checkpoint',
      checkpointId: 'native-checkpoint-1',
    }));
    f.resume.mockImplementationOnce(async (task) => ({
      ...witness(task),
      kind: 'not-accepted',
    }));
    const host = await f.takeover();
    const worker = f.worker(host);
    await expect(worker.recoverOne(signal)).resolves.toBe(true);
    expect(f.send).toHaveBeenCalledTimes(1);
    const [resumed, checkpoint] = f.resume.mock.lastCall!;
    expect(resumed.id).toBe(original.id);
    expect(resumed.attempt?.attemptId).not.toBe(original.attempt?.attemptId);
    expect(checkpoint).toBe('native-checkpoint-1');
    f.observe.mockImplementationOnce(async (task) => ({
      ...witness(task),
      kind: 'not-accepted',
    }));
    await expect(worker.recheckUncertain(job.id, signal)).resolves.toBe(true);
    expect(await f.state(job.id)).toBe('uncertain');
    await f.prompt(f.b);
    expect(await worker.dispatchOne(signal)).toBe(false);

    f.observe.mockImplementationOnce(async (task) => ({
      ...witness(task),
      kind: 'succeeded',
    }));
    await expect(worker.recheckUncertain(job.id, signal)).resolves.toBe(true);
    expect(await f.state(job.id)).toBe('succeeded');
    expect(await worker.dispatchOne(signal)).toBe(true);
  }, 30_000);

  it('joins native intake across a cancel race, repairs a blank preset, and rejects revoked authority', async () => {
    const f = await setup();
    const scheduled = await f.submitScheduled(f.a);
    const found = f.sessions.get(f.a.nativeSessionId)!;
    f.sessions.set(f.a.nativeSessionId, {
      ...found,
      agentPreset: 'standard',
      liveAgentPreset: 'standard',
    });
    let enter!: (task: DEntryTaskClaim) => void;
    const entered = new Promise<DEntryTaskClaim>((resolve) => {
      enter = resolve;
    });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.send.mockImplementationOnce(async (task) => {
      enter(task);
      await hold;
      return { ...witness(task), kind: 'accepted' };
    });
    const worker = f.worker();
    const dispatch = worker.dispatchOne(signal);
    try {
      const armed = await Promise.race([
        entered,
        dispatch.then(() => {
          throw Error('missing dispatch');
        }),
      ]);
      expect(armed.id).toBe(scheduled.id);
      expect(await f.queue.cancel(f.context, scheduled.id)).toBe(
        'already_started',
      );
      expect(f.sessions.get(f.a.nativeSessionId)?.agentPreset).toBe(
        f.a.preset.agentPreset,
      );
      expect(() =>
        worker.finish(armed, {
          ...witness(armed),
          attemptId: randomUUID(),
          kind: 'succeeded',
        }),
      ).toThrow('D_ENTRY_TASK_RECEIPT_MISMATCH');
      // Terminal notification can reach PostgreSQL before the submission ACK.
      await expect(
        worker.finish(armed, { ...witness(armed), kind: 'succeeded' }),
      ).resolves.toBe(true);
    } finally {
      release();
      await dispatch;
    }
    expect(await f.state(scheduled.id)).toBe('succeeded');

    const revokedSchedule = await f.submitScheduled(f.b);
    f.scheduled.delete(revokedSchedule.occurrence);
    await expect(worker.dispatchOne(signal)).rejects.toThrow(
      'authorization_denied',
    );
    expect(await f.state(revokedSchedule.id)).toBe('failed');
    const revokedHuman = await f.prompt(f.a);
    await revokeSession(f.login.token);
    await expect(worker.dispatchOne(signal)).rejects.toThrow(
      'authorization_denied',
    );
    await expect(f.queue.read(f.context)).rejects.toThrow(
      'authorization_denied',
    );
    expect(await f.state(revokedHuman.id)).toBe('failed');
    expect(f.send).toHaveBeenCalledTimes(1);
  }, 30_000);
});
