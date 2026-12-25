import { randomUUID } from 'node:crypto';
import type { BusinessTransaction } from './production-dentry-business.js';
import {
  sameDEntryAccountVm,
  sameDEntryIdentity,
  type DEntryAccountHostKey,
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
  readCurrentWorkspaceWriteContext,
  type readDEntryBacklogWakeBatch,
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
import {
  createAccountUpgradeActivity,
  sampleActiveAccountUpgrade,
} from './host-lifecycle/account-upgrade-drain.js';
import { withAccountUpgradeDatabase } from './host-lifecycle/account-upgrade-read.js';
import type { createAccountCrashRecovery } from './host-lifecycle/account-crash-recovery.js';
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
  scheduledHandoff?: true;
  store: DEntryAccountHostStore;
  control: StageAAccountControlPort;
  openCarrier: OpenAccountNativeCarrier;
  lifetime: AbortSignal;
  waitForStartupMemory?: VmStartupMemoryWait | undefined;
  recover?: RuntimeOptions['recover'];
  recoverPromptAcceptance?: RuntimeOptions['recoverPromptAcceptance'];
  restoreEgress?: RuntimeOptions['restoreEgress'];
  recoverDetachedVm?: ReturnType<typeof createAccountCrashRecovery>;
  upgradeInProgress?: () => boolean;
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
    upgradeInProgress: input.upgradeInProgress,
    leaseTtlMs: input.vm.leaseTtlMs,
    now: input.vm.now,
    service: (): Pick<PersonVmService, 'stopIdleAccount'> => runtime.service,
  });
  const upgradeActivity = createAccountUpgradeActivity({
    vmStore: input.upgradeVmReader,
    accountStore: input.store,
    native: input.control,
    predecessor: native,
    scheduledHandoff: input.scheduledHandoff,
  });
  const runtime = createStageAAccountPersonVm(
    {
      ...input.vm,
      native,
      disk: withAccountUpgradeDetachReceipt(disk, getDatabase),
      upgradeActivity,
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
      recoverPromptAcceptance: input.recoverPromptAcceptance,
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
  type OpenAttemptMode =
    'create' | 'restore-retained' | 'replace-purged' | 'start';
  type VmRow = Awaited<ReturnType<PersonVmStore['read']>>;
  type OpenAttemptFence = {
    deletionFence: string | null;
    initialLeaseEpoch: number;
    initialVmId: string | null;
    initialDiskRetained: boolean | null;
    mode: OpenAttemptMode;
    createdVmId: string | null;
  };
  const openFences = new WeakMap<object, OpenAttemptFence>();

  function captureOpenAttemptFence(row: VmRow): OpenAttemptFence {
    const mode: OpenAttemptMode =
      !row || isUnfinishedPersonVmCreate(row)
        ? 'create'
        : row.phase === 'deleted'
          ? row.diskRetained
            ? 'restore-retained'
            : 'replace-purged'
          : 'start';
    return {
      deletionFence: row?.prewarmDeletionFence ?? null,
      initialLeaseEpoch: row?.leaseEpoch ?? 0,
      initialVmId: row?.vmId ?? null,
      initialDiskRetained: row ? row.diskRetained : null,
      mode,
      createdVmId: null,
    };
  }

  function assertOpenAttemptFence(row: VmRow, fence: OpenAttemptFence) {
    const currentFence = row?.prewarmDeletionFence ?? null;
    const currentEpoch = row?.leaseEpoch ?? 0;
    if (
      currentFence !== fence.deletionFence ||
      currentEpoch !== fence.initialLeaseEpoch
    )
      throw new PersonVmError('LEASE_LOST');
    if (fence.createdVmId !== null) {
      if (
        !row ||
        row.vmId !== fence.createdVmId ||
        row.phase === 'deleted' ||
        !row.diskRetained
      )
        throw new PersonVmError('LEASE_LOST');
      return;
    }
    const currentVmId = row?.vmId ?? null;
    const currentDiskRetained = row ? row.diskRetained : null;
    if (
      currentVmId !== fence.initialVmId ||
      currentDiskRetained !== fence.initialDiskRetained
    )
      throw new PersonVmError('LEASE_LOST');
    if (
      (fence.mode === 'replace-purged' &&
        (row?.phase !== 'deleted' || row.diskRetained)) ||
      (fence.mode === 'restore-retained' &&
        (row?.phase !== 'deleted' || !row.diskRetained)) ||
      (fence.mode === 'create' &&
        row !== null &&
        !isUnfinishedPersonVmCreate(row)) ||
      (fence.mode === 'start' &&
        (!row || row.phase === 'deleted' || isUnfinishedPersonVmCreate(row)))
    )
      throw new PersonVmError('LEASE_LOST');
  }

  function needsUpgradeStop(row: NonNullable<VmRow>) {
    if (
      !row.instanceId ||
      !row.egressReceipt?.binding ||
      !input.vm.ownsEgressReceipt ||
      !input.vm.withPreviousGatewayFenced
    )
      return false;
    return !input.vm.ownsEgressReceipt(row.egressReceipt);
  }

  async function settleDeletedPredecessorHost(
    row: Pick<
      PersonVmBinding,
      'personId' | 'organizationId' | 'vmId' | 'leaseEpoch'
    >,
    signal: AbortSignal,
  ) {
    const host = await input.store.read(row.personId);
    if (
      !host ||
      host.key.personId !== row.personId ||
      host.key.organizationId !== row.organizationId ||
      host.key.leaseEpoch > row.leaseEpoch
    )
      return;
    const proof = await readPhysicalStop(host.key, signal, input.store);
    if (!proof) {
      if (
        host.phase !== 'stopped' ||
        (await input.store.hasUnfinishedWrites?.(host.key))
      )
        throw new PersonVmError('CLEANUP_INCOMPLETE');
      return;
    }
    await input.control.retireAfterPhysicalStop(proof.host, signal);
    if (!(await input.store.confirmStopped(proof)))
      throw new PersonVmError('LEASE_LOST');
  }

  async function startRuntime(
    context: RequestContext,
    signal: AbortSignal,
    assertAuthority: (
      signal: AbortSignal,
      transaction?: BusinessTransaction,
      deferCrashDenialAudit?: (record: () => Promise<void>) => void,
    ) => Promise<void>,
    retainedOnly?: true,
    attempt?: object,
  ) {
    let row = await input.vm.store.read(context.actor.id, signal);
    if (row && row.organizationId !== context.organizationId)
      throw new PersonVmError('AUTHORIZATION_DENIED');
    let fence = attempt ? openFences.get(attempt) : undefined;
    if (fence) {
      assertOpenAttemptFence(row, fence);
    } else if (!retainedOnly) {
      fence = captureOpenAttemptFence(row);
      if (attempt) openFences.set(attempt, fence);
    }
    const { restoreEgress, recoverDetachedVm } = input;
    if (
      row?.phase === 'running' &&
      row.instanceId &&
      row.egressReceipt &&
      !row.leaseOwner &&
      recoverDetachedVm
    ) {
      const binding = { ...row, instanceId: row.instanceId };
      const recover = () =>
        recoverDetachedVm(binding, context.requestId, signal, assertAuthority);
      const stopped = await (input.vm.diskPool
        ? input.vm.diskPool.inForeground(recover)
        : recover());
      if (stopped) {
        // The retained probe runs before the Workbench memory admission.
        // Let the ordinary cold path reserve a new epoch under the same fence.
        if (retainedOnly) return false;
        row = await input.vm.store.read(context.actor.id, signal);
        assertOpenAttemptFence(row, fence!);
        if (row?.phase !== 'stopped') throw new PersonVmError('LEASE_LOST');
      }
    }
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
    const activeFence = fence!;
    let startVmId: string | null = activeFence.createdVmId ?? row?.vmId ?? null;
    let startInstanceId: string | null = null;
    let startLeaseEpoch = activeFence.initialLeaseEpoch + 1;
    if (activeFence.createdVmId === null && activeFence.mode !== 'start') {
      signal.throwIfAborted();
      const deleted =
        activeFence.mode === 'replace-purged' ||
        activeFence.mode === 'restore-retained';
      const purged = activeFence.mode === 'replace-purged';
      if (deleted && row) {
        await settleDeletedPredecessorHost(
          {
            personId: row.personId ?? context.actor.id,
            organizationId: row.organizationId,
            vmId: row.vmId,
            leaseEpoch: row.leaseEpoch,
          },
          signal,
        );
      }
      const created = await runtime.service.create(context, signal, {
        vmId: purged ? null : activeFence.initialVmId,
        instanceId: null,
        leaseEpoch: activeFence.initialLeaseEpoch + 1,
        ...(purged && activeFence.initialVmId
          ? { replacesVmId: activeFence.initialVmId }
          : {}),
        ...(activeFence.mode === 'restore-retained'
          ? { restoreRetained: true as const }
          : {}),
        deletionFence: activeFence.deletionFence,
        assertAuthority,
      });
      startVmId = created?.vmId ?? null;
      activeFence.createdVmId = startVmId;
    } else if (
      activeFence.createdVmId === null &&
      row?.phase === 'running' &&
      !needsUpgradeStop(row)
    ) {
      startInstanceId = row.instanceId;
      startLeaseEpoch = activeFence.initialLeaseEpoch;
    }
    return runtime.service.start(context, signal, {
      vmId: startVmId,
      instanceId: startInstanceId,
      leaseEpoch: startLeaseEpoch,
      deletionFence: activeFence.deletionFence,
      assertAuthority,
    });
  }
  function startFirstAccount(
    context: RequestContext,
    signal: AbortSignal,
    retainedOnly?: true,
    attempt?: object,
  ) {
    const workspaceId = context.workspaceId;
    if (!workspaceId) throw new PersonVmError('AUTHORIZATION_DENIED');
    const assertFirst = async (
      active: AbortSignal,
      transaction?: BusinessTransaction,
    ) => {
      if (
        !(await isDEntryFirstEmployee(
          context,
          workspaceId,
          active,
          transaction,
          transaction ? { lock: false } : undefined,
        ))
      )
        throw new PersonVmError('AUTHORIZATION_DENIED');
    };
    return input.authority.withFirstAccount(context, signal, () =>
      startRuntime(context, signal, assertFirst, retainedOnly, attempt),
    );
  }
  function assertAccountSelection(
    context: RequestContext,
    identity: DEntryIdentity,
  ) {
    return async (
      active: AbortSignal,
      transaction?: BusinessTransaction,
      deferCrashDenialAudit?: (record: () => Promise<void>) => void,
    ) => {
      if (transaction)
        await assertDEntryCutoverAdmission(transaction, 'account', active);
      else await assertDEntryCutoverOpen('account', active);
      const fallbackAudits: (() => Promise<void>)[] = [];
      let current: DEntryIdentity;
      try {
        current = await requireDEntryNativeIdentity(
          context,
          {
            workspaceId: identity.workspaceId,
            employeeInstanceId: identity.employeeInstanceId,
            ...(identity.threadId && { threadId: identity.threadId }),
          },
          transaction
            ? {
                tx: transaction,
                deferDenialAudit:
                  deferCrashDenialAudit ??
                  ((record: () => Promise<void>) => {
                    if (
                      !PostgresPersonVmStore.deferAfterActiveLease(
                        context.actor.id,
                        record,
                      )
                    )
                      fallbackAudits.push(record);
                  }),
              }
            : undefined,
        );
      } finally {
        if (fallbackAudits.length) {
          const settled = await Promise.allSettled(
            fallbackAudits.map((record) => Promise.resolve().then(record)),
          );
          for (const outcome of settled) {
            if (outcome.status === 'rejected') {
              const reason: unknown = outcome.reason;
              console.error('[person-vm] deferred denial audit write failed', {
                personId: context.actor.id,
                errorName:
                  reason instanceof Error ? reason.name : typeof reason,
                errorCode:
                  reason && typeof reason === 'object' && 'code' in reason
                    ? String(reason.code)
                    : undefined,
              });
            }
          }
        }
      }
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
    withPresentationWrite: idle.withPresentationWrite,
    async admitAttempt(context, signal, attempt) {
      const row = await input.vm.store.read(context.actor.id, signal);
      if (row && row.organizationId !== context.organizationId)
        throw new PersonVmError('AUTHORIZATION_DENIED');
      openFences.set(attempt, captureOpenAttemptFence(row));
    },
    startFirstVm: (context, signal, attempt) =>
      startFirstAccount(context, signal, undefined, attempt),
    async resumeRunningVm(context, signal, identity, attempt) {
      if (!input.restoreEgress) return false;
      if (!identity)
        return (
          (await startFirstAccount(context, signal, true, attempt)) === true
        );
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
                attempt,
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
    async startVm(context, identity, signal, attempt) {
      const assertCurrentAccount = assertAccountSelection(context, identity);
      try {
        return await input.authority.withCurrentSelection(
          context,
          identity,
          signal,
          () =>
            startRuntime(
              context,
              signal,
              assertCurrentAccount,
              undefined,
              attempt,
            ),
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
      const attemptFence = attempt ? openFences.get(attempt) : undefined;
      const host = await input.store.read(identity.personId);
      if (
        !predecessor?.instanceId ||
        (attemptFence &&
          ((predecessor.prewarmDeletionFence ?? null) !==
            attemptFence.deletionFence ||
            predecessor.leaseEpoch !== attemptFence.initialLeaseEpoch ||
            predecessor.vmId !== attemptFence.initialVmId ||
            predecessor.diskRetained !== attemptFence.initialDiskRetained)) ||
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
        identity,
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
    observeUpgradeActivity: upgradeActivity.observe,
    sampleUpgradeActivity(host: DEntryAccountHostKey, signal: AbortSignal) {
      return sampleActiveAccountUpgrade(
        input.control,
        host,
        signal,
        input.scheduledHandoff,
      );
    },
    withUpgradeBrowserFence: idle.withUpgradeBrowserFence,
    async resumeBacklog(
      wake: Awaited<ReturnType<typeof readDEntryBacklogWakeBatch>>[number],
      signal: AbortSignal,
    ) {
      idle.assertUpgradeAdmissionOpen();
      const vm = await input.vm.store.read(wake.personId, signal);
      if (
        !vm ||
        vm.vmId !== wake.vmId ||
        vm.organizationId !== wake.organizationId ||
        vm.leaseEpoch !== Number(wake.leaseEpoch) ||
        !vm.diskRetained ||
        vm.leaseOwner ||
        (vm.phase !== 'stopped' && vm.phase !== 'cold')
      )
        return;
      const context = await readCurrentWorkspaceWriteContext(
        {
          requestId: randomUUID(),
          actor: { type: 'user', id: wake.personId },
          organizationId: wake.organizationId,
          workspaceId: wake.workspaceId,
          sessionId: wake.loginSessionId,
          authenticatedAt: new Date().toISOString(),
          memberships: [],
        },
        wake.workspaceId,
      );
      const identity = await requireDEntryNativeIdentity(context, {
        workspaceId: wake.workspaceId,
        employeeInstanceId: wake.employeeInstanceId,
        threadId: wake.threadId,
      });
      signal.throwIfAborted();
      idle.assertUpgradeAdmissionOpen();
      await input.authority.withCurrentSelection(
        context,
        identity,
        signal,
        () =>
          runtime.service.start(context, signal, {
            vmId: vm.vmId,
            instanceId: null,
            leaseEpoch: vm.leaseEpoch + 1,
            deletionFence: vm.prewarmDeletionFence ?? null,
            assertAuthority: assertAccountSelection(context, identity),
          }),
      );
    },
    publish() {
      if (closing || uninstall)
        throw Error('D_ENTRY_ACCOUNT_WORKBENCH_NOT_PUBLISHABLE');
      input.lifetime.throwIfAborted();
      uninstall = installDEntryAccountWorkbench({
        ...workbench,
        async prepare(...args) {
          // A 1012 reload can reach the old Worker during handoff. Let the
          // existing entry page retry instead of recording a failed start.
          idle.assertUpgradeAdmissionOpen();
          const prepared = await workbench.prepare!(...args);
          idle.assertUpgradeAdmissionOpen();
          return prepared;
        },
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
        if (
          !row ||
          (!sameDEntryAccountVm(row.key, binding) &&
            !(
              row.key.personId === binding.personId &&
              row.key.organizationId === binding.organizationId &&
              row.key.vmId === binding.vmId &&
              row.key.leaseEpoch < binding.leaseEpoch
            ))
        )
          return;
        const proof = await readPhysicalStop(row.key, signal, store);
        if (!proof) return;
        await input.control.retireAfterPhysicalStop(proof.host, signal);
        if (!(await store.confirmStopped(proof)))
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
