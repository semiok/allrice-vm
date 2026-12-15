import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  assertDEntryAccountHostWriter,
  assertDEntryCutoverAdmission,
  createDEntryCutoverGateStore,
  createDEntryAccountHostStore,
  createDEntryTaskQueue,
  DEntryAccountHostFenceError,
  authenticateSession,
  createChatSession,
  createEmployeeInstance,
  createSession,
  dEntryReleasePolicyKey,
  readDEntryEmployeeSessionOrigin,
  readDEntryBacklogWakeBatch,
  readDEntryUpgradeQueue,
  runDEntryCutoverWrite,
} from '@allrice/database';
import {
  dEntryEmployeeAgentPresetId,
  type DEntryAccountExecutionFence,
  type DEntryAccountHostKey,
  type DEntryAccountHostStop,
  type DEntryAccountVm,
} from '@allrice/contracts';
import {
  PostgresPersonVmStore,
  PERSON_VM_IDLE_MS,
  type PersonVmManagedJob,
  PersonVmError,
} from '@allrice/person-vm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from '../../../../packages/database/src/core/client.ts';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { spawnMicrosandboxManagedProbe } from '../../../../packages/person-vm/src/microsandbox-bootstrap.ts';
import {
  createAccountHostSupervisor,
  joinAccountHostJob,
  type DEntryAccountHostProcessPort,
  type DEntryAccountIdleEvidence,
  type DEntryAccountProcessObservation,
} from './account-host-supervisor.js';

import { createStageAAccountRuntime } from './account-runtime.js';
import { createEmployeeSessionAuthority } from './employee-session-authority.js';
import { createAccountHostDocument } from './account-host/document.js';
import { createAccountHostInbox } from './account-host/inbox.js';
import { createAccountHostNative } from './account-host/native.js';
import type { AccountHostInput, Entry } from './account-host/state.js';
import type { NativeWebOwner } from './owner.js';
import {
  startCurrentDEntryPersonVmHost,
  startDEntryPersonVmHost,
} from '../person-vm/start-dentry-person-vm-host.js';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;
const signal = () => new AbortController().signal;
const ready = (
  host: DEntryAccountHostKey,
): DEntryAccountProcessObservation => ({
  kind: 'ready',
  host,
  jobId: 'job-' + host.generation,
});
const exited = (
  host: DEntryAccountHostKey,
): DEntryAccountHostStop & { kind: 'job-joined' } => ({
  kind: 'job-joined',
  host,
  jobId: 'job-' + host.generation,
  receiptId: randomUUID(),
});

function barrier() {
  let done!: () => void;
  const pending = new Promise<void>((resolve) => {
    done = resolve;
  });
  return { pending, done };
}

function stubProcess() {
  const jobs = new Map<string, DEntryAccountProcessObservation>();
  const port = {
    launch: vi.fn<DEntryAccountHostProcessPort['launch']>(async (host) => {
      const observation = ready(host);
      jobs.set(host.generation, observation);
      return observation;
    }),
    observe: vi.fn<DEntryAccountHostProcessPort['observe']>(
      async ({ key, phase }) => {
        const observation = jobs.get(key.generation);
        if (
          phase === 'running' &&
          observation?.kind === 'idle-undispatched' &&
          !observation.joined
        )
          return ready(key);
        return observation ?? { kind: 'waiting' };
      },
    ),
    recover: vi.fn<DEntryAccountHostProcessPort['recover']>(async () => null),
    withIdleFence: async (_host, _signal, run) => run(null),
  } satisfies DEntryAccountHostProcessPort;
  return { port, jobs };
}

