import {
  sameDEntryAccountVm,
  sameDEntryIdentity,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import {
  DEntryAccountHostLeaseBusy,
  assertDEntryCutoverAdmission,
  assertDEntryCutoverOpen,
  createDEntryAccountHostStore,
  getDatabase,
  isDEntryFirstEmployee,
  requireDEntryNativeIdentity,
  type DEntryAccountHostStore,
} from '@allrice/database';
import {
  isUnfinishedPersonVmCreate,
  PersonVmAccountAttestationFailed,
  PersonVmError,
  PersonVmHostCapacityUnavailable,
  PostgresPersonVmStore,
  type PersonVmBinding,
  type PersonVmService,
  type PersonVmStore,
} from '@allrice/person-vm';
import { installDEntryAccountWorkbench } from '../d-entry/account-workbench-http.js';
import type { VmStartupMemoryWait } from '../memory-gate.js';
import {
  createStageAAccountWorkbenchOwner,
  type OpenAccountNativeCarrier,
} from '../d-entry/account-workbench-owner.js';
import { createAccountScheduleRetirementOwner } from '../d-entry/business-schedule-retirement.js';
import {
  createStageAAccountPersonVm,
  type StageAAccountControlPort,
} from '../native-web/account-runtime.js';
import { accountControlDiagnostic } from '../native-web/startup-diagnostic.js';
import type { createProductionPersonVmProviders } from './production-providers.js';
import { createProductionAccountIdle } from './production-account-idle.js';
import { createAccountUpgradeActivity } from './host-lifecycle/account-upgrade-drain.js';
import { withAccountUpgradeDatabase } from './host-lifecycle/account-upgrade-read.js';
import {
  isAccountUpgradeStop,
  withAccountUpgradeDetachReceipt,
} from './host-lifecycle/account-upgrade-receipt.js';
import { createProductionCurrentPrewarm } from './production-prewarm.js';
import type { createProductionPersonVmAuthority } from './production-authority.js';

type Providers = Awaited<ReturnType<typeof createProductionPersonVmProviders>>;
type VmOptions = Parameters<typeof createStageAAccountPersonVm>[0];
type RuntimeOptions = Parameters<typeof createStageAAccountPersonVm>[1];

/** Create the account runtime around the same physical VM options used by
 * egress and maintenance. Publish HTTP and WS only after that Host is ready. */
export function createProductionAccountWorkbench(input: {
  providers: Pick<
    Providers,
    'native' | 'disk' | 'resolveLaunchProfile' | 'memoryGuestPlan'
  >;
  vm: Omit<VmOptions, 'native' | 'disk'>;
  upgradeVmReader: Pick<PersonVmStore, 'read'>;
  store: DEntryAccountHostStore;
  control: StageAAccountControlPort;
  openCarrier: OpenAccountNativeCarrier;
  lifetime: AbortSignal;
  waitForStartupMemory?: VmStartupMemoryWait | undefined;
  recover?: RuntimeOptions['recover'];
  restoreEgress?: RuntimeOptions['restoreEgress'];
  idle: {
    idleMs: number;
    sampleIntervalMs: number;
    enabled(host: PersonVmBinding): boolean;
  };
  authority: Parameters<typeof createProductionCurrentPrewarm>[0]['current'] &
    Pick<
      ReturnType<typeof createProductionPersonVmAuthority>,
      'withFirstAccount'
    >;
}) {
  const { native, disk, resolveLaunchProfile, memoryGuestPlan } =
    input.providers;
  native.requireAccountLaunchProfile();
  if (
    !Number.isSafeInteger(input.idle.idleMs) ||
    input.idle.idleMs <= 0 ||
    input.idle.idleMs > 2_147_483_647
  )
    throw new RangeError('D_ENTRY_ACCOUNT_RECONNECT_GRACE_INVALID');
  const scheduleOwner = createAccountScheduleRetirementOwner({
    store: input.store,
    lifetime: input.lifetime,
    reportFailure: () =>
      console.warn('[person-vm] account schedule retirement unconfirmed'),
  });
  const report: NonNullable<RuntimeOptions['onSupervisorError']> = (
    error,
    diagnostic,
  ) =>
    console.warn('[person-vm] account Host reconciliation unconfirmed', {
      at: new Date().toISOString(),
      code:
        error instanceof PersonVmError ? error.code : 'ACCOUNT_CONTROL_FAILED',
      ...diagnostic,
      ...accountControlDiagnostic(error),
    });

  async function readPhysicalStop(
    host: Parameters<NonNullable<RuntimeOptions['readPhysicalStop']>>[0],
    signal: AbortSignal,
    store = input.store,
  ) {
    signal.throwIfAborted();
    const proof = await store.readPhysicalStop(host);
    signal.throwIfAborted();
    return proof;
  }

  const idle = createProductionAccountIdle({
    native: input.control,
    account: input.store,
    store: input.vm.store,
    ...input.idle,
    leaseTtlMs: input.vm.leaseTtlMs,
    now: input.vm.now,
    service: (): Pick<PersonVmService, 'stopIdleAccount'> => runtime.service,
  });
  const runtime = createStageAAccountPersonVm(
    {
      ...input.vm,
      native,
      disk: withAccountUpgradeDetachReceipt(disk, getDatabase),
      upgradeActivity: createAccountUpgradeActivity({
        vmStore: input.upgradeVmReader,
        accountStore: input.store,
        native: input.control,
        assertBrowserQuiet: idle.assertBrowserQuiet,
      }),
    },
    {
      resolveLaunchProfile,
      memoryGuestPlan,
      accountStore: input.store,
      requireCutover: true,
      control: input.control,
      lifetime: input.lifetime,
      readPhysicalStop,
      withIdleFence: idle.withIdleFence,
      recover: input.recover,
      restoreEgress: input.restoreEgress,
      onSupervisorError: report,
      async onReady(guest, signal) {
        if (
          !guest.revoked ||
          !guest.scheduleRetirement ||
          !guest.startTaskObserver
        )
          throw Error('D_ENTRY_ACCOUNT_SCHEDULE_CONTROL_UNAVAILABLE');
        await guest.startTaskObserver(signal);
        await scheduleOwner.ready(
          {
            host: guest.host,
            jobId: guest.jobId,
            revoked: guest.revoked,
            native: guest.scheduleRetirement,
          },
          signal,
        );
      },
    },
  );
  async function startRuntime(
    context: RequestContext,
    signal: AbortSignal,
    assertAuthority: (signal: AbortSignal) => Promise<void>,
    retainedOnly?: true,
  ) {
    const row = await input.vm.store.read(context.actor.id, signal);
    if (row && row.organizationId !== context.organizationId)
      throw new PersonVmError('AUTHORIZATION_DENIED');
    const restoreEgress = input.restoreEgress;
    if (row?.phase === 'running' && row.instanceId && restoreEgress) {
      const binding = { ...row, instanceId: row.instanceId };
      const activate = runtime.runtime.afterAccountPhysicalStart;
      const host =
        activate &&
        row.egressReceipt &&
        row.nativeCreated &&
        row.diskRetained &&
        !row.leaseOwner
          ? await input.store.read(binding.personId)
          : undefined;
      const retained =
        host?.jobId &&
        (host.phase === 'running' || host.phase === 'starting') &&
        sameDEntryAccountVm(host.key, binding);
      if (retainedOnly && !retained) return false;
      const restore = () => restoreEgress(binding, signal);
      if (input.vm.diskPool) await input.vm.diskPool.inForeground(restore);
      else await restore();
      if (activate && retained) {
        // A live physical VM with a recorded A3 job is already past the
        // physical start boundary. Reuse the supervisor, including the
        // period before retained adoption has registered a local carrier.
        const check = async (active: AbortSignal) => {
          await assertAuthority(active);
          await runtime.service.assertCurrentBinding(context, binding, active);
        };
        try {
          await check(signal);
          await activate(binding, check, signal, context);
          await check(signal);
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof DEntryAccountHostLeaseBusy)
            throw new PersonVmError('LEASE_CONFLICT', { cause: error });
          if (
            error instanceof PersonVmAccountAttestationFailed ||
            error instanceof PersonVmHostCapacityUnavailable
          )
            throw error;
          // Node's timer wait wraps the recovery attempt's deadline.
          const deadline =
            error instanceof Error && error.name === 'AbortError'
              ? error.cause
              : error;
          if (
            (deadline instanceof DOMException &&
              deadline.name === 'TimeoutError') ||
            (error instanceof PersonVmError &&
              (error.code === 'LEASE_LOST' ||
                error.code === 'RUNTIME_NOT_READY' ||
                error.code === 'PROVIDER_FAILED'))
          )
            throw new PersonVmError('LEASE_CONFLICT', { cause: error });
          throw error;
        }
        return true;
      }
    }
    if (retainedOnly) return false;
    if (!row || isUnfinishedPersonVmCreate(row)) {
      signal.throwIfAborted();
      await runtime.service.create(context, signal, {
        vmId: row?.vmId ?? null,
        instanceId: null,
        leaseEpoch: (row?.leaseEpoch ?? 0) + 1,
        deletionFence: row?.prewarmDeletionFence ?? null,
        assertAuthority,
      });
    }
    return runtime.service.start(context, signal);
  }
  function startFirstAccount(
    context: RequestContext,
    signal: AbortSignal,
    retainedOnly?: true,
  ) {
    const workspaceId = context.workspaceId;
    if (!workspaceId) throw new PersonVmError('AUTHORIZATION_DENIED');
    const assertFirst = async (active: AbortSignal) => {
      if (!(await isDEntryFirstEmployee(context, workspaceId, active)))
        throw new PersonVmError('AUTHORIZATION_DENIED');
    };
    return input.authority.withFirstAccount(context, signal, () =>
      startRuntime(context, signal, assertFirst, retainedOnly),
    );
  }
  function assertAccountSelection(
    context: RequestContext,
    identity: DEntryIdentity,
  ) {
    return async (active: AbortSignal) => {
      await assertDEntryCutoverOpen('account');
      const current = await requireDEntryNativeIdentity(context, {
        workspaceId: identity.workspaceId,
        employeeInstanceId: identity.employeeInstanceId,
        threadId: identity.threadId,
      });
      if (!sameDEntryIdentity(current, identity))
        throw new PersonVmError('AUTHORIZATION_DENIED');
      active.throwIfAborted();
    };
  }
  const workbench = createStageAAccountWorkbenchOwner({
    runtime,
    openCarrier: input.openCarrier,
    lifetime: input.lifetime,
    reconnectGraceMs: input.idle.idleMs,
    waitForStartupMemory: input.waitForStartupMemory,
    trackBrowserPresence: idle.trackBrowserPresence,
    startFirstVm: startFirstAccount,
    async resumeRunningVm(context, signal, identity) {
      if (!input.restoreEgress) return false;
      if (!identity)
        return (await startFirstAccount(context, signal, true)) === true;
      try {
        return (
          (await input.authority.withCurrentSelection(
            context,
            identity,
            signal,
            () =>
              startRuntime(
                context,
                signal,
                assertAccountSelection(context, identity),
                true,
              ),
          )) === true
        );
      } catch (error) {
        // The full replacement path still needs a cold-start admission.
        if (
          error instanceof PersonVmError &&
          error.code === 'UPGRADE_OPEN_REQUIRED'
        )
          return false;
        throw error;
      }
    },
    async startVm(context, identity, signal) {
      const assertCurrentAccount = assertAccountSelection(context, identity);
      try {
        return await input.authority.withCurrentSelection(
          context,
          identity,
          signal,
          () => startRuntime(context, signal, assertCurrentAccount),
        );
      } catch (error) {
        if (
          !(error instanceof PersonVmError) ||
          error.code !== 'UPGRADE_OPEN_REQUIRED'
        )
          throw error;
      }
      const predecessor = await PostgresPersonVmStore.withDedicatedReads(() =>
        input.vm.store.read(identity.personId, signal),
      );
      const host = await input.store.read(identity.personId);
      if (
        !predecessor?.instanceId ||
        !host ||
        !sameDEntryAccountVm(host.key, {
          ...predecessor,
          instanceId: predecessor.instanceId,
        }) ||
        identity.organizationId !== host.key.organizationId
      )
        throw new PersonVmError('LEASE_LOST');

      // A foreground open can recover a Worker that no longer owns its
      // egress endpoint. PersonVmService fences the previous local process
      // and port and joins the physical stop before recreating egress.
      return createProductionCurrentPrewarm({
        vm: runtime.service,
        current: input.authority,
      })(
        context,
        { ...identity, threadId: null },
        {
          trigger: 'open',
          target: {
            vmId: predecessor.vmId,
            instanceId: null,
            leaseEpoch: predecessor.leaseEpoch + 1,
            deletionFence: predecessor.prewarmDeletionFence ?? null,
            assertAuthority: assertCurrentAccount,
          },
          async assertLockedUpgradeTicket(tx, active) {
            await assertDEntryCutoverAdmission(tx, 'account');
            const [row] =
              await tx`select generation from allrice_d_entry_account_hosts
              where person_id=${host.key.personId} and organization_id=${host.key.organizationId}
                and vm_id=${host.key.vmId} and instance_id=${host.key.instanceId}
                and lease_epoch=${host.key.leaseEpoch} and generation=${host.key.generation}
              for share nowait`;
            if (!row) throw new PersonVmError('LEASE_LOST');
            active.throwIfAborted();
          },
        },
        signal,
      );
    },
  });
  let uninstall: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  return {
    runtime,
    stoppingIdle: idle.stopping,
    withUpgradeBrowserFence: idle.withUpgradeBrowserFence,
    publish() {
      if (closing || uninstall)
        throw Error('D_ENTRY_ACCOUNT_WORKBENCH_NOT_PUBLISHABLE');
      input.lifetime.throwIfAborted();
      uninstall = installDEntryAccountWorkbench({
        ...workbench,
        async lookup(id) {
          const document = await workbench.lookup(id);
          return document && idle.bindBrowserCarrier(document);
        },
      });
    },
    watch(personId: string) {
      if (!closing && !input.lifetime.aborted)
        runtime.watchAccount(personId, report);
    },
    async confirmPhysicalStop(binding: PersonVmBinding, signal: AbortSignal) {
      idle.forget(binding.personId);
      const confirm = async (store: DEntryAccountHostStore) => {
        const row = await store.read(binding.personId);
        if (!row || !sameDEntryAccountVm(row.key, binding)) return;
        const proof = await readPhysicalStop(row.key, signal, store);
        if (proof && !(await store.confirmStopped(proof)))
          throw Error('D_ENTRY_ACCOUNT_PHYSICAL_STOP_CHANGED');
      };
      if (isAccountUpgradeStop())
        return withAccountUpgradeDatabase(getDatabase(), signal, (sql) =>
          confirm(createDEntryAccountHostStore(sql)),
        );
      await confirm(input.store);
    },
    close() {
      if (closing) return closing;
      uninstall?.();
      uninstall = undefined;
      closing = Promise.allSettled([
        workbench.close(),
        scheduleOwner.close(),
        runtime.close(),
      ]).then((results) => {
        const errors = results.flatMap((result) =>
          result.status === 'rejected' ? [result.reason] : [],
        );
        if (errors.length)
          throw new AggregateError(
            errors,
            'D_ENTRY_ACCOUNT_WORKBENCH_NOT_JOINED',
          );
      });
      return closing;
    },
  };
}
