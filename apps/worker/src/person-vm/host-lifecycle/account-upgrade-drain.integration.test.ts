import { randomUUID } from 'node:crypto';
import type { DEntryAccountHostKey } from '@allrice/contracts';
import {
  createDEntryAccountHostStore,
  createDEntryCutoverGateStore,
  createDEntryTaskQueue,
  finishDEntryA2Write,
} from '@allrice/database';
import {
  PersonVmError,
  PersonVmService,
  PostgresPersonVmStore,
} from '@allrice/person-vm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from '../../../../../packages/database/src/core/client.ts';
import { createRunAuthorityFixture } from '../../../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../../../packages/database/src/runtime.fixture.ts';
import {
  context,
  harness,
  running,
  signal,
} from '../../../../../packages/person-vm/src/test-support.ts';
import { createProductionAccountIdle } from '../production-account-idle.js';
import {
  createAccountUpgradeActivity,
  stopAccountForUpgrade,
} from './account-upgrade-drain.js';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;

suite('Account Host maintenance drain with PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;

  beforeAll(async () => {
    fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
    const gate = createDEntryCutoverGateStore(fixture.db);
    const plan = {
      cutoverId: randomUUID(),
      generation: '41',
      fence: randomUUID(),
      plan: 'a'.repeat(64),
    };
    await gate.freeze(plan);
    await gate.openOnce(plan, 'b'.repeat(64), async () => 'b'.repeat(64));
  }, 120_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await fixture?.close();
  }, 30_000);

  async function setup() {
    const { db } = fixture;
    const tenant = await createRunAuthorityFixture(db, { configure: false });
    const openSql = () => database.createDedicatedDatabase(db);
    const store = new PostgresPersonVmStore(openSql);
    const h = harness(store);
    h.advance(Date.now() - h.now().getTime());
    const { binding } = await running(h, context(tenant.org, tenant.user));
    const account = createDEntryAccountHostStore(db, undefined, {
      requireCutover: true,
    });
    const { record } = await account.reserve(binding);
    const host = record.key;
    const jobId = randomUUID();
    await account.registerJob(host, jobId);
    await account.publishReady(host);

    let scheduleEnabled = false;
    let joinUnconfirmed = false;
    let revision = 0;
    const native = {
      readIdleSample: vi.fn(
        async (
          _host: DEntryAccountHostKey,
          _signal: AbortSignal,
          frozen?: { owner: string },
        ) => {
          expect(_host).toEqual(host);
          expect(frozen?.owner).toBeTruthy();
          expect((await store.read(host.personId))?.leaseOwner).toBe(
            frozen?.owner,
          );
          return { quiet: !scheduleEnabled, revision };
        },
      ),
      idleSampleCurrent: (_host: DEntryAccountHostKey, sampled: number) =>
        sampled === revision,
    };
    const idle = createProductionAccountIdle({
      native,
      store,
      account,
      service: () => h.service,
      enabled: () => false,
      idleMs: 1_200_000,
      sampleIntervalMs: 60_000,
      leaseTtlMs: 30_000,
    });
    const vm = new PersonVmService({
      ...h.options,
      native: {
        ...h.native,
        async stopIdle(binding, signal, assertCurrent, dispatch) {
          if (!joinUnconfirmed)
            return h.native.stopIdle!(binding, signal, assertCurrent, dispatch);
          await assertCurrent();
          await dispatch!(signal, async () => {
            throw new PersonVmError('ACTIVITY_UNKNOWN');
          });
        },
      },
      upgradeActivity: createAccountUpgradeActivity({
        vmStore: store,
        accountStore: account,
        native,
        assertBrowserQuiet: idle.assertBrowserQuiet,
      }),
      async observeOwnedStop() {
        const proof = await account.readPhysicalStop(host);
        expect(proof).toMatchObject({ kind: 'vm-stopped', host });
        expect(await account.confirmStopped(proof!)).toBe(true);
      },
    });
    vm.createAdmissionHost({ openSql });
    async function drain(options?: {
      authorize?: () => Promise<void>;
      beforeDispatch?: () => void;
    }) {
      const reopen = vm.fenceWorkerStartup();
      try {
        return await stopAccountForUpgrade({
          vm,
          binding,
          signal: signal(),
          authorize: options?.authorize ?? (async () => {}),
          async assertNoCommittedWake() {
            options?.beforeDispatch?.();
          },
        });
      } finally {
        reopen();
      }
    }
    return {
      db,
      h,
      account,
      host,
      jobId,
      binding,
      tenant,
      idle,
      store,
      drain,
      native,
      schedule: () => {
        scheduleEnabled = true;
      },
      disableSchedule: () => {
        scheduleEnabled = false;
      },
      changeRevision: () => {
        revision++;
      },
      loseJoin: () => {
        joinUnconfirmed = true;
      },
    };
  }

  it('declines live and pending browser presence, enabled schedules and a changed proof, then retains the disk without an idle window', async () => {
    const f = await setup();
    const browser = new AbortController();
    try {
      f.idle.observeBrowserPresence(f.host, browser.signal);
      await expect(f.drain()).rejects.toMatchObject({ code: 'VM_ACTIVE' });
      expect(f.native.readIdleSample).not.toHaveBeenCalled();
    } finally {
      browser.abort();
    }
    const checking = new AbortController();
    let finishProof!: () => void;
    const proof = new Promise<void>((resolve) => {
      finishProof = resolve;
    });
    const pending = f.idle.trackBrowserPresence(
      f.host,
      checking.signal,
      checking.signal,
      proof,
    );
    try {
      await expect(f.drain()).rejects.toMatchObject({
        code: 'ACTIVITY_UNKNOWN',
      });
      expect(f.native.readIdleSample).not.toHaveBeenCalled();
    } finally {
      checking.abort();
      finishProof();
      await pending;
    }

    f.schedule();
    await expect(f.drain()).rejects.toMatchObject({ code: 'ACTIVITY_UNKNOWN' });
    f.disableSchedule();
    await expect(
      f.drain({ beforeDispatch: f.changeRevision }),
    ).rejects.toMatchObject({ code: 'ACTIVITY_UNKNOWN' });
    expect(f.h.states.get(f.host.vmId)).toBe('running');
    expect(f.h.mounts.has(f.host.vmId)).toBe(true);
    expect(f.h.log).not.toContain('native:stop');

    await f.drain();
    expect(f.h.states.get(f.host.vmId)).toBe('stopped');
    expect(f.h.mounts.has(f.host.vmId)).toBe(false);
    expect(f.h.disks.has(f.host.vmId)).toBe(true);
    expect(await f.store.read(f.host.personId)).toMatchObject({
      ...f.binding,
      phase: 'stopped',
      leaseOwner: null,
      diskRetained: true,
      egressReceipt: null,
    });
    expect(await f.account.read(f.host.personId)).toMatchObject({
      phase: 'stopped',
    });
    const receipt = await f.account.readPhysicalStop(f.host);
    expect(
      await f.db`select action from person_vm_audit where person_id=${f.host.personId}
      and request_id=${receipt!.receiptId} and result='succeeded' order by id`,
    ).toEqual([
      { action: 'stop.upgrade-dispatch' },
      { action: 'stop.upgrade' },
    ]);
  });

  it('rejects live A2 and A4, and accepts exact join evidence while mutation admission is frozen', async () => {
    const f = await setup();
    const { db, host, tenant } = f;
    const op = randomUUID();
    const session = randomUUID();
    const employee = randomUUID();
    await db`insert into allrice_d_entry_a2_write_operations
      (operation_id,organization_id,workspace_id,person_id,employee_instance_id,employee_id,
        vm_id,instance_id,lease_epoch,generation,job_id,native_session_id)
      values (${op},${host.organizationId},${tenant.workspace},${host.personId},${employee},${employee},
        ${host.vmId},${host.instanceId},${host.leaseEpoch},${host.generation},${f.jobId},${session})`;
    await expect(f.drain()).rejects.toMatchObject({ code: 'VM_ACTIVE' });
    expect(f.h.log).not.toContain('native:stop');

    await db`insert into allrice_d_entry_task_quotas (person_id) values (${host.personId})`;
    await db`insert into allrice_d_entry_task_queue
      (position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,thread_id,
        vm_id,native_session_id,source,request_id,login_session_id,input,state,claim_id,claim_instance_id,
        claim_epoch,claim_generation,native_attempt_id,native_operation,native_instance_id,native_epoch,native_generation)
      values (1,1,${host.personId},${host.organizationId},${tenant.workspace},${employee},${randomUUID()},
        ${host.vmId},${session},'prompt',${randomUUID()},${randomUUID()},'{}','dispatching',${randomUUID()},
        ${host.instanceId},${host.leaseEpoch},${host.generation},${randomUUID()},'dispatch',${host.instanceId},
        ${host.leaseEpoch},${host.generation})`;
    const queue = createDEntryTaskQueue(db, f.account);
    const [ticket] = await queue.readActiveAttempts(host);
    let joined = false;
    await expect(
      f.drain({
        async authorize() {
          if (joined || !(await f.store.read(host.personId))?.leaseOwner)
            return;
          await expect(
            f.account.withWriter(host, async () => {}),
          ).rejects.toThrow('D_ENTRY_ACCOUNT_HOST_FENCE');
          await f.account.withEvidenceWriter(host, (tx) =>
            finishDEntryA2Write(tx, host, f.jobId, session, op),
          );
          expect(
            await queue.noteNoAcceptance(
              host,
              ticket!,
              { retryable: false, receiptId: 'joined-without-intake' },
              signal(),
            ),
          ).toBe(true);
          joined = true;
        },
      }),
    ).rejects.toMatchObject({ code: 'VM_ACTIVE' });
    expect(joined).toBe(true);
    expect(
      await db`select completion_kind from allrice_d_entry_a2_write_operations where operation_id=${op}`,
    ).toEqual([{ completion_kind: 'guest-joined' }]);
    expect(
      await db`select state,no_acceptance_receipt from allrice_d_entry_task_queue where id=${ticket!.id}`,
    ).toEqual([
      { state: 'dispatching', no_acceptance_receipt: 'joined-without-intake' },
    ]);
    expect(f.h.log).not.toContain('native:stop');
    expect(f.h.mounts.has(host.vmId)).toBe(true);
  });

  it('keeps the retained disk attached when the native stop cannot prove join', async () => {
    const f = await setup();
    f.loseJoin();
    await expect(f.drain()).rejects.toMatchObject({
      code: 'CLEANUP_INCOMPLETE',
    });
    expect(f.h.log).not.toContain('disk:detach');
    expect(f.h.mounts.has(f.host.vmId)).toBe(true);
    expect(await f.store.read(f.host.personId)).toMatchObject({
      diskRetained: true,
      phase: 'failed',
    });
    expect(await f.account.readPhysicalStop(f.host)).toBeNull();
  });
});