suite('MET-299 A3 account Host supervisor on real PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;

  beforeAll(async () => {
    vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', 'sha256:' + 'a'.repeat(64));
    fixture = await createRuntimeFixtureDatabase({
      ownSchemaOnly: true,
      // The cutover advisory lock is shared across schemas in one database.
      ownDatabase: true,
    });
    vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
  }, 120_000);
  afterAll(async () => {
    try {
      if (fixture)
        expect(await fixture.close()).toMatchObject({
          isolatedDatabaseRemoved: true,
        });
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  }, 30_000);

  async function putVm(vm: DEntryAccountVm) {
    await fixture.db`insert into person_virtual_machines
      (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
      values (${vm.personId},${vm.vmId},${vm.organizationId},'running','warm',true,
        ${vm.instanceId},${vm.leaseEpoch},'{}')
      on conflict (person_id) do update set phase='running',
        instance_id=excluded.instance_id,lease_epoch=excluded.lease_epoch`;
  }

  async function withPhysicalFreeze<T>(
    personId: string,
    run: (owner: string) => Promise<T>,
  ) {
    const owner = randomUUID();
    await fixture.db`update person_virtual_machines set lease_owner=${owner},
      lease_expires_at=clock_timestamp()+interval '1 minute'
      where person_id=${personId}`;
    try {
      return await run(owner);
    } finally {
      await fixture.db`update person_virtual_machines set lease_owner=null,lease_expires_at=null
        where person_id=${personId} and lease_owner=${owner}`;
    }
  }

  async function makeVm(
    organizationId: string = randomUUID(),
    personId: string = randomUUID(),
  ) {
    const vm = {
      organizationId,
      personId,
      vmId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
    };
    await putVm(vm);
    return vm;
  }

  it('retires a joined terminal watch and keeps a newer start observed across the retirement read', async () => {
    const personId = randomUUID();
    const organizationId = randomUUID();
    const store = createDEntryAccountHostStore(fixture.db);
    const vmStore = new PostgresPersonVmStore(() =>
      database.createDedicatedDatabase(fixture.db),
    );
    const reads = vi.spyOn(vmStore, 'read');
    const hostReads = vi.spyOn(store, 'read');
    const retirementRead = barrier();
    const release = barrier();
    const readProof = store.canRetirePhysicalWatch;
    let pauseProof = true;
    const retire = vi
      .spyOn(store, 'canRetirePhysicalWatch')
      .mockImplementation(async (...args) => {
        const allowed = await readProof(...args);
        if (allowed && pauseProof) {
          pauseProof = false;
          retirementRead.done();
          await release.pending;
        }
        return allowed;
      });
    const forbidden = vi.fn(() => {
      throw Error('unexpected native account call');
    });
    const report = vi.fn();
    const account = createStageAAccountRuntime({
      lifetime: signal(),
      accountStore: store,
      vmStore,
      disk: { inspect: forbidden },
      native: {
        attestAccountGuest: forbidden,
        launchPreparedAccountGuest: forbidden,
        inspectAccountGuestJob: forbidden,
      },
      resolveLaunchProfile: forbidden,
      memoryGuestPlan: forbidden,
      control: {
        command: forbidden,
        get: forbidden,
        retireAfterPhysicalStop: forbidden,
      },
    });
    const watch = account.watchAccount(personId, report);
    try {
      await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(1));
      expect(account.watchAccount(personId, report)).toBe(watch);
      const vm = await makeVm(organizationId, personId);
      const request = randomUUID();
      const { db } = fixture;
      const publishStopped = () => db`update person_virtual_machines
        set phase='stopped', stopped_at=clock_timestamp(), egress_receipt=null
        where person_id=${personId}`;
      await db`insert into person_vm_audit
        (vm_id,person_id,organization_id,request_id,action,result,lease_epoch)
        values (${vm.vmId},${personId},${organizationId},${request},
          'stop.idle-dispatch','started',${vm.leaseEpoch})`;
      await publishStopped();
      await vi.waitFor(
        async () => {
          const first = retire.mock.results[0];
          expect(first?.type).toBe('return');
          await expect(first?.value).resolves.toBe(false);
        },
        { timeout: 5_000 },
      );
      expect(account.watchAccount(personId, report)).toBe(watch);
      await db`insert into person_vm_audit
        (vm_id,person_id,organization_id,request_id,action,result,lease_epoch)
        values
          (${vm.vmId},${personId},${organizationId},${request},'stop.idle-dispatch','succeeded',${vm.leaseEpoch}),
          (${vm.vmId},${personId},${organizationId},${request},'stop','succeeded',${vm.leaseEpoch})`;
      await retirementRead.pending;
      await db`update person_virtual_machines
        set phase='running', instance_id=${randomUUID()}, lease_epoch=2, stopped_at=null, egress_receipt='{}'
        where person_id=${personId}`;
      expect(account.watchAccount(personId, report)).toBe(watch);
      release.done();
      await vi.waitFor(() => expect(hostReads).toHaveBeenCalledWith(personId), {
        timeout: 5_000,
      });
      await publishStopped();
      await watch;
      const next = account.watchAccount(personId, report);
      expect(next).not.toBe(watch);
      await next;
      expect(report).not.toHaveBeenCalled();
      expect(forbidden).not.toHaveBeenCalled();
    } finally {
      release.done();
      await account.close();
    }
  }, 15_000);

  it('observes a ready Host without waiting on its writer row lock', async () => {
    const store = createDEntryAccountHostStore(fixture.db);
    const vm = await makeVm();
    const { port } = stubProcess();
    const supervisor = createAccountHostSupervisor({
      store,
      process: port,
      lifetime: signal(),
    });
    const first = await supervisor.acquire(vm, signal());
    expect(first.kind).toBe('ready');
    const locked = barrier();
    const release = barrier();
    const lock = fixture.db.begin(async (tx) => {
      await tx`select person_id from allrice_d_entry_account_hosts
        where person_id=${vm.personId} for update`;
      locked.done();
      await release.pending;
    });
    let checking: ReturnType<typeof supervisor.reconcile> | undefined;
    try {
      await Promise.race([locked.pending, lock]);
      checking = supervisor.reconcile(vm, AbortSignal.timeout(3_000));
      const result = await Promise.race([
        checking,
        delay(3_000, 'still waiting for the writer row lock', { ref: false }),
      ]);
      expect(result).toEqual(first);
      expect(port.observe).toHaveBeenCalledOnce();
    } finally {
      release.done();
      await Promise.allSettled([lock, checking]);
    }
  });

  async function bindSession() {
    const f = await createRunAuthorityFixture(fixture.db, { configure: false });
    const { db } = fixture;
    const login = await createSession(f.user);
    const context = await authenticateSession(login.token, {
      organizationId: f.org,
      workspaceId: f.workspace,
    });
    if (!context) throw Error('fixture login failed');
    await db`insert into allrice_settings(scope_type,key,value)
      values ('system',${dEntryReleasePolicyKey},${db.json({
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections: [{ organizationId: f.org, personId: f.user }],
      })})`;
    const employee = await createEmployeeInstance(context, {
      expectedOwnerId: f.user,
      workspaceId: f.workspace,
      requestId: randomUUID(),
      profile: { name: 'A3 fault fixture' },
    });
    const root = await createChatSession(
      context,
      {
        workspaceId: f.workspace,
        employeeInstanceId: employee.id,
        title: 'A3 recovery fixture',
      },
      { executionGeneration: '4.0' },
    );
    const thread = {
      id: root.id,
      workspace_id: f.workspace,
      employee_instance_id: employee.id,
      employee_version_id: employee.source.employeeVersionId,
    };
    const preset = dEntryEmployeeAgentPresetId(
      thread.employee_instance_id,
      employee.revision,
      thread.employee_version_id,
    );
    const vm = await makeVm(f.org, f.user);
    const nativeWorkspaceId = randomUUID();
    const nativeSessionId = randomUUID();
    await db`insert into allrice_d_entry_employee_presets
      (id,organization_id,workspace_id,person_id,employee_instance_id,
        employee_revision,employee_version_id,instructions)
      values (${preset},${vm.organizationId},${thread.workspace_id},${vm.personId},
        ${thread.employee_instance_id},${employee.revision},${thread.employee_version_id},'fixture')`;
    await db`insert into allrice_d_entry_employee_root_claims
      (thread_id,operation_id,vm_id,native_workspace_id,preset_id)
      values (${thread.id},${randomUUID()},${vm.vmId},${nativeWorkspaceId},${preset})`;
    await db`insert into allrice_d_entry_employee_sessions
      (vm_id,native_session_id,organization_id,workspace_id,person_id,employee_instance_id,
        thread_id,native_workspace_id,cwd,preset_id)
      values (${vm.vmId},${nativeSessionId},${vm.organizationId},${thread.workspace_id},
        ${vm.personId},${thread.employee_instance_id},${thread.id},${nativeWorkspaceId},
        ${'/work/employees/' + thread.employee_instance_id},${preset})`;
    const origin = await readDEntryEmployeeSessionOrigin(
      { ...vm, nativeSessionId },
      db,
    );
    if (!origin) throw Error('missing A1 fixture binding');
    return { vm, origin };
  }

  it('coalesces concurrent foreground and scheduled wake with a second Worker and joins the exact predecessor before launch', async () => {
    const store = createDEntryAccountHostStore(fixture.db);
    const vm = await makeVm();
    const { port, jobs } = stubProcess();
    const entered = barrier();
    const release = barrier();
    const owner = new AbortController();
    const page = new AbortController();
    const first = createAccountHostSupervisor({
      store,
      process: port,
      lifetime: owner.signal,
    });
    const restarted = createAccountHostSupervisor({
      store,
      process: port,
      lifetime: signal(),
    });
    port.launch.mockImplementationOnce(async (host, lifetime) => {
      entered.done();
      await release.pending;
      lifetime.throwIfAborted();
      const observation = ready(host);
      jobs.set(host.generation, observation);
      return observation;
    });
    const opening = first.acquire(vm, page.signal);
    try {
      await entered.pending;
      page.abort();
      const waiting = await Promise.all(
        Array.from({ length: 6 }, () => restarted.acquire(vm, signal())),
      );
      expect(waiting.every(({ kind }) => kind === 'waiting')).toBe(true);
      expect(port.launch).toHaveBeenCalledTimes(1);
    } finally {
      release.done();
    }
    const initial = await opening;
    expect(initial.kind).toBe('ready');
    if (initial.kind !== 'ready') throw Error('missing initial Host');
    owner.abort(); // New Worker adopts the still-running DSH, retaining its generation.
    await expect(restarted.acquire(vm, signal())).resolves.toEqual(initial);
    expect(port.launch).toHaveBeenCalledTimes(1);
    const key = initial.host;
    await fixture.db`update person_virtual_machines set lease_owner=${randomUUID()},
      lease_expires_at=clock_timestamp()+interval '1 minute'
      where person_id=${key.personId}`;
    await expect(store.withWriter(key, async () => true)).rejects.toThrow(
      'D_ENTRY_ACCOUNT_HOST_FENCE',
    );
    await expect(restarted.acquire(vm, signal())).rejects.toThrow(
      'D_ENTRY_ACCOUNT_HOST_FENCE',
    );
    await fixture.db`update person_virtual_machines set lease_owner=null,lease_expires_at=null
      where person_id=${key.personId}`;

    expect(
      await store.confirmStopped({
        ...exited(key),
        host: { ...key, leaseEpoch: key.leaseEpoch + 1 },
      }),
    ).toBe(false);
    jobs.set(key.generation, { kind: 'waiting' }); // Lost socket is not exit proof.
    await expect(restarted.reconcile(vm, signal())).resolves.toMatchObject({
      kind: 'waiting',
    });
    expect(port.launch).toHaveBeenCalledTimes(1);
    jobs.set(key.generation, { kind: 'stopped', proof: exited(key) });
    const after = await restarted.reconcile(vm, signal());
    expect(after.kind).toBe('ready');
    expect(port.launch).toHaveBeenCalledTimes(2);
    await expect(store.withWriter(key, async () => true)).rejects.toThrow(
      'D_ENTRY_ACCOUNT_HOST_FENCE',
    );
    expect(await store.confirmStopped(exited(key))).toBe(false);
  }, 20_000);

  it('recovers a joined account Host exit without launching or retiring another account', async () => {
    const store = createDEntryAccountHostStore(fixture.db);
    const vm = await makeVm();
    const other = await makeVm(vm.organizationId);
    const { port, jobs } = stubProcess();
    const restarted = createAccountHostSupervisor({
      store,
      process: port,
      lifetime: signal(),
    });
    const first = await restarted.acquire(vm, signal());
    const unaffected = await restarted.acquire(other, signal());
    if (first.kind !== 'ready' || unaffected.kind !== 'ready')
      throw Error('missing Host');
    jobs.set(first.host.generation, {
      kind: 'stopped',
      proof: exited(first.host),
    });
    const [after, same] = await Promise.all([
      restarted.reconcile(vm, signal()),
      restarted.reconcile(other, signal()),
    ]);
    expect(after).toMatchObject({ kind: 'ready', host: vm });
    expect(after).not.toEqual(first);
    expect(same).toEqual(unaffected);
    expect(
      port.launch.mock.calls.filter(
        ([host]) => host.personId === other.personId,
      ),
    ).toHaveLength(1);
    await expect(
      store.withWriter(unaffected.host, async () => true),
    ).resolves.toBe(true);
  }, 20_000);

  it('leaves a joined empty Host available for the next foreground attempt', async () => {
    const store = createDEntryAccountHostStore(fixture.db);
    const vm = await makeVm();
    const { port, jobs } = stubProcess();
    const canRelaunch = vi.fn(async () => false);
    const supervisor = createAccountHostSupervisor({
      store,
      process: { ...port, canRelaunch },
      lifetime: signal(),
    });
    const first = await supervisor.acquire(vm, signal());
    if (first.kind !== 'ready') throw Error('missing Host');
    jobs.set(first.host.generation, {
      kind: 'stopped',
      proof: exited(first.host),
    });
    await expect(supervisor.reconcile(vm, signal())).resolves.toEqual({
      kind: 'wake-required',
    });
    expect(port.launch).toHaveBeenCalledTimes(1);
    expect(await store.read(vm.personId)).toMatchObject({ phase: 'stopped' });
    await expect(supervisor.acquire(vm, signal())).resolves.toMatchObject({
      kind: 'ready',
    });
    expect(port.launch).toHaveBeenCalledTimes(2);
  }, 20_000);

  it('reports the replacement when a demand wins between retirement and the reconciliation read', async () => {
    const store = createDEntryAccountHostStore(fixture.db);
    const vm = await makeVm();
    const { port, jobs } = stubProcess();
    const demand = createAccountHostSupervisor({
      store,
      process: port,
      lifetime: signal(),
    });
    const initial = await demand.acquire(vm, signal());
    if (initial.kind !== 'ready') throw Error('missing Host');
    jobs.set(initial.host.generation, {
      kind: 'stopped',
      proof: exited(initial.host),
    });
    let replacement: Awaited<ReturnType<typeof demand.acquire>> | undefined;
    const reading = {
      ...store,
      async read(personId: string) {
        const row = await store.read(personId);
        if (row?.phase !== 'stopped') return row;
        replacement = await demand.acquire(vm, signal());
        return store.read(personId);
      },
    };
    const watcher = createAccountHostSupervisor({
      store: reading,
      process: port,
      lifetime: signal(),
    });
    const observed = await watcher.reconcile(vm, signal());
    expect(replacement?.kind).toBe('ready');
    expect(observed).toEqual({ ...replacement, kind: 'waiting' });
    expect(port.launch).toHaveBeenCalledTimes(2);
  }, 20_000);

  it('keeps a stopped watch for open recovery and rechecks cutover before recording that recovery', async () => {
    const { db } = fixture;
    const { vm, origin } = await bindSession();
    const store = createDEntryAccountHostStore(db);
    const gate = createDEntryCutoverGateStore(db);
    const plan = {
      cutoverId: randomUUID(),
      generation: '42',
      fence: randomUUID(),
      plan: 'a'.repeat(64),
    };
    try {
      const {
        record: { key: first },
      } = await store.reserve(vm);
      const stopped = exited(first);
      await store.registerJob(first, stopped.jobId);
      await store.publishReady(first);
      const ticket = {
        executionId: randomUUID(),
        nativeSessionId: origin.binding.nativeSessionId,
      };
      await store.withWriter(first, (writer) => writer.claim(ticket));
      expect(await store.confirmStopped(stopped)).toBe(true);
      await db`update person_virtual_machines set phase='stopped',egress_receipt=null,
        stopped_at=clock_timestamp() where person_id=${vm.personId}`;
      await expect(store.canRetirePhysicalWatch(vm, signal())).resolves.toBe(
        false,
      );
      await db`update person_virtual_machines set phase='running',egress_receipt='{}',
        stopped_at=null where person_id=${vm.personId}`;
      const {
        record: { key: next },
      } = await store.reserve(vm);
      const [candidate] = await store.readRecoveryCandidates(next);
      expect(candidate).toMatchObject(ticket);
      const gated = createDEntryAccountHostStore(db, undefined, {
        requireCutover: true,
      });
      await gate.freeze(plan);
      await expect(
        gated.recordRecovery(next, candidate!, { state: 'requeue' }),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await expect(
        store.readRecoveryFor(origin.binding, ticket.executionId),
      ).resolves.toBeNull();
      const receipt = 'b'.repeat(64);
      await gate.openOnce(plan, receipt, async () => receipt);
      await gated.recordRecovery(next, candidate!, { state: 'requeue' });
      await expect(
        store.readRecoveryFor(origin.binding, ticket.executionId),
      ).resolves.toBe('requeue');
    } finally {
      await db`delete from allrice_settings where scope_type='system' and (
        key=${dEntryReleasePolicyKey} and value->'selections' @> ${db.json([{ organizationId: vm.organizationId, personId: vm.personId }])}
        or key='d_entry_account_cutover' and value->>'cutoverId'=${plan.cutoverId}
      )`;
    }
  });

  it('preserves a queued and joined-uncertain backlog across a physical stop and wakes only a current login', async () => {
    const { db } = fixture;
    const { vm, origin } = await bindSession();
    const store = createDEntryAccountHostStore(db);
    const first = (await store.reserve(vm)).record.key;
    const joined = exited(first);
    await store.registerJob(first, joined.jobId);
    await store.publishReady(first);
    const login = await createSession(vm.personId);
    const { workspaceId, employeeInstanceId, threadId, nativeSessionId } =
      origin.binding;
    const queued = randomUUID(),
      uncertain = randomUUID(),
      attempt = randomUUID();
    const delegationRequest = uncertain.replaceAll('-', '').repeat(2);
    const read = (host = first, joinedHost = false) =>
      db.begin('read only', (tx) =>
        readDEntryUpgradeQueue(tx, host, joinedHost),
      );
    const find = (
      items: Awaited<ReturnType<typeof read>>,
      executionId: string,
    ) => items.tasks.find((task) => task.executionId === executionId);
    try {
      await db`insert into allrice_d_entry_task_quotas (person_id,next_position) values (${vm.personId},2)`;
      await db`insert into allrice_d_entry_task_queue
        (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,thread_id,
          vm_id,native_session_id,source,request_id,login_session_id,input,state)
        values (${queued},1,1,${vm.personId},${vm.organizationId},${workspaceId},${employeeInstanceId},${threadId},
          ${vm.vmId},${nativeSessionId},'prompt',${queued},${login.id},'{}','queued'),
        (${uncertain},2,2,${vm.personId},${vm.organizationId},${workspaceId},${employeeInstanceId},${threadId},
          ${vm.vmId},${nativeSessionId},'delegation',${delegationRequest},${login.id},
          ${db.json({ delegation: { runId: randomUUID(), nativeSessionId, callId: 'original-delegation-call' } })},'queued')`;
      expect(find(await read(), queued)).toMatchObject({
        disposition: 'retained',
      });
      await db.begin(async (tx) => {
        await tx`update allrice_d_entry_task_queue set state='uncertain',claim_id=${attempt},
          claim_instance_id=${vm.instanceId},claim_epoch=${vm.leaseEpoch},claim_generation=${first.generation},
          native_attempt_id=${attempt},native_operation='dispatch',native_instance_id=${vm.instanceId},
          native_epoch=${vm.leaseEpoch},native_generation=${first.generation} where id=${uncertain}`;
        await tx`insert into allrice_d_entry_account_execution_fences
          (person_id,organization_id,execution_id,generation,vm_id,native_session_id,stage)
          values (${vm.personId},${vm.organizationId},${uncertain},${first.generation},${vm.vmId},${nativeSessionId},'effect-unknown')`;
      });
      expect(find(await read(), uncertain)).toMatchObject({
        disposition: 'active',
      });
      await db`update allrice_d_entry_account_execution_fences set organization_id=${randomUUID()} where execution_id=${uncertain}`;
      expect(
        (await read(first, true)).tasks.filter(
          ({ executionId }) => executionId === uncertain,
        ),
      ).toEqual([
        expect.objectContaining({ disposition: 'unconfirmed' }),
        expect.objectContaining({ disposition: 'unconfirmed' }),
      ]);
      await db`update allrice_d_entry_account_execution_fences set organization_id=${vm.organizationId} where execution_id=${uncertain}`;
      expect(await store.confirmStopped(joined)).toBe(true);
      await db`update person_virtual_machines set phase='stopped',egress_receipt=null,stopped_at=clock_timestamp() where person_id=${vm.personId}`;
      await db`update allrice_d_entry_task_queue set input=input || jsonb_build_object('nativeDispatchScopeId',${randomUUID()}::text)
        where id=${uncertain}`;
      expect(find(await read(first, true), uncertain)).toMatchObject({
        disposition: 'unconfirmed',
      });
      await db`update allrice_d_entry_task_queue set native_operation='resume' where id=${uncertain}`;
      expect(find(await read(first, true), uncertain)).toMatchObject({
        disposition: 'unconfirmed',
      });
      await db`update allrice_d_entry_task_queue set input=input-'nativeDispatchScopeId',native_operation='dispatch' where id=${uncertain}`;
      await db`update allrice_d_entry_task_queue set native_generation=${randomUUID()} where id=${uncertain}`;
      expect(find(await read(first, true), uncertain)).toMatchObject({
        disposition: 'unconfirmed',
      });
      await db`update allrice_d_entry_task_queue set native_generation=${first.generation} where id=${uncertain}`;
      expect(find(await read(first, true), uncertain)).toMatchObject({
        disposition: 'confirmed-inactive',
        state: 'uncertain',
        attemptId: attempt,
      });
      expect(await readDEntryBacklogWakeBatch(null, db)).toContainEqual(
        expect.objectContaining({
          personId: vm.personId,
          vmId: vm.vmId,
          loginSessionId: login.id,
        }),
      );
      await db`update allrice_sessions set revoked_at=clock_timestamp() where id=${login.id}`;
      expect(await readDEntryBacklogWakeBatch(null, db)).not.toContainEqual(
        expect.objectContaining({ personId: vm.personId }),
      );
      expect(
        await db`select state,native_attempt_id from allrice_d_entry_task_queue where id=${uncertain}`,
      ).toEqual([{ state: 'uncertain', native_attempt_id: attempt }]);
      expect(
        await db`select stage,superseded_by from allrice_d_entry_account_execution_fences where execution_id=${uncertain}`,
      ).toEqual([{ stage: 'effect-unknown', superseded_by: null }]);
    } finally {
      await db`delete from allrice_settings where scope_type='system' and key=${dEntryReleasePolicyKey}
        and value->'selections' @> ${db.json([{ organizationId: vm.organizationId, personId: vm.personId }])}`;
    }
  });

  it('recovers each execution phase without reissuing an unknown dispatch or external effect', async () => {
    const store = createDEntryAccountHostStore(fixture.db);
    const { vm, origin } = await bindSession();
    const { port, jobs } = stubProcess();
    const service = createAccountHostSupervisor({
      store,
      process: port,
      lifetime: signal(),
    });
    const start = await service.acquire(vm, signal());
    if (start.kind !== 'ready') throw Error('missing Host');
    const key = start.host;
    const ref = () => ({
      executionId: randomUUID(),
      nativeSessionId: origin.binding.nativeSessionId,
    });
    const unclaimed = ref(),
      claimed = ref(),
      noAck = ref(),
      accepted = ref(),
      streamed = ref(),
      external = ref(),
      foreignReceipt = ref();
    const acceptedMessage = randomUUID(),
      streamedMessage = randomUUID();
    const { db } = fixture;
    await db`create table a3_fixture_external_effects (execution_id uuid primary key, debit integer not null)`;
    await store.withWriter(key, async (writer) => {
      for (const row of [
        claimed,
        noAck,
        accepted,
        streamed,
        external,
        foreignReceipt,
      ])
        await writer.claim(row);
      for (const row of [noAck, accepted, streamed, external, foreignReceipt])
        await writer.progress(row, { stage: 'dispatching' });
      for (const [row, messageId] of [
        [accepted, acceptedMessage],
        [streamed, streamedMessage],
        [external, randomUUID()],
        [foreignReceipt, randomUUID()],
      ] as const)
        await writer.progress(row, { stage: 'accepted', messageId, cursor: 3 });
      await writer.progress(streamed, { stage: 'streaming', cursor: 29 });
      await writer.progress(external, { stage: 'effect-unknown' });
      // A5 has durable accounting even when its external ACK is lost.
      await writer.tx`insert into a3_fixture_external_effects values (${external.executionId},120)`;
    });
    await expect(
      store.readRecoveryFor(origin.binding, external.executionId),
    ).resolves.toBe('needs-reconciliation');
    port.recover.mockImplementation(
      async (_new, row: DEntryAccountExecutionFence) => {
        const forged = row.executionId === foreignReceipt.executionId;
        return {
          executionId: row.executionId,
          predecessor: row.generation,
          sessionId: forged ? randomUUID() : row.nativeSessionId,
          messageId: row.messageId!,
          cursor: row.cursor! + 1,
          disposition: 'native-resumable',
        };
      },
    );
    jobs.set(key.generation, { kind: 'stopped', proof: exited(key) });
    const recovered = await service.reconcile(vm, signal());
    if (recovered.kind !== 'ready') throw Error('missing replacement Host');
    const next = recovered.host;
    expect(next.generation).not.toBe(key.generation);
    expect(
      port.recover.mock.calls.map(([, prior]) => prior.executionId).sort(),
    ).toEqual(
      [
        accepted.executionId,
        streamed.executionId,
        foreignReceipt.executionId,
      ].sort(),
    );
    const statuses = await Promise.all(
      [
        unclaimed,
        claimed,
        noAck,
        accepted,
        streamed,
        external,
        foreignReceipt,
      ].map((row) => store.readRecoveryFor(origin.binding, row.executionId)),
    );
    expect(statuses).toEqual([
      null,
      'requeue',
      'needs-reconciliation',
      'resume-native',
      'resume-native',
      'needs-reconciliation',
      'needs-reconciliation',
    ]);
    const adopt = (row: typeof accepted) =>
      store.withWriter(next, (writer) => writer.adopt(row, key.generation));
    await expect(adopt(claimed)).resolves.toEqual({ kind: 'requeue' });
    await expect(adopt(accepted)).resolves.toEqual({
      kind: 'resume-native',
      messageId: acceptedMessage,
      cursor: 4,
    });
    await expect(adopt(streamed)).resolves.toEqual({
      kind: 'resume-native',
      messageId: streamedMessage,
      cursor: 30,
    });
    await expect(adopt(accepted)).rejects.toThrow('D_ENTRY_ACCOUNT_HOST_FENCE');
    await expect(adopt(external)).rejects.toThrow('D_ENTRY_ACCOUNT_HOST_FENCE');
    await expect(
      store.withWriter(next, (writer) => writer.claim(noAck)),
    ).rejects.toThrow('D_ENTRY_ACCOUNT_HOST_FENCE');
    await expect(
      store.withWriter(next, (writer) => writer.claim(unclaimed)),
    ).resolves.toBeUndefined();
    expect(await db`select * from a3_fixture_external_effects`).toEqual([
      { execution_id: external.executionId, debit: 120 },
    ]);
    expect(
      await store.readRecoveryFor(
        { ...origin.binding, organizationId: randomUUID() },
        external.executionId,
      ),
    ).toBeNull();
  }, 30_000);

  it('honors the 19:59/20:00 boundary and rejects work during an unresolved physical idle stop', async () => {
    const baseline = Date.parse('2026-11-30T12:00:00Z');
    let now = baseline;
    const store = createDEntryAccountHostStore(fixture.db, () => new Date(now));
    const vm = await makeVm();
    const { port, jobs } = stubProcess();
    const closing = barrier(),
      finish = barrier();
    let activity: Partial<DEntryAccountIdleEvidence> = {};
    const requestStop = vi.fn(async (stopId: string) => {
      await fixture.db`insert into person_vm_audit
        (vm_id,person_id,organization_id,request_id,action,result,lease_epoch)
        values (${vm.vmId},${vm.personId},${vm.organizationId},${stopId},'stop.idle-dispatch','started',${vm.leaseEpoch})`;
      closing.done();
      await finish.pending;
      throw Error('stop receipt lost');
    });
    port.withIdleFence = async (host, _signal, run) =>
      withPhysicalFreeze(vm.personId, (freezeOwner) =>
        run({
          freezeOwner,
          sample: {
            host,
            continuousIdleSince: new Date(baseline),
            continuousIdleMs: now - baseline,
            nextWakeAt: null,
            queued: 0,
            active: 0,
            activePtys: 0,
            activeSchedules: 0,
            cleanup: 'joined',
            ...activity,
          },
          stop: requestStop,
        }),
      );
    const service = createAccountHostSupervisor({
      store,
      process: port,
      lifetime: signal(),
    });
    const start = await service.acquire(vm, signal());
    if (start.kind !== 'ready') throw Error('missing Host');
    now = baseline + 19 * 60_000 + 59_000;
    await service.reconcile(vm, signal());
    expect(requestStop).not.toHaveBeenCalled();
    now = baseline + 20 * 60_000;
    expect(PERSON_VM_IDLE_MS).toBe(20 * 60_000);
    for (activity of [
      { queued: 1 },
      { active: 1 },
      { activePtys: 1 },
      { cleanup: 'unknown' as const },
      { activeSchedules: 1 },
      { nextWakeAt: new Date(now) },
    ])
      await service.reconcile(vm, signal());
    expect(requestStop).not.toHaveBeenCalled();
    activity = {};
    const idle = service
      .reconcile(vm, signal())
      .catch((error: unknown) => error);
    try {
      await closing.pending;
      await expect(service.acquire(vm, signal())).rejects.toThrow(
        'D_ENTRY_ACCOUNT_HOST_FENCE',
      );
      expect(port.launch).toHaveBeenCalledTimes(1);
      expect(await store.confirmStopped(exited(start.host))).toBe(false);
      await expect(
        store.withWriter(start.host, async () => true),
      ).rejects.toThrow('D_ENTRY_ACCOUNT_HOST_FENCE');
    } finally {
      finish.done();
    }
    expect(await idle).toMatchObject({ message: 'stop receipt lost' });
    const attempted = await store.read(vm.personId);
    expect(attempted).toMatchObject({
      phase: 'stopping',
      stopDispatched: true,
    });
    expect(attempted?.stopFreezeOwner).toBeTruthy();
    await fixture.db`update person_virtual_machines set lease_owner=${attempted!.stopFreezeOwner},
      lease_expires_at=clock_timestamp()+interval '1 minute' where person_id=${vm.personId}`;
    jobs.set(start.host.generation, {
      kind: 'idle-undispatched',
      host: start.host,
      stopId: attempted!.stopId!,
      jobId: 'job-' + start.host.generation,
      freezeOwner: attempted!.stopFreezeOwner,
      orphanedFreeze: true,
    });
    await expect(service.reconcile(vm, signal())).rejects.toThrow(
      'D_ENTRY_ACCOUNT_HOST_FENCE',
    );
    expect(
      await fixture.db`select lease_owner from person_virtual_machines
      where person_id=${vm.personId}`,
    ).toEqual([{ lease_owner: attempted!.stopFreezeOwner }]);
    await fixture.db`update person_virtual_machines set lease_owner=null,lease_expires_at=null
      where person_id=${vm.personId}`;

    const proof = {
      kind: 'vm-stopped',
      host: start.host,
      receiptId: randomUUID(),
    } as const;
    expect(await store.confirmStopped(proof)).toBe(false); // PG still says same VM is live.
    await fixture.db`update person_virtual_machines set phase='stopped' where person_id=${vm.personId}`;
    jobs.set(start.host.generation, { kind: 'stopped', proof });
    const nextVm = { ...vm, leaseEpoch: 2, instanceId: randomUUID() };
    await putVm(nextVm);
    await fixture.db`insert into person_vm_audit
      (vm_id,person_id,organization_id,lease_epoch,request_id,action,result)
      values (${vm.vmId},${vm.personId},${vm.organizationId},${vm.leaseEpoch},
        ${proof.receiptId},'stop','succeeded')`;
    // Demand itself encounters the old stop receipt and must continue launch.
    expect(port.launch).toHaveBeenCalledTimes(1);
    const wakes = await Promise.all([
      service.acquire(nextVm, signal()),
      service.acquire(nextVm, signal()),
    ]);
    const newHost = wakes.find((entry) => entry.kind === 'ready');
    expect(newHost).toMatchObject({ host: { leaseEpoch: 2 } });
    expect(port.launch).toHaveBeenCalledTimes(2);
    expect(await store.confirmStopped(proof)).toBe(false);
  }, 20_000);

  it('withdraws only the exact idle intent that a restarted Worker proves never dispatched', async () => {
    const time = Date.parse('2026-12-01T00:00:00Z');
    let now = time;
    const store = createDEntryAccountHostStore(fixture.db, () => new Date(now));
    const vm = await makeVm();
    const { port, jobs } = stubProcess();
    const oldWorker = createAccountHostSupervisor({
      store,
      process: port,
      lifetime: signal(),
    });
    const current = await oldWorker.acquire(vm, signal());
    if (current.kind !== 'ready') throw Error('missing Host');
    now += PERSON_VM_IDLE_MS;
    const stopId = await withPhysicalFreeze(vm.personId, (freezeOwner) =>
      store.beginIdleStop(current.host, {
        freezeOwner,
        continuousSince: new Date(time),
        continuousMs: PERSON_VM_IDLE_MS,
        nextWakeAt: null,
      }),
    );
    expect(stopId).toEqual(expect.any(String));
    const restartedWorker = createAccountHostSupervisor({
      store,
      process: port,
      lifetime: signal(),
    });
    await expect(
      restartedWorker.reconcile(vm, signal()),
    ).resolves.toMatchObject({ kind: 'waiting' });
    const observation = {
      kind: 'idle-undispatched',
      freezeOwner: null,
      host: current.host,
      jobId: 'job-' + current.host.generation,
    } as const;
    jobs.set(current.host.generation, { ...observation, stopId: randomUUID() });
    await expect(
      restartedWorker.reconcile(vm, signal()),
    ).resolves.toMatchObject({ kind: 'waiting' });
    jobs.set(current.host.generation, { ...observation, stopId: stopId! });
    await expect(restartedWorker.reconcile(vm, signal())).resolves.toEqual(
      current,
    );
    await expect(
      store.withWriter(current.host, async () => true),
    ).resolves.toBe(true);
    expect(port.launch).toHaveBeenCalledTimes(1);

    now += PERSON_VM_IDLE_MS;
    const interrupted = await withPhysicalFreeze(vm.personId, (freezeOwner) =>
      store.beginIdleStop(current.host, {
        freezeOwner,
        continuousSince: new Date(time),
        continuousMs: PERSON_VM_IDLE_MS,
        nextWakeAt: null,
      }),
    );
    expect(interrupted).toEqual(expect.any(String));
    jobs.set(current.host.generation, {
      ...observation,
      stopId: interrupted!,
      joined: exited(current.host),
    });
    port.launch.mockImplementationOnce(async (host) => {
      // Automatic replacement must never reopen the dead writer.
      expect(await store.read(vm.personId)).toMatchObject({
        phase: 'starting',
        key: host,
      });
      await expect(
        store.withWriter(current.host, async () => true),
      ).rejects.toThrow('D_ENTRY_ACCOUNT_HOST_FENCE');
      return ready(host);
    });
    const afterDeath = await restartedWorker.reconcile(vm, signal());
    expect(afterDeath.kind).toBe('ready');
    expect(port.launch).toHaveBeenCalledTimes(2);
  }, 20_000);

  it.each([
    { staged: false, denied: false },
    { staged: true, denied: false },
    { staged: true, denied: true },
  ])(
    'reclaims an orphaned idle freeze after lock join (wake prepared: $staged, denied: $denied)',
    async ({ staged, denied }) => {
      const baseline = Date.parse('2026-12-01T00:00:00Z');
      let now = baseline;
      const store = createDEntryAccountHostStore(
        fixture.db,
        () => new Date(now),
      );
      const { port, jobs } = stubProcess();
      const vm = await makeVm();
      const prior = createAccountHostSupervisor({
        store,
        process: port,
        lifetime: signal(),
      });
      const current = await prior.acquire(vm, signal());
      if (current.kind !== 'ready') throw Error('missing Host');
      const freezeOwner = randomUUID();
      const physical = await fixture.db.reserve();
      let stopId: string | null = null;
      now += PERSON_VM_IDLE_MS;
      const replacement = createAccountHostSupervisor({
        store,
        process: port,
        lifetime: signal(),
      });
      try {
        await physical`select pg_advisory_lock(hashtextextended(${'person-vm:' + vm.personId},0))`;
        await physical`update person_virtual_machines set lease_owner=${freezeOwner},
        lease_expires_at=clock_timestamp()+interval '1 minute' where person_id=${vm.personId}`;
        stopId = await store.beginIdleStop(current.host, {
          freezeOwner,
          continuousSince: new Date(baseline),
          nextWakeAt: null,
          continuousMs: PERSON_VM_IDLE_MS,
        });
        expect(stopId).toEqual(expect.any(String));
        // The authorization marker can precede the canonical physical audit.
        // Simulate losing the Worker in that gap.
        await store.markIdleStopDispatch(current.host, stopId!, freezeOwner);
        if (staged)
          await physical`insert into person_vm_audit
          (vm_id,person_id,organization_id,request_id,action,result,lease_epoch)
          values (${vm.vmId},${vm.personId},${vm.organizationId},${stopId},'scheduled-wake.prepare','succeeded',${vm.leaseEpoch})`;
        if (denied) {
          for (const [action, result] of [
            ['stop', 'started'],
            ['stop.idle-dispatch', 'started'],
            ['stop.idle-dispatch', 'denied'],
            ['stop', 'failed'],
          ] as const)
            await physical`insert into person_vm_audit
          (vm_id,person_id,organization_id,request_id,action,result,lease_epoch)
          values (${vm.vmId},${vm.personId},${vm.organizationId},${stopId},${action},${result},${vm.leaseEpoch})`;
        }
        jobs.set(current.host.generation, {
          kind: 'idle-undispatched',
          host: current.host,
          stopId: stopId!,
          jobId: 'job-' + current.host.generation,
          freezeOwner,
          orphanedFreeze: true,
        });
        await expect(replacement.reconcile(vm, signal())).rejects.toThrow(
          'D_ENTRY_ACCOUNT_HOST_FENCE',
        );
        await expect(
          store.withWriter(current.host, async () => true),
        ).rejects.toThrow('D_ENTRY_ACCOUNT_HOST_FENCE');
        // The connection joins without its Worker publishing the physical owner release.
      } finally {
        await physical`select pg_advisory_unlock(hashtextextended(${'person-vm:' + vm.personId},0))`;
        physical.release();
      }
      await expect(replacement.reconcile(vm, signal())).resolves.toEqual(
        current,
      );
      expect(await store.read(vm.personId)).toMatchObject({
        phase: 'running',
        lastActivityAt: new Date(baseline),
      });
      expect(
        await fixture.db`select lease_owner from person_virtual_machines
      where person_id=${vm.personId}`,
      ).toEqual([{ lease_owner: null }]);
      await expect(
        store.markIdleStopDispatch(current.host, stopId!, freezeOwner),
      ).rejects.toThrow('D_ENTRY_ACCOUNT_HOST_FENCE');
      expect(port.launch).toHaveBeenCalledTimes(1);
    },
    20_000,
  );

  it('supervises a real rc.2 DSH process through SIGKILL and starts only one replacement', async () => {
    const cli = createRequire(import.meta.url).resolve(
      '@deepseek-ai/dsh/lib/bin.js',
    );
    const vm = await makeVm();
    const store = createDEntryAccountHostStore(fixture.db);
    const owner = new AbortController();
    const live = new Map<
      string,
      {
        process: ReturnType<typeof spawn>;
        job: PersonVmManagedJob;
        reaped(): boolean;
      }
    >();
    let peak = 0;
    let launches = 0;
    const errors: unknown[] = [];
    const port: DEntryAccountHostProcessPort = {
      async launch(host) {
        const directory = await mkdtemp(
          join(fixture.storageRoot, 'a3-native-'),
        );
        const listener = createServer();
        try {
          listener.listen(0, '127.0.0.1');
          await once(listener, 'listening');
          const { port } = listener.address() as AddressInfo;
          await new Promise<void>((resolve, reject) =>
            listener.close((error) => (error ? reject(error) : resolve())),
          );
          const child = spawn(
            process.execPath,
            [
              cli,
              'web',
              '--no-open',
              '--host',
              '127.0.0.1',
              '--port',
              String(port),
              '--public-url',
              'http://localhost:' + port,
              '--trusted-host',
              'localhost:' + port,
            ],
            {
              cwd: directory,
              env: {
                PATH: process.env.PATH,
                HOME: directory,
                DSH_HOME: join(directory, 'dsh'),
                DO_NOT_TRACK: '1',
                NPM_CONFIG_OFFLINE: 'true',
              },
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          );
          let output = '';
          let reaped = false;
          let failedToSpawn = false;
          child.once('error', () => {
            failedToSpawn = true;
          });
          child.stdout.on('data', (data: Buffer) => {
            output = (output + data.toString()).slice(-8192);
          });
          child.stderr.resume();
          const completion = new Promise<{
            exitCode: number;
            timedOut: boolean;
          }>((resolve) => {
            child.once('close', (code) => {
              reaped = true;
              resolve({ exitCode: code ?? 128, timedOut: false });
            });
          });
          const job: PersonVmManagedJob = {
            binding: host,
            jobId: 'job-' + host.generation,
            async wait(checking) {
              checking.throwIfAborted();
              return completion;
            },
            async cancelAndWait(checking) {
              checking.throwIfAborted();
              if (!reaped) child.kill('SIGKILL');
              return completion;
            },
          };
          live.set(host.generation, {
            process: child,
            job,
            reaped: () => reaped,
          });
          launches++;
          peak = Math.max(
            peak,
            [...live.values()].filter((row) => !row.reaped()).length,
          );
          await vi.waitFor(
            () => {
              expect(failedToSpawn || reaped).toBe(false);
              // Observe use of the real bound listener without emitting its private token.
              expect(
                output.includes(
                  'dsh web: http://localhost:' + port + '/?token=',
                ),
              ).toBe(true);
            },
            { timeout: 15_000, interval: 50 },
          );
          return ready(host);
        } finally {
          if (listener.listening) listener.close();
        }
      },
      async observe({ key: host }, checking) {
        const row = live.get(host.generation);
        if (!row) return { kind: 'waiting' };
        if (!row.reaped()) return ready(host);
        return {
          kind: 'stopped',
          proof: await joinAccountHostJob(host, row.job, checking),
        };
      },
      async recover() {
        return null;
      },
      async withIdleFence(_host, _signal, inspect) {
        return inspect(null);
      },
    };
    const firstWorker = createAccountHostSupervisor({
      store,
      process: port,
      lifetime: signal(),
    });
    const restartedWorker = createAccountHostSupervisor({
      store,
      process: port,
      lifetime: owner.signal,
    });
    let watch: Promise<void> | undefined;
    try {
      const first = await firstWorker.acquire(vm, signal());
      if (first.kind !== 'ready') throw Error('missing rc.2 Host');
      watch = restartedWorker.supervise({
        currentVm: async () => vm,
        intervalMs: 50,
        onError: (error) => errors.push(error),
      });
      const victim = live.get(first.host.generation)!;
      expect(victim.process.kill('SIGKILL')).toBe(true);
      await vi.waitFor(
        async () => {
          const current = await store.read(vm.personId);
          expect(current?.phase).toBe('running');
          expect(current?.key.generation).not.toBe(first.host.generation);
        },
        { timeout: 20_000, interval: 100 },
      );
      expect(victim.process.signalCode).toBe('SIGKILL');
      expect(victim.reaped()).toBe(true);
      expect(launches).toBe(2);
      expect(peak).toBe(1);
      expect(errors).toEqual([]);
      await expect(
        store.withWriter(first.host, async () => true),
      ).rejects.toThrow('D_ENTRY_ACCOUNT_HOST_FENCE');
    } finally {
      owner.abort();
      await watch;
      for (const row of live.values()) await row.job.cancelAndWait(signal());
    }
  }, 45_000);

  it.each([
    'retained-freeze',
    'released-freeze',
    'unknown-audit',
    'unknown-audit-after-release',
    'different-freeze',
    'audit-during-observation',
  ] as const)(
    'observes the exact production orphaned idle stop: %s',
    async (scenario) => {
      const baseline = Date.parse('2026-12-01T00:00:00Z');
      let now = baseline;
      const store = createDEntryAccountHostStore(
        fixture.db,
        () => new Date(now),
      );
      const vm = await makeVm();
      const {
        record: { key },
      } = await store.reserve(vm);
      const jobId = 'original-' + randomUUID();
      await store.registerJob(key, jobId);
      await store.publishReady(key);
      now += PERSON_VM_IDLE_MS;

      const freezeOwner = randomUUID();
      const otherOwner = randomUUID();
      const released =
        scenario === 'released-freeze' ||
        scenario === 'unknown-audit-after-release';
      const physical = await fixture.db.reserve();
      const lease = 'person-vm:' + vm.personId;
      const errors: unknown[] = [];
      const readOwner = () =>
        fixture.db`select lease_owner from person_virtual_machines where person_id=${vm.personId}`;
      let stopId: string | null = null;
      const writeUnknown = (
        id: string,
      ) => fixture.db`insert into person_vm_audit
      (vm_id,person_id,organization_id,request_id,action,result,lease_epoch)
      values (${vm.vmId},${vm.personId},${vm.organizationId},${id},'stop.idle-dispatch','started',${vm.leaseEpoch})`;
      const observed = vi.fn<
        Parameters<
          typeof createStageAAccountRuntime
        >[0]['native']['inspectAccountGuestJob']
      >(async (scope, id, mount) => {
        expect(id).toBe(jobId);
        expect(mount).toBe('/isolated-account-disk');
        expect(scope.binding).toEqual(key);
        await scope.assertCurrent();
        if (scenario === 'audit-during-observation')
          await writeUnknown(stopId!);
        return {
          job: {
            state: 'running',
            pid: 588,
            runtimeBootId: vm.instanceId,
            exitCode: null,
            timedOut: false,
          },
          joined: null,
        };
      });
      const launch = vi.fn(async () => {
        throw Error('unexpected native launch');
      });
      const assembly = createStageAAccountRuntime({
        accountStore: store,
        lifetime: signal(),
        vmStore: new PostgresPersonVmStore(() =>
          database.createDedicatedDatabase(fixture.db),
        ),
        disk: {
          inspect: async () => ({
            state: 'ready',
            disk: { vmId: vm.vmId, tier: 'warm' },
          }),
          inspectMount: async () => ({
            state: 'attached',
            mount: '/isolated-account-disk',
            image: { device: '1', inode: '2' },
          }),
        },
        resolveLaunchProfile: vi.fn(() => {
          throw Error('unexpected profile');
        }),
        memoryGuestPlan: launch,
        native: {
          attestAccountGuest: launch,
          launchPreparedAccountGuest: launch,
          inspectAccountGuestJob: observed,
        },
        control: {
          command: launch,
          get: async () => null, // Restarted Worker has no authenticated old carrier.
          retireAfterPhysicalStop: launch,
        },
      });
      try {
        try {
          await physical`select pg_advisory_lock(hashtextextended(${lease},0))`;
          await physical`update person_virtual_machines set lease_owner=${freezeOwner},
          lease_expires_at=clock_timestamp()+interval '1 minute' where person_id=${vm.personId}`;
          stopId = await store.beginIdleStop(key, {
            freezeOwner,
            continuousSince: new Date(baseline),
            continuousMs: PERSON_VM_IDLE_MS,
            nextWakeAt: null,
          });
          if (!stopId) throw Error('missing stop intent');
          await store.markIdleStopDispatch(key, stopId, freezeOwner);
          // The acknowledged physical lock precedes the actual dispatch audit.
          await expect(
            assembly.supervisor.reconcile(vm, signal()),
          ).resolves.toMatchObject({ kind: 'waiting' });
          expect(observed).not.toHaveBeenCalled();
          if (released)
            await physical`update person_virtual_machines set lease_owner=null,lease_expires_at=null where person_id=${vm.personId}`;
          if (scenario === 'different-freeze')
            await physical`update person_virtual_machines set lease_owner=${otherOwner} where person_id=${vm.personId}`;
          if (
            scenario === 'unknown-audit' ||
            scenario === 'unknown-audit-after-release'
          )
            await writeUnknown(stopId);
        } finally {
          await physical`select pg_advisory_unlock(hashtextextended(${lease},0))`;
          physical.release();
        }

        if (scenario === 'retained-freeze' || scenario === 'released-freeze') {
          void assembly.watchAccount(vm.personId, (error) =>
            errors.push(error),
          );
          await vi.waitFor(
            async () => {
              expect(await store.read(vm.personId)).toMatchObject({
                key,
                jobId,
                phase: 'running',
                stopId: null,
                stopFreezeOwner: null,
              });
            },
            { timeout: 2500 },
          );
          expect(await readOwner()).toEqual([{ lease_owner: null }]);
          expect(observed).toHaveBeenCalled();
          await expect(
            assembly.supervisor.reconcile(vm, signal()),
          ).resolves.toEqual({ kind: 'waiting', host: key });
          expect(errors).toEqual([]);
        } else {
          const pending = assembly.supervisor.reconcile(vm, signal());
          if (scenario !== 'audit-during-observation') {
            await expect(pending).resolves.toMatchObject({ kind: 'waiting' });
            expect(observed).not.toHaveBeenCalled();
          } else {
            await expect(pending).rejects.toThrow('D_ENTRY_ACCOUNT_HOST_FENCE');
            expect(observed).toHaveBeenCalledTimes(1);
          }
          expect(await store.read(vm.personId)).toMatchObject({
            key,
            jobId,
            phase: 'stopping',
            stopId,
            stopFreezeOwner: freezeOwner,
          });
          const owner = released
            ? null
            : scenario === 'different-freeze'
              ? otherOwner
              : freezeOwner;
          expect(await readOwner()).toEqual([{ lease_owner: owner }]);
        }
        expect(launch).not.toHaveBeenCalled();
      } finally {
        await assembly.close();
      }
    },
    25_000,
  );

  async function assertJoinedReplacement(
    exitPath:
      'native exit' | 'retained provider retired' | 'exit before attach',
  ) {
    const vm = await makeVm();
    const store = createDEntryAccountHostStore(fixture.db);
    const runtimeDigest = 'b'.repeat(64);
    const readonly = {
      runtimeDigest,
      bwrapSha256: 'a'.repeat(64),
      cliSha256: undefined,
    };
    const current = new Set<string>();
    let authenticated = false;
    let outdatedProvider = false;
    let exitsBeforeAttach = false;
    const restoreEgress = vi.fn(async () => {});
    const retireAfterJobJoin = vi.fn(async () => {});
    const home = '/var/lib/allrice/host-private/dsh';
    const resolveLaunchProfile = vi.fn(() => ({
      imageRef: 'fixture@sha256:' + runtimeDigest,
      imageDigest: 'sha256:' + runtimeDigest,
      platform: 'linux/arm64' as const,
      memoryMiB: 2048,
      readOnlyVolumes: [],
    }));
    const attest = vi.fn<
      Parameters<
        typeof createStageAAccountRuntime
      >[0]['native']['attestAccountGuest']
    >(async () => readonly);
    const launch: Parameters<
      typeof createStageAAccountRuntime
    >[0]['native']['launchPreparedAccountGuest'] = async (
      scope,
      _plan,
      _command,
      _profile,
      mount,
      receipt,
    ) => {
      expect(mount).toBe('/isolated-mount');
      await scope.assertCurrent();
      const jobId = 'managed-' + randomUUID();
      const exit = { exitCode: 137, timedOut: false };
      await receipt(scope.signal, async () => {
        // PG-B05: VM and Host locks must NOT be held across remote launch RPC.
        const locked = await fixture.db.begin(async (tx) => {
          await tx`set local lock_timeout = '500ms'`;
          const [row] = await tx<{ vm_id: string }[]>`
            select vm_id from person_virtual_machines where vm_id=${vm.vmId} for update nowait`;
          return row?.vm_id;
        });
        expect(locked).toBe(vm.vmId);
        current.add(jobId);
        return jobId;
      });
      expect(await store.read(vm.personId)).toMatchObject({
        phase: 'starting',
        jobId,
      });
      await scope.assertCurrent();
      return {
        binding: scope.binding,
        jobId,
        wait: async () => exit,
        cancelAndWait: async () => exit,
      };
    };
    const assembly = createStageAAccountRuntime({
      accountStore: store,
      lifetime: signal(),
      vmStore: new PostgresPersonVmStore(() =>
        database.createDedicatedDatabase(fixture.db),
      ),
      disk: {
        inspect: async () => ({
          state: 'ready',
          disk: { vmId: vm.vmId, tier: 'warm' },
        }),
        inspectMount: async () => ({
          state: 'attached',
          mount: '/isolated-mount',
          image: { device: '1', inode: '2' },
        }),
      },
      resolveLaunchProfile,
      restoreEgress,
      memoryGuestPlan: async () => ({
        files: [],
        initialize: { executable: 'node', args: [] },
        launcher: '/launcher',
        env: {},
      }),
      native: {
        attestAccountGuest: attest,
        launchPreparedAccountGuest: launch,
        async attachAccountGuestJob(scope, jobId, mount) {
          expect(mount).toBe('/isolated-mount');
          await scope.assertCurrent();
          expect(current.has(jobId)).toBe(true);
          if (exitsBeforeAttach) {
            current.delete(jobId);
            authenticated = true;
            throw new PersonVmError('RUNTIME_NOT_READY');
          }
          const exit = { exitCode: 137, timedOut: false };
          return {
            binding: scope.binding,
            jobId,
            wait: async () => exit,
            cancelAndWait: async () => exit,
          };
        },
        async inspectAccountGuestJob(_scope, id) {
          return current.has(id)
            ? {
                job: {
                  state: 'running',
                  pid: 123,
                  runtimeBootId: vm.instanceId,
                  exitCode: null,
                  timedOut: false,
                },
                joined: null,
              }
            : {
                job: {
                  state: 'exited',
                  pid: 123,
                  runtimeBootId: vm.instanceId,
                  exitCode: 137,
                  timedOut: false,
                },
                joined: { exitCode: 137, timedOut: false },
              };
        },
      },
      control: {
        command: async () => ({
          executable: 'node',
          args: [
            '/opt/allrice/dsh/' +
              runtimeDigest +
              '/node_modules/@deepseek-ai/dsh/lib/bin.js',
          ],
          workdir: home,
          env: { DSH_HOME: home },
        }),
        get: async (host, jobId) =>
          authenticated
            ? {
                host,
                jobId,
                employeeWorkspace: async () => null,
                assertScheduledReady: async () => {},
                sessions: {
                  ensurePreset: async () => {
                    throw Error('unexpected session create');
                  },
                  create: async () => {
                    throw Error('unexpected session create');
                  },
                  inspect: async () => {
                    throw Error('unexpected session read');
                  },
                  selectBlankPreset: async () => {
                    throw Error('unexpected preset change');
                  },
                },
                editor: async () => ({
                  authenticated: true,
                  editorReady: true,
                  canSend: true,
                }),
                activity: async () => ({
                  binding: vm,
                  state: 'known',
                  observedAt: new Date().toISOString(),
                  activeTurns: 0,
                  activeJobs: 0,
                  activeSubtasks: 0,
                  pendingApprovals: 0,
                }),
              }
            : null,
        retireAfterPhysicalStop: async () => {},
        retireAfterJobJoin,
        async recoverRetained(host, jobId, _signal, read) {
          if (authenticated) return;
          expect(restoreEgress).toHaveBeenLastCalledWith(
            host,
            expect.any(AbortSignal),
          );
          expect(await store.read(host.personId)).toMatchObject({
            phase:
              outdatedProvider || exitsBeforeAttach ? 'running' : 'starting',
            jobId,
          });
          expect((await read(_signal)).job.jobId).toBe(jobId);
          authenticated = true;
          if (outdatedProvider) {
            current.delete(jobId);
            return { kind: 'job-joined', host, jobId, receiptId: jobId };
          }
        },
      },
    });
    const active = signal();
    const employeeInstanceId = randomUUID();
    await assembly.runtime.start(
      vm,
      active,
      {
        binding: vm,
        signal: active,
        async assertCurrent() {},
        async launch(command) {
          expect(attest.mock.lastCall?.[2]).toEqual({
            attachedMount: '/isolated-mount',
            stage: 'before-layout',
          });
          return spawnMicrosandboxManagedProbe(
            {
              scope: {
                binding: vm,
                signal: active,
                async assertCurrent() {},
              },
              name: 'fixture-account',
              cleanupTimeoutMs: 1_000,
              command: async (args) => {
                if (args[0] === 'exec') {
                  expect(args[args.indexOf('--workdir') + 1]).toBe('/work');
                  return 'fixture-provision';
                }
                expect(args).toEqual([
                  'wait',
                  'fixture-account',
                  '--job',
                  'fixture-provision',
                  '--format',
                  'json',
                ]);
                return JSON.stringify({
                  code: 0,
                  success: true,
                  timed_out: false,
                });
              },
            },
            command,
          );
        },
      },
      {
        purpose: 'scheduled-wake',
        scheduledEmployeeIds: [employeeInstanceId],
        receipt: {
          binding: vm,
          rosterDigest: 'fixture-roster',
          endpoints: [
            {
              employeeInstanceId,
              employeeRevision: 1,
              employeeVersionId: randomUUID(),
              workspaceId: randomUUID(),
              hostPort: 9000,
              guestPort: 3000,
            },
          ],
        },
      },
    );
    restoreEgress.mockRejectedValueOnce(Error('temporary gateway conflict'));
    await expect(assembly.supervisor.acquire(vm, signal())).rejects.toThrow(
      'temporary gateway conflict',
    );
    expect(await store.read(vm.personId)).toMatchObject({
      phase: 'stopped',
      jobId: null,
    });
    expect(current.size).toBe(0);
    expect(await assembly.supervisor.acquire(vm, signal())).toMatchObject({
      kind: 'waiting',
    });
    const predecessor = (await store.read(vm.personId))!;
    expect(predecessor).toMatchObject({
      phase: 'starting',
      jobId: expect.any(String),
    });
    await expect(
      fixture.db.begin((tx) =>
        assertDEntryAccountHostWriter(tx, predecessor.key),
      ),
    ).rejects.toThrow('D_ENTRY_ACCOUNT_HOST_FENCE');
    await expect(
      assembly.supervisor.reconcile(vm, signal()),
    ).resolves.toMatchObject({ kind: 'ready' });
    await expect(
      fixture.db.begin((tx) =>
        assertDEntryAccountHostWriter(tx, predecessor.key),
      ),
    ).resolves.toBeUndefined();
    expect(await store.read(vm.personId)).toMatchObject({
      key: predecessor.key,
      jobId: predecessor.jobId,
      phase: 'running',
    });
    if (exitPath === 'retained provider retired') {
      authenticated = false;
      outdatedProvider = true;
    } else if (exitPath === 'exit before attach') {
      authenticated = false;
      exitsBeforeAttach = true;
    } else {
      current.delete(predecessor.jobId!);
    }
    const next = await assembly.supervisor.reconcile(vm, signal());
    expect(next).toMatchObject({ kind: 'ready' });
    expect(retireAfterJobJoin).toHaveBeenCalledWith(
      predecessor.key,
      predecessor.jobId,
      expect.any(AbortSignal),
    );
    expect((await store.read(vm.personId))?.key.generation).not.toBe(
      predecessor.key.generation,
    );
    expect(current.size).toBe(1);
    expect(attest.mock.calls.map(([, , options]) => options)).toEqual([
      { attachedMount: '/isolated-mount', stage: 'before-layout' },
      { attachedMount: '/isolated-mount', stage: 'host-start' },
      { attachedMount: '/isolated-mount', stage: 'host-start' },
      { attachedMount: '/isolated-mount', stage: 'host-start' },
      ...(outdatedProvider || exitsBeforeAttach
        ? [{ attachedMount: '/isolated-mount', stage: 'host-start' }]
        : []),
    ]);
    expect(resolveLaunchProfile).toHaveBeenCalledWith(vm.organizationId);
    await expect(
      fixture.db.begin((tx) =>
        assertDEntryAccountHostWriter(tx, predecessor.key),
      ),
    ).rejects.toThrow('D_ENTRY_ACCOUNT_HOST_FENCE');
  }

  it.each([
    'native exit',
    'retained provider retired',
    'exit before attach',
  ] as const)(
    'durably owns the physical job before auth, then replaces a predecessor joined through %s',
    assertJoinedReplacement,
  );

  it('serializes exact gateway recovery without persisting a physical lease on failure', async () => {
    const vm = await makeVm();
    const store = new PostgresPersonVmStore(() =>
      database.createDedicatedDatabase(fixture.db),
    );
    const failed = new Error('verification interrupted');
    await expect(
      store.withRunningGatewayFence(vm, signal(), async (row, scope) => {
        expect(row.leaseOwner).toBeNull();
        await scope.assertCurrent();
        await expect(
          store.withRunningGatewayFence(vm, signal(), async () => true),
        ).rejects.toHaveProperty('code', 'LEASE_CONFLICT');
        throw failed;
      }),
    ).rejects.toBe(failed);
    await expect(store.read(vm.personId)).resolves.toMatchObject({
      leaseOwner: null,
      leaseEpoch: vm.leaseEpoch,
    });
    await expect(
      store.withRunningGatewayFence(vm, signal(), async (_, scope) =>
        scope.assertCurrent(),
      ),
    ).resolves.toBeUndefined();
  });

  it('uses the real database wall clock at the final second of idle time', async () => {
    const vm = await makeVm();
    const store = createDEntryAccountHostStore(fixture.db);
    const { port } = stubProcess();
    const service = createAccountHostSupervisor({
      store,
      process: port,
      lifetime: signal(),
    });
    const start = await service.acquire(vm, signal());
    if (start.kind !== 'ready') throw Error('missing Host');
    // Seed earlier continuous coverage in the fixture and let one real second
    // cross the production threshold. The database clock is not injected.
    const [baseline] = await fixture.db<{ last_activity_at: Date }[]>`
      update allrice_d_entry_account_hosts
      set last_activity_at=clock_timestamp()-interval '19 minutes 59 seconds'
      where generation=${start.host.generation} returning last_activity_at`;
    expect(baseline).toBeDefined();
    await withPhysicalFreeze(vm.personId, async (freezeOwner) => {
      const evidence = () => ({
        freezeOwner,
        continuousSince: baseline!.last_activity_at,
        continuousMs: Date.now() - baseline!.last_activity_at.getTime(),
        nextWakeAt: null,
      });
      await expect(
        store.beginIdleStop(start.host, evidence()),
      ).resolves.toBeNull();
      await delay(1150);
      await expect(
        store.beginIdleStop(start.host, {
          ...evidence(),
          freezeOwner: randomUUID(),
        }),
      ).rejects.toThrow('D_ENTRY_ACCOUNT_HOST_FENCE');
      await expect(
        store.beginIdleStop(start.host, evidence()),
      ).resolves.toEqual(expect.any(String));
    });
  }, 10_000);
  it('keeps cutover frozen on an invalid proof and excludes legacy and account writers in opposite generations', async () => {
    const db = fixture.db;
    const gate = createDEntryCutoverGateStore(db);
    const check = (lane: 'account' | 'legacy') =>
      db.begin(async (tx) => {
        await assertDEntryCutoverAdmission(tx, lane);
      });
    const plan = {
      cutoverId: randomUUID(),
      generation: '41',
      fence: randomUUID(),
      plan: 'a'.repeat(64),
    };
    const receipt = 'b'.repeat(64);
    await expect(check('legacy')).resolves.toBeUndefined();
    await expect(check('account')).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    const laneHost = { close: vi.fn(async () => {}) };
    const selectLane = vi.fn(async () => laneHost);
    await expect(
      startCurrentDEntryPersonVmHost(signal(), selectLane),
    ).resolves.toBe(laneHost);
    expect(selectLane).toHaveBeenCalledExactlyOnceWith('legacy');
    const constructorEntered = barrier();
    const finishConstruction = barrier();
    const host = { close: vi.fn(async () => {}) };
    const construct = vi.fn(async () => {
      constructorEntered.done();
      await finishConstruction.pending;
      return host;
    });
    const starting = startDEntryPersonVmHost('legacy', signal(), construct);
    const revokedStart = expect(starting).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    await constructorEntered.pending;
    const entered = barrier(),
      release = barrier();
    const legacy = runDEntryCutoverWrite('legacy', signal(), async () => {
      entered.done();
      await release.pending;
    });
    await entered.pending;
    const freeze = gate.freeze(plan);
    try {
      try {
        await expect(
          Promise.race([freeze, delay(100, 'waiting')]),
        ).resolves.toBe('waiting');
      } finally {
        release.done();
        await legacy;
      }
      await expect(freeze).resolves.toMatchObject({ state: 'frozen' });
    } finally {
      finishConstruction.done();
      await revokedStart;
    }
    expect(host.close).toHaveBeenCalledOnce();
    await expect(
      startCurrentDEntryPersonVmHost(signal(), selectLane),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    expect(selectLane).toHaveBeenCalledTimes(1);
    await expect(
      startDEntryPersonVmHost('legacy', signal(), construct),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    expect(construct).toHaveBeenCalledOnce();
    await expect(check('legacy')).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    const legacyWrite = vi.fn(async () => {});
    await expect(
      runDEntryCutoverWrite('legacy', signal(), legacyWrite),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    expect(legacyWrite).not.toHaveBeenCalled();
    await expect(check('account')).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    await expect(
      gate.openOnce(plan, receipt, async () => 'c'.repeat(64)),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    await expect(check('account')).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    await expect(
      gate.openOnce(plan, receipt, async () => receipt),
    ).resolves.toMatchObject({ state: 'new-open' });
    await expect(check('account')).resolves.toBeUndefined();
    const fresh = { close: vi.fn(async () => {}) };
    await expect(
      startCurrentDEntryPersonVmHost(signal(), selectLane),
    ).resolves.toBe(laneHost);
    expect(selectLane.mock.calls).toEqual([['legacy'], ['account']]);
    await expect(
      startDEntryPersonVmHost('account', signal(), async () => fresh),
    ).resolves.toBe(fresh);
    expect(fresh.close).not.toHaveBeenCalled();
    await expect(check('legacy')).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    await expect(gate.freeze(plan)).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    const verifyAgain = vi.fn(async () => receipt);
    await expect(
      gate.openOnce(plan, receipt, verifyAgain),
    ).resolves.toMatchObject({ activation: receipt });
    expect(verifyAgain).not.toHaveBeenCalled();
  });

  it(
    'decouples dispatchManagedJob from PG VM/Host locks across delayed launch RPC and cleans up orphan jobs on generation change (PG-B05)',
    { timeout: 30_000 },
    async () => {
      const f = await createRunAuthorityFixture(fixture.db, {
        configure: false,
      });
      const vm = {
        organizationId: f.org,
        personId: f.user,
        vmId: randomUUID(),
        instanceId: randomUUID(),
        leaseEpoch: 1,
      };
      await fixture.db`insert into person_virtual_machines
        (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
        values (${vm.personId},${vm.vmId},${vm.organizationId},'running','warm',true,${vm.instanceId},1,'{}')`;
      const store = createDEntryAccountHostStore(fixture.db);
      const gen1 = await store.reserve(vm);
      expect(gen1.kind).toBe('launch');
      if (gen1.kind !== 'launch') throw Error('expected launch');

      // 1) Delayed 1000ms dispatch must NOT block concurrent host reads or writes (no 55P03)
      const entered = barrier();
      const job1 = 'managed-' + randomUUID();
      const dispatching = store.dispatchManagedJob(
        gen1.record.key,
        signal(),
        async () => {
          entered.done();
          await delay(1000);
          return job1;
        },
        async (tx) => {
          await tx`select vm_id from person_virtual_machines where vm_id=${vm.vmId} for share`;
        },
      );
      await entered.pending;
      const readDuringDispatch = await store.read(vm.personId);
      expect(readDuringDispatch).toMatchObject({
        phase: 'starting',
        jobId: null,
      });
      await fixture.db.begin(async (tx) => {
        await tx`set local lock_timeout = '500ms'`;
        const [vmRow] = await tx<{ vm_id: string }[]>`
          select vm_id from person_virtual_machines where vm_id=${vm.vmId} for update`;
        const [hostRow] = await tx<{ generation: string }[]>`
          select generation from allrice_d_entry_account_hosts where person_id=${vm.personId} for update`;
        expect(vmRow?.vm_id).toBe(vm.vmId);
        expect(hostRow?.generation).toBe(gen1.record.key.generation);
      });
      await dispatching;
      expect(await store.read(vm.personId)).toMatchObject({
        phase: 'starting',
        jobId: job1,
      });

      // 2) Generation superseded during 1000ms dispatch must NOT overwrite new generation job_id and must invoke onOrphanJob
      await store.confirmStopped({
        kind: 'job-joined',
        host: gen1.record.key,
        jobId: job1,
        receiptId: randomUUID(),
      });
      const gen2 = await store.reserve(vm);
      if (gen2.kind !== 'launch') throw Error('expected gen2 launch');
      const orphanEntered = barrier();
      const orphanJobId = 'orphan-' + randomUUID();
      const onOrphanJob = vi.fn(async () => {});
      const supersededDispatch = store.dispatchManagedJob(
        gen2.record.key,
        signal(),
        async () => {
          orphanEntered.done();
          await delay(1000);
          return orphanJobId;
        },
        async () => {},
        onOrphanJob,
      );
      await orphanEntered.pending;
      // Supersede gen2 while dispatch is in flight outside PG.
      await store.confirmStopped({
        kind: 'launch-fenced',
        host: gen2.record.key,
        receiptId: randomUUID(),
      });
      const gen3 = await store.reserve(vm);
      if (gen3.kind !== 'launch') throw Error('expected gen3 launch');
      const gen3JobId = 'gen3-' + randomUUID();
      await store.registerJob(gen3.record.key, gen3JobId);

      await expect(supersededDispatch).rejects.toBeInstanceOf(
        DEntryAccountHostFenceError,
      );
      expect(onOrphanJob).toHaveBeenCalledExactlyOnceWith(
        orphanJobId,
        expect.any(DEntryAccountHostFenceError),
      );
      expect(await store.read(vm.personId)).toMatchObject({
        phase: 'starting',
        jobId: gen3JobId,
        key: { generation: gen3.record.key.generation },
      });

      // 3) Phase-3 assertAuthority re-check rejects if authority revoked during 1s dispatch and triggers onOrphanJob (P1-1)
      await store.confirmStopped({
        kind: 'job-joined',
        host: gen3.record.key,
        jobId: gen3JobId,
        receiptId: randomUUID(),
      });
      const gen4 = await store.reserve(vm);
      if (gen4.kind !== 'launch') throw Error('expected gen4 launch');
      let authorityChecks = 0;
      const authOrphanJobId = 'orphan-auth-' + randomUUID();
      const onAuthOrphan = vi.fn(async () => {});
      await expect(
        store.dispatchManagedJob(
          gen4.record.key,
          signal(),
          async () => {
            await delay(100);
            return authOrphanJobId;
          },
          async () => {
            authorityChecks += 1;
            if (authorityChecks === 2)
              throw new PersonVmError('AUTHORIZATION_DENIED');
          },
          onAuthOrphan,
        ),
      ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
      expect(authorityChecks).toBe(2);
      expect(onAuthOrphan).toHaveBeenCalledExactlyOnceWith(
        authOrphanJobId,
        expect.objectContaining({ code: 'AUTHORIZATION_DENIED' }),
      );
      expect(await store.read(vm.personId)).toMatchObject({
        phase: 'starting',
        jobId: null,
        key: { generation: gen4.record.key.generation },
      });

      // 4) confirmStopped('job-joined') succeeds both when job_id is null (rolled back) and when job_id matches (lost COMMIT) (P1-2)
      expect(
        await store.confirmStopped({
          kind: 'job-joined',
          host: gen4.record.key,
          jobId: authOrphanJobId,
          receiptId: gen4.record.key.generation,
        }),
      ).toBe(true);
      const gen5 = await store.reserve(vm);
      if (gen5.kind !== 'launch') throw Error('expected gen5 launch');
      const gen5JobId = 'lost-commit-' + randomUUID();
      await store.registerJob(gen5.record.key, gen5JobId);
      expect(
        await store.confirmStopped({
          kind: 'job-joined',
          host: gen5.record.key,
          jobId: gen5JobId,
          receiptId: gen5.record.key.generation,
        }),
      ).toBe(true);
    },
  );

  it(
    'settles ownsEmptyPhysical first-employee host on lost Phase-3 COMMIT and self-heals via watchAccount after transient stop error (PG-B05 P1-1)',
    { timeout: 30_000 },
    async () => {
      async function runFirstEmployeeLostCommit(transientStopFailure: boolean) {
        const vm = await makeVm();
        const baseStore = createDEntryAccountHostStore(fixture.db);
        const runtimeDigest = 'b'.repeat(64);
        const readonly = {
          runtimeDigest,
          bwrapSha256: 'a'.repeat(64),
          cliSha256: undefined,
        };
        const home = '/var/lib/allrice/host-private/dsh';
        let persistedOrphanJobId: string | null = null;
        const lostCommitStore: typeof baseStore = {
          ...baseStore,
          async dispatchManagedJob(
            host,
            active,
            dispatch,
            assertAuthority,
            onOrphanJob,
          ) {
            // Let Phase 1, Phase 2 (dispatch), and Phase 3 (UPDATE job_id)
            // genuinely commit in PG, then simulate a lost Phase-3 COMMIT ACK.
            const committedJobId = await baseStore.dispatchManagedJob(
              host,
              active,
              dispatch,
              assertAuthority,
              onOrphanJob,
            );
            persistedOrphanJobId = committedJobId;
            const lostAck = new Error('simulated_lost_phase3_commit_ack');
            await onOrphanJob?.(committedJobId, lostAck);
            throw lostAck;
          },
        };
        let stopCalls = 0;
        const stopUnlaunchedFirstHost = vi.fn(async () => {
          stopCalls += 1;
          if (transientStopFailure && stopCalls === 1)
            throw new Error('transient_first_host_stop_error');
          await fixture.db`update person_virtual_machines
            set phase='stopped', stopped_at=clock_timestamp(),
                egress_receipt=null, lease_owner=null, lease_expires_at=null
            where person_id=${vm.personId} and vm_id=${vm.vmId}`;
        });
        const supervisorErrors: unknown[] = [];
        const cancelAndWait = vi.fn(async () => ({
          exitCode: 137,
          timedOut: false,
        }));
        const assembly = createStageAAccountRuntime({
          accountStore: lostCommitStore,
          requireCutover: false,
          lifetime: signal(),
          vmStore: new PostgresPersonVmStore(() =>
            database.createDedicatedDatabase(fixture.db),
          ),
          disk: {
            inspect: async () => ({
              state: 'ready',
              disk: { vmId: vm.vmId, tier: 'warm' },
            }),
            inspectMount: async () => ({
              state: 'attached',
              mount: '/isolated-mount',
              image: { device: '1', inode: '2' },
            }),
          },
          resolveLaunchProfile: () => ({
            imageRef: 'fixture@sha256:' + runtimeDigest,
            imageDigest: 'sha256:' + runtimeDigest,
            platform: 'linux/arm64' as const,
            memoryMiB: 2048,
            readOnlyVolumes: [],
          }),
          memoryGuestPlan: async () => ({
            files: [],
            initialize: { executable: 'node', args: [] },
            launcher: '/launcher',
            env: {},
          }),
          stopUnlaunchedFirstHost,
          onSupervisorError: (error) => {
            supervisorErrors.push(error);
          },
          native: {
            attestAccountGuest: async () => readonly,
            async launchPreparedAccountGuest(
              scope,
              _plan,
              _command,
              _profile,
              _mount,
              receipt,
            ) {
              const jobId = 'first-orphan-' + randomUUID();
              try {
                await receipt(scope.signal, async () => jobId);
              } catch (cause) {
                // Mirror MicrosandboxPersonVm: cancelAndWait joins orphan job cleanly.
                await cancelAndWait();
                throw cause;
              }
              return {
                binding: scope.binding,
                jobId,
                wait: async () => ({ exitCode: 0, timedOut: false }),
                cancelAndWait,
              };
            },
            inspectAccountGuestJob: async () => {
              throw Error('unexpected inspectAccountGuestJob');
            },
          },
          control: {
            command: async () => ({
              executable: 'node',
              args: [
                '/opt/allrice/dsh/' +
                  runtimeDigest +
                  '/node_modules/@deepseek-ai/dsh/lib/bin.js',
              ],
              workdir: home,
              env: { DSH_HOME: home },
            }),
            get: async () => null,
            retireAfterPhysicalStop: async () => {},
          },
        });
        try {
          // Enter the exact empty-account first-employee path (ownsEmptyPhysical = true).
          await assembly.runtime.start(
            vm,
            signal(),
            {
              binding: vm,
              signal: signal(),
              assertCurrent: async () => {},
              launch: async () => ({
                binding: vm,
                jobId: 'provision-' + randomUUID(),
                wait: async () => ({ exitCode: 0, timedOut: false }),
                cancelAndWait: async () => ({ exitCode: 0, timedOut: false }),
              }),
            },
            {
              context: {
                requestId: randomUUID(),
                sessionId: randomUUID(),
                actor: { type: 'user', id: vm.personId },
                organizationId: vm.organizationId,
                workspaceId: null,
                memberships: [],
                authenticatedAt: new Date().toISOString(),
              },
              receipt: {
                binding: vm,
                endpoints: [],
                rosterDigest: '0'.repeat(64),
              },
            },
          );

          if (!transientStopFailure) {
            await expect(
              assembly.supervisor.acquire(vm, signal()),
            ).rejects.toThrow('simulated_lost_phase3_commit_ack');
            expect(cancelAndWait).toHaveBeenCalledTimes(1);
            expect(stopUnlaunchedFirstHost).toHaveBeenCalledTimes(1);
            expect(persistedOrphanJobId).toBeTruthy();
            expect(await baseStore.read(vm.personId)).toMatchObject({
              phase: 'stopped',
              jobId: persistedOrphanJobId,
            });
            expect(supervisorErrors).toEqual([]);
          } else {
            await expect(
              assembly.supervisor.acquire(vm, signal()),
            ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
            expect(cancelAndWait).toHaveBeenCalledTimes(1);
            expect(stopUnlaunchedFirstHost).toHaveBeenCalledTimes(1);
            // Host is still starting with persisted job_id until watchAccount self-heals.
            expect(await baseStore.read(vm.personId)).toMatchObject({
              phase: 'starting',
              jobId: persistedOrphanJobId,
            });
            await vi.waitFor(
              async () => {
                expect(await baseStore.read(vm.personId)).toMatchObject({
                  phase: 'stopped',
                  jobId: persistedOrphanJobId,
                });
              },
              { timeout: 5_000 },
            );
            expect(stopUnlaunchedFirstHost).toHaveBeenCalledTimes(2);
            expect(supervisorErrors).toEqual([]);
          }
        } finally {
          await assembly.close();
        }
      }

      // (a) Immediate first-employee cleanup on lost Phase-3 COMMIT.
      await runFirstEmployeeLostCommit(false);
      // (b) Transient stopUnlaunchedFirstHost failure self-heals via watchAccount.
      await runFirstEmployeeLostCommit(true);
    },
  );

  it(
    'releases PG Account Host write locks before delayed workspace-enroll and goal-clear RPCs while failing closed (PG-B03)',
    { timeout: 30_000 },
    async () => {
      const f = await createRunAuthorityFixture(fixture.db, {
        configure: false,
      });
      const login = await createSession(f.user);
      const context = await authenticateSession(login.token, {
        organizationId: f.org,
        workspaceId: f.workspace,
      });
      if (!context) throw Error('fixture_login');
      await fixture.db`insert into allrice_settings(scope_type,key,value)
        values ('system',${dEntryReleasePolicyKey},${fixture.db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [{ organizationId: f.org, personId: f.user }],
        })})
        on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
      await fixture.db`insert into allrice_settings(scope_type,key,value)
        values ('system','d_entry_account_cutover',${fixture.db.json({
          state: 'new-open',
          cutoverId: randomUUID(),
          fence: 'pg-b03-test',
          plan: 'a'.repeat(64),
          activation: 'b'.repeat(64),
          generation: '1',
        })})
        on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
      const employee = await createEmployeeInstance(context, {
        expectedOwnerId: f.user,
        workspaceId: f.workspace,
        requestId: randomUUID(),
        profile: { name: 'PG-B03 Host Employee' },
      });
      const thread = await createChatSession(
        context,
        {
          workspaceId: f.workspace,
          employeeInstanceId: employee.id,
          title: 'PG-B03 Goal Clear',
        },
        { executionGeneration: '4.0' },
      );
      const host: DEntryAccountHostKey = {
        organizationId: f.org,
        personId: f.user,
        vmId: randomUUID(),
        instanceId: randomUUID(),
        leaseEpoch: 1,
        generation: randomUUID(),
      };
      const jobId = 'job-' + randomUUID();
      await fixture.db`insert into person_virtual_machines
        (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
        values (${host.personId},${host.vmId},${host.organizationId},'running','warm',true,${host.instanceId},1,'{}')`;
      await fixture.db`insert into allrice_d_entry_account_hosts
        (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
        values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},
          ${host.generation},'running',${jobId},clock_timestamp())`;
      const nativeWorkspaceId = randomUUID();
      const preset = dEntryEmployeeAgentPresetId(
        employee.id,
        1,
        employee.source.employeeVersionId,
      );
      let nativeSessionId = '';
      const opened = await createEmployeeSessionAuthority({
        async ensurePreset() {},
        async create({ workspaceId, agentPreset }) {
          nativeSessionId = randomUUID();
          expect(workspaceId).toBe(nativeWorkspaceId);
          expect(agentPreset).toBe(preset);
          return { sessionId: nativeSessionId, agentPreset };
        },
        async inspect(id) {
          return {
            nativeSessionId: id,
            parentNativeSessionId: null,
            nativeWorkspaceId,
            cwd: '/work/employees/' + employee.id,
            agentPreset: preset,
            liveAgentPreset: preset,
            started: false,
            subagent: false,
          };
        },
        async selectBlankPreset() {},
      }).open(
        context,
        host,
        {
          organizationId: f.org,
          personId: f.user,
          vmId: host.vmId,
          workspaceId: f.workspace,
          employeeInstanceId: employee.id,
          threadId: thread.id,
          nativeWorkspaceId,
          cwd: '/work/employees/' + employee.id,
        },
        signal(),
      );
      nativeSessionId = opened.nativeSessionId;

      const store = createDEntryAccountHostStore(fixture.db);
      const vmStore = new PostgresPersonVmStore(() => fixture.db);
      const life = new AbortController();
      let enrollCalls = 0;
      let enrollEntered = barrier();
      const goalClearEntered = barrier();
      const owner = {
        nativeInstanceId: jobId,
        revoked: life.signal,
        async readAccountControl(
          _secret: string,
          body: string,
          check: (signal: AbortSignal) => Promise<void>,
          controlSignal: AbortSignal,
        ) {
          await check(controlSignal);
          const { command } = JSON.parse(body) as {
            command: string;
            args: Record<string, unknown>;
          };
          if (command === 'workspace-enroll') {
            enrollCalls += 1;
            enrollEntered.done();
            await delay(850);
            return { value: nativeWorkspaceId };
          }
          if (command === 'inspect-session') {
            return {
              value: {
                nativeSessionId,
                parentNativeSessionId: null,
                nativeWorkspaceId,
                cwd: '/work/employees/' + employee.id,
                agentPreset: preset,
                liveAgentPreset: preset,
                started: false,
                subagent: false,
              },
            };
          }
          if (command === 'goal-clear') {
            goalClearEntered.done();
            await delay(850);
            return { value: { cleared: true } };
          }
          throw Error(`Unexpected command ${command}`);
        },
      } as unknown as NativeWebOwner;

      const managedJob = {
        binding: host,
        jobId,
        wait: async () => ({ exitCode: 0, timedOut: false }),
        cancelAndWait: async () => ({ exitCode: 0, timedOut: false }),
      };
      const entry: Entry = {
        host,
        secret: 'fixture-secret',
        launch: {} as Entry['launch'],
        web: {} as Entry['web'],
        stop: new AbortController(),
        profiles: new Map(),
        job: managedJob,
        owner,
        goalAvailable: true,
        goalExpected: true,
      };
      const entries = new Map<string, Entry>([[host.personId, entry]]);
      const input: AccountHostInput = {
        native: {
          openAccountWebGuest: async () => {
            throw Error('unexpected');
          },
        },
        vmStore,
        store,
        lifetime: life.signal,
        readEgress: async () => ({
          origin: 'http://127.0.0.1',
          capability: '',
        }),
        configuration: {
          publicOrigin: 'http://127.0.0.1',
          cliPath: '/bin/true',
          startupTimeoutMs: 5_000,
          terminalEnabled: false,
          cleanupTimeoutMs: 1_000,
          nativeMemoryEnabled: false,
          nativeGoalEnabled: true,
        },
        prepareGuestModelAdapter: async () => {
          throw Error('unexpected');
        },
      };
      const native = createAccountHostNative(input, entries);
      const inbox = createAccountHostInbox(input, entries, native);
      const guest = inbox.guestControl(entry, managedJob, owner);
      entry.guest = guest;
      const openDoc = createAccountHostDocument(
        input,
        { entries, uploads: new Map() },
        native,
        inbox,
        {
          attached: () => guest,
          get: async () => guest,
          command: async () => ({
            executable: '/bin/true',
            args: [],
            env: {},
          }),
          retireAfterPhysicalStop: async () => {},
        } as unknown as Parameters<typeof createAccountHostDocument>[4],
      );

      const assertNoWriterTimeout = async () => {
        await store.withWriter(host, async ({ tx }) => {
          await tx`set local lock_timeout = '500ms'`;
          const [locked] =
            await tx`select generation from allrice_d_entry_account_hosts where person_id=${host.personId} for update`;
          expect(locked?.generation).toBe(host.generation);
        });
        await fixture.db.begin(async (tx) => {
          await tx`set local lock_timeout = '500ms'`;
          await assertDEntryAccountHostWriter(tx, host, false);
        });
      };

      // 1) workspace-enroll (850ms delay) with concurrent singleflight & writer check (no 55P03)
      const employeeIdentity = {
        organizationId: f.org,
        workspaceId: f.workspace,
        personId: f.user,
        employeeInstanceId: employee.id,
        employeeVersionId: employee.source.employeeVersionId,
        employeeRevision: 1,
        threadId: thread.id,
      };
      const [enrollA, enrollB] = [
        guest.enrollEmployee!(context, employeeIdentity, life.signal),
        guest.enrollEmployee!(context, employeeIdentity, life.signal),
      ];
      await enrollEntered.pending;
      await assertNoWriterTimeout();
      const [resA, resB] = await Promise.all([enrollA, enrollB]);
      expect(resA).toBe(nativeWorkspaceId);
      expect(resB).toBe(nativeWorkspaceId);
      expect(enrollCalls).toBe(1);
      expect(entry.profiles.has(employee.id)).toBe(true);

      // 1b) Singleflight cancellation safety (P1-3):
      // (a) Caller A aborts while Caller B awaits -> Caller B still succeeds.
      enrollEntered = barrier();
      const abortA = new AbortController();
      const sfA = guest.enrollEmployee!(
        context,
        employeeIdentity,
        abortA.signal,
      );
      const sfB = guest.enrollEmployee!(context, employeeIdentity, life.signal);
      await enrollEntered.pending;
      abortA.abort();
      await expect(sfA).rejects.toMatchObject({ name: 'AbortError' });
      await expect(sfB).resolves.toBe(nativeWorkspaceId);

      // (b) Sole Caller C aborts and Caller D immediately enters -> Caller D is NOT poisoned.
      enrollEntered = barrier();
      const abortC = new AbortController();
      const sfC = guest.enrollEmployee!(
        context,
        employeeIdentity,
        abortC.signal,
      );
      await enrollEntered.pending;
      enrollEntered = barrier();
      abortC.abort();
      const sfD = guest.enrollEmployee!(context, employeeIdentity, life.signal);
      await expect(sfC).rejects.toMatchObject({ name: 'AbortError' });
      await expect(sfD).resolves.toBe(nativeWorkspaceId);

      // 2) goal-clear (850ms delay) with concurrent writer check (no 55P03)
      const doc = await openDoc({
        host,
        jobId,
        context,
        workspaceId: f.workspace,
        signal: life.signal,
      });
      if (!doc.goal) throw Error('expected goal control');
      const clearing = doc.goal.clear(
        context,
        nativeSessionId,
        { id: 'goal-1', revision: 1 },
        '/goal clear',
        life.signal,
        life.signal,
      );
      await goalClearEntered.pending;
      await assertNoWriterTimeout();
      await expect(clearing).resolves.toEqual({ cleared: true });

      // 3) Fail-closed: goal.clear refuses when an active goal activation exists
      const queue = createDEntryTaskQueue(fixture.db, store);
      const reserved = await queue.reserveGoal(
        host,
        context,
        (await readDEntryEmployeeSessionOrigin({
          ...host,
          nativeSessionId,
        }))!.binding,
        {
          requestId: randomUUID(),
          mutation: {
            operation: 'create',
            objective: 'Finish report',
          },
        },
        life.signal,
      );
      expect(reserved).not.toBeNull();
      await expect(
        doc.goal.clear(
          context,
          nativeSessionId,
          { id: 'goal-1', revision: 1 },
          '/goal clear',
          life.signal,
          life.signal,
        ),
      ).rejects.toThrow();

      // 4) Fail-closed: workspace-enroll rejects if employee archived during 850ms RPC
      try {
        entry.profiles.delete(employee.id);
        enrollEntered = barrier();
        const archivedEnroll = guest.enrollEmployee!(
          context,
          employeeIdentity,
          life.signal,
        );
        await enrollEntered.pending;
        await fixture.db`update allrice_employee_instances set archived_at=now() where id=${employee.id}`;
        await expect(archivedEnroll).rejects.toMatchObject({
          code: 'authorization_denied',
        });
        expect(entry.profiles.has(employee.id)).toBe(false);
      } finally {
        life.abort();
        entry.stop.abort();
      }
    },
  );
});
