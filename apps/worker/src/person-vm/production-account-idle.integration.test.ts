import { randomUUID } from 'node:crypto';
import {
  accountBrowserPresenceMs,
  type DEntryAccountHostKey,
} from '@allrice/contracts';
import {
  createDEntryAccountHostStore,
  createDEntryCutoverGateStore,
} from '@allrice/database';
import {
  PERSON_VM_IDLE_MS,
  PersonVmService,
  PostgresPersonVmStore,
} from '@allrice/person-vm';
import { describe, expect, it, vi } from 'vitest';
import * as database from '../../../../packages/database/src/core/client.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { AccountAuthorityLeaseBusy } from '../d-entry/account-stream-authority.js';
import { createAccountHostSupervisor } from '../native-web/account-host-supervisor.js';
import {
  AccountWorkbenchHostLost,
  createStageAAccountRuntime,
  type StageAAccountGuestControl,
} from '../native-web/account-runtime.js';
import { createProductionAccountIdle } from './production-account-idle.js';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;

suite('production account idle ownership', () => {
  it.each([undefined, 300_000])('fences idle stop (%s ms)', checkIdle, 30_000);

  async function checkIdle(configured: number | undefined) {
    const idleMs = configured ?? PERSON_VM_IDLE_MS;
    const fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    const { db } = fixture;
    const mockedDb = vi.spyOn(database, 'getDatabase').mockReturnValue(db);
    const signal = new AbortController().signal;
    const browsers = [
      new AbortController(),
      new AbortController(),
      new AbortController(),
    ];
    const real = Date.now();
    let ms = 0;
    const now = () => new Date(real + ms);
    const host: DEntryAccountHostKey = {
      organizationId: randomUUID(),
      personId: randomUUID(),
      vmId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
      generation: randomUUID(),
    };
    const jobId = randomUUID();
    const egressReceipt = {
      binding: host,
      bindingId: randomUUID(),
      gatewayPorts: [18205],
    };
    try {
      const cutover = createDEntryCutoverGateStore(db);
      const plan = {
        cutoverId: randomUUID(),
        generation: '41',
        fence: randomUUID(),
        plan: 'a'.repeat(64),
      };
      const activation = 'b'.repeat(64);
      await cutover.freeze(plan);
      await cutover.openOnce(plan, activation, async () => activation);
      await db`insert into person_virtual_machines
        (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
        values (${host.personId},${host.vmId},${host.organizationId},'running','warm',true,${host.instanceId},1,${db.json(egressReceipt)})`;
      await db`insert into allrice_d_entry_account_hosts
        (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
        values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},1,${host.generation},'running',${jobId},${now()})`;
      const store = new PostgresPersonVmStore(() =>
        database.createDedicatedDatabase(db),
      );
      const account = createDEntryAccountHostStore(db, now, {
        requireCutover: true,
        idleMs: configured,
      });
      const readPhysical = vi.fn((personId: string) => store.read(personId));
      const control = { host, jobId } as StageAAccountGuestControl;
      const get = vi.fn(async () => control);
      const unexpected = async () => {
        throw Error('unexpected provider operation');
      };
      const foreground = createStageAAccountRuntime({
        native: {} as Parameters<
          typeof createStageAAccountRuntime
        >[0]['native'],
        vmStore: { read: readPhysical },
        disk: { inspect: unexpected },
        resolveLaunchProfile: () => {
          throw Error('unexpected launch profile');
        },
        memoryGuestPlan: unexpected,
        control: {
          command: unexpected,
          get,
          retireAfterPhysicalStop: unexpected,
        },
        lifetime: signal,
        accountStore: account,
      });
      const expected = { host, jobId };
      let preStop: Awaited<ReturnType<typeof store.read>>;
      const native = {
        readIdleSample: vi.fn(
          async (
            _key: DEntryAccountHostKey,
            _signal: AbortSignal,
            frozen?: { owner: string; stopId?: string },
          ) => {
            if (frozen) {
              expect(await store.read(host.personId)).toMatchObject({
                leaseOwner: frozen.owner,
              });
              await expect(
                account.withWriter(host, async () => {}),
              ).rejects.toThrow('D_ENTRY_ACCOUNT_HOST_FENCE');
              if (frozen.stopId && preStop) {
                expect(preStop.leaseOwner).toBeNull();
                // The physical read preceded beginIdleStop. The exact Host
                // read below sees the now-committed, reversible stopping row.
                readPhysical.mockResolvedValueOnce(preStop);
                preStop = null;
                await expect(
                  foreground.runningControl(host, signal, expected),
                ).rejects.toBeInstanceOf(AccountAuthorityLeaseBusy);
                expect(get).not.toHaveBeenCalled();
              }
            }
            return { quiet: !frozen?.stopId || allowDispatch, revision };
          },
        ),
        idleSampleCurrent: (_key: DEntryAccountHostKey, observed: number) =>
          observed === revision,
      };
      let allowDispatch = false;
      let revision = 0;
      const stopped = vi.fn(async () => {});
      const detach = vi.fn(async () => {});
      const revoke = vi.fn(async () => {});
      const observed = vi.fn(async () => {});
      const vm = new PersonVmService({
        store,
        authority: { authorize: unexpected },
        disk: {
          async inspect() {
            return { state: 'ready', disk: { vmId: host.vmId, tier: 'warm' } };
          },
          async attach() {
            return '/test/attached';
          },
          detach,
          create: unexpected,
          move: unexpected,
          delete: unexpected,
        },
        native: {
          async prepare() {},
          bootstrap: unexpected,
          create: unexpected,
          status: unexpected,
          start: unexpected,
          stop: unexpected,
          ping: unexpected,
          async stopIdle(exact, active, assertCurrent, dispatch) {
            expect(exact).toMatchObject({
              personId: host.personId,
              vmId: host.vmId,
              instanceId: host.instanceId,
              leaseEpoch: host.leaseEpoch,
            });
            const physical = await store.read(host.personId);
            expect(await account.read(host.personId)).toMatchObject({
              phase: 'stopping',
              stopDispatched: true,
              stopFreezeOwner: physical?.leaseOwner,
            });
            await assertCurrent();
            await dispatch!(active, stopped);
          },
        },
        egress: { prepare: unexpected, assertActive: unexpected, revoke },
        observeOwnedStop: observed,
        leaseTtlMs: 30_000,
        activityMaxAgeMs: 600_000,
        cleanupTimeoutMs: 5_000,
        now,
      });
      const idle = createProductionAccountIdle({
        native,
        store,
        account,
        service: () => vm,
        enabled: () => true,
        idleMs,
        sampleIntervalMs: idleMs / 2,
        leaseTtlMs: 30_000,
        now,
        monotonic: () => ms,
      });
      const supervisor = createAccountHostSupervisor({
        store: account,
        lifetime: signal,
        process: {
          async launch() {
            throw Error('unexpected launch');
          },
          async observe() {
            return { kind: 'ready', host, jobId };
          },
          async recover() {
            return null;
          },
          withIdleFence: idle.withIdleFence,
        },
      });
      const observe = (elapsed: number) => {
        ms = (elapsed * idleMs) / PERSON_VM_IDLE_MS;
        return supervisor.reconcile(host, signal);
      };
      await observe(0);
      await observe(600_000);
      await observe(1_199_000);
      expect(stopped).not.toHaveBeenCalled();
      preStop = await store.read(host.personId);
      expect(preStop).not.toBeNull();
      await observe(1_200_000);
      expect(preStop).toBeNull();
      expect(stopped).not.toHaveBeenCalled();
      expect(revoke).not.toHaveBeenCalled();
      expect(detach).not.toHaveBeenCalled();
      expect(await account.read(host.personId)).toMatchObject({
        phase: 'running',
      });
      expect((await store.read(host.personId))?.leaseOwner).toBeNull();
      await expect(
        foreground.runningControl(host, signal, expected),
      ).resolves.toBe(control);
      await expect(
        foreground.runningControl(host, signal, { host, jobId: 'another-job' }),
      ).rejects.toBeInstanceOf(AccountWorkbenchHostLost);
      await foreground.close();

      allowDispatch = true;
      await observe(1_201_000);
      revision++;
      await observe(1_801_000);
      await observe(2_400_000);
      expect(stopped).not.toHaveBeenCalled();
      // The real clock begins a fresh window when native evidence changes.
      await observe(2_999_000);
      expect(stopped).not.toHaveBeenCalled();
      // A hold can begin and end between samples without changing native
      // projections or the account writer. Its physical timestamp still
      // establishes a new idle window.
      await db`update person_virtual_machines set last_activity_at=${now()}
        where person_id=${host.personId}`;
      await observe(3_001_000);
      await observe(3_601_000);
      await observe(4_200_000);
      expect(stopped).not.toHaveBeenCalled();
      const unresolved = randomUUID();
      await db`insert into allrice_d_entry_a2_write_operations
        (operation_id,organization_id,workspace_id,person_id,employee_instance_id,employee_id,
          vm_id,instance_id,lease_epoch,generation,job_id,native_session_id)
        values (${unresolved},${host.organizationId},${randomUUID()},${host.personId},${randomUUID()},${randomUUID()},
          ${host.vmId},${host.instanceId},${host.leaseEpoch},${randomUUID()},'old-job','old-session')`;
      await observe(4_201_000);
      expect(stopped).not.toHaveBeenCalled();
      await db`update allrice_d_entry_a2_write_operations
        set finished_at=clock_timestamp(),completion_kind='guest-joined'
        where operation_id=${unresolved}`;
      const at = (elapsed: number) => {
        ms = elapsed;
        return supervisor.reconcile(host, signal);
      };
      const beforePage = ms + 1;
      await at(beforePage);
      await at(beforePage + idleMs / 2);
      const connected = ms + 1;
      const heartbeat = 25_000;
      const lastProof = connected + idleMs + heartbeat * 2;
      const idleReads = native.readIdleSample.mock.calls.length;
      for (let time = connected; time <= lastProof; time += heartbeat) {
        ms = time;
        idle.observeBrowserPresence(host, browsers[0]!.signal);
        if (time === connected) {
          idle.observeBrowserPresence(host, browsers[1]!.signal);
          browsers[1]!.abort();
        }
        await at(time);
      }
      expect(native.readIdleSample).toHaveBeenCalledTimes(idleReads);
      expect(stopped).not.toHaveBeenCalled();

      browsers[0]!.abort();
      const withoutPage = ms + 1;
      await at(withoutPage);
      await at(withoutPage + idleMs / 2);
      // A final heartbeat can race the verifier under its physical lease.
      // Even a short-lived second page invalidates the previous idle window.
      const beforeStop = native.readIdleSample.getMockImplementation()!;
      const transient = browsers[2]!;
      native.readIdleSample.mockImplementation(async (key, signal, frozen) => {
        if (frozen?.stopId && !transient.signal.aborted) {
          idle.observeBrowserPresence(host, transient.signal);
          transient.abort();
        }
        return beforeStop(key, signal, frozen);
      });
      await at(withoutPage + idleMs);
      expect(transient.signal.aborted).toBe(true);
      expect(stopped).not.toHaveBeenCalled();

      // Losing pongs without closing the TCP peer also expires its evidence.
      const abandoned = new AbortController();
      browsers.push(abandoned);
      idle.observeBrowserPresence(host, abandoned.signal);
      await at(ms + accountBrowserPresenceMs - 1);
      expect(stopped).not.toHaveBeenCalled();
      const expired = ms + 1;
      await at(expired);
      await at(expired + idleMs / 2);
      // A proof for another Host generation cannot keep this VM alive.
      const stale = new AbortController();
      browsers.push(stale);
      idle.observeBrowserPresence(
        { ...host, generation: randomUUID() },
        stale.signal,
      );
      expect(abandoned.signal.aborted).toBe(false);
      await expect(at(expired + idleMs)).resolves.toEqual({
        kind: 'wake-required',
      });
      expect(stopped).toHaveBeenCalledOnce();
      expect(revoke).toHaveBeenCalledOnce();
      expect(detach).toHaveBeenCalledOnce();
      expect(observed).toHaveBeenCalledOnce();
      expect(stopped).toHaveBeenCalledBefore(revoke);
      expect(revoke).toHaveBeenCalledBefore(detach);
      expect(detach).toHaveBeenCalledBefore(observed);
      expect(await account.read(host.personId)).toMatchObject({
        phase: 'stopped',
        stopReason: 'idle',
      });
      const [receipt] = await db`select stop_id,stop_receipt
        from allrice_d_entry_account_hosts where person_id=${host.personId}`;
      expect(receipt).toMatchObject({ stop_id: expect.any(String) });
      expect(receipt?.stop_receipt).toBe(receipt?.stop_id);
      expect((await store.read(host.personId))?.leaseOwner).toBeNull();
      expect(idle.stopping()).toBe(false);
    } finally {
      for (const browser of browsers) browser.abort();
      mockedDb.mockRestore();
      await fixture.close();
    }
  }
});
