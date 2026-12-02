import { sameDEntryAccountVm, sameDEntryIdentity } from '@allrice/contracts';
import {
  DEntryAccountHostFenceError,
  assertDEntryCutoverAdmission,
  assertDEntryCutoverOpen,
  isDEntryFirstEmployee,
  requireDEntryNativeIdentity,
  type DEntryAccountHostStore,
} from '@allrice/database';
import {
  isUnfinishedPersonVmCreate,
  PersonVmError,
  type PersonVmBinding,
} from '@allrice/person-vm';
import { installDEntryAccountWorkbench } from '../d-entry/account-workbench-http.js';
import {
  createStageAAccountWorkbenchOwner,
  type OpenAccountNativeCarrier,
} from '../d-entry/account-workbench-owner.js';
import { createAccountScheduleRetirementOwner } from '../d-entry/business-schedule-retirement.js';
import {
  createStageAAccountPersonVm,
  type StageAAccountControlPort,
} from '../native-web/account-runtime.js';
import type { createProductionPersonVmProviders } from './production-providers.js';
import { createProductionAccountIdle } from './production-account-idle.js';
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
  store: DEntryAccountHostStore;
  control: StageAAccountControlPort;
  openCarrier: OpenAccountNativeCarrier;
  lifetime: AbortSignal;
  recover?: RuntimeOptions['recover'];
  restoreEgress?: RuntimeOptions['restoreEgress'];
  idle?: {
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
  const scheduleOwner = createAccountScheduleRetirementOwner({
    store: input.store,
    lifetime: input.lifetime,
    reportFailure: () =>
      console.warn('[person-vm] account schedule retirement unconfirmed'),
  });
  const report = (error: unknown) =>
    console.warn('[person-vm] account Host reconciliation unconfirmed', {
      code:
        error instanceof PersonVmError ? error.code : 'ACCOUNT_CONTROL_FAILED',
    });

  async function readPhysicalStop(
    host: Parameters<NonNullable<RuntimeOptions['readPhysicalStop']>>[0],
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const row = await input.vm.store.read(host.personId);
    signal.throwIfAborted();
    if (
      !row?.instanceId ||
      !sameDEntryAccountVm(host, { ...row, instanceId: row.instanceId }) ||
      !['stopped', 'cold'].includes(row.phase) ||
      !row.stoppedAt ||
      row.egressReceipt
    )
      return null;
    // PersonVmService only commits stopped after exact native status, owner
    // and egress cleanup, and detach have joined under the physical lease.
    return { kind: 'vm-stopped', host, receiptId: host.generation } as const;
  }

  const idle: ReturnType<typeof createProductionAccountIdle> | undefined =
    input.idle &&
    createProductionAccountIdle({
      native: input.control,
      account: input.store,
      store: input.vm.store,
      idleMs: input.idle.idleMs,
      sampleIntervalMs: input.idle.sampleIntervalMs,
      enabled: input.idle.enabled,
      leaseTtlMs: input.vm.leaseTtlMs,
      now: input.vm.now,
      service: () => runtime.service,
    });
  const runtime = createStageAAccountPersonVm(
    { ...input.vm, native, disk },
    {
      resolveLaunchProfile,
      memoryGuestPlan,
      accountStore: input.store,
      requireCutover: true,
      control: input.control,
      lifetime: input.lifetime,
      readPhysicalStop,
      withIdleFence: idle?.withIdleFence,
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
    context: Parameters<typeof runtime.service.start>[0],
    signal: AbortSignal,
    assertAuthority: (signal: AbortSignal) => Promise<void>,
  ) {
    const row = await input.vm.store.read(context.actor.id);
    if (row && row.organizationId !== context.organizationId)
      throw new PersonVmError('AUTHORIZATION_DENIED');
    const restoreEgress = input.restoreEgress;
    if (row?.phase === 'running' && row.instanceId && restoreEgress) {
      const binding = { ...row, instanceId: row.instanceId };
      const restore = () => restoreEgress(binding, signal);
      if (input.vm.diskPool) await input.vm.diskPool.inForeground(restore);
      else await restore();
      const activate = runtime.runtime.afterAccountPhysicalStart;
      if (
        activate &&
        row.egressReceipt &&
        row.nativeCreated &&
        row.diskRetained &&
        !row.leaseOwner
      ) {
        const host = await input.store.read(binding.personId);
        if (
          host?.jobId &&
          (host.phase === 'running' || host.phase === 'starting') &&
          sameDEntryAccountVm(host.key, binding)
        ) {
          // A live physical VM with a recorded A3 job is already past the
          // physical start boundary. Reuse the supervisor, including the
          // period before retained adoption has registered a local carrier.
          const check = async (active: AbortSignal) => {
            await assertAuthority(active);
            await runtime.service.assertCurrentBinding(
              context,
              binding,
              active,
            );
          };
          try {
            await check(signal);
            await activate(binding, check, signal, context);
            await check(signal);
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof DEntryAccountHostFenceError) {
              const current = await input.vm.store.read(binding.personId);
              signal.throwIfAborted();
              if (
                current?.instanceId &&
                current.phase === 'running' &&
                current.diskRetained &&
                current.leaseOwner &&
                current.leaseExpiresAt &&
                Date.parse(current.leaseExpiresAt) >
                  (input.vm.now?.().getTime() ?? Date.now()) &&
                sameDEntryAccountVm(binding, {
                  ...current,
                  instanceId: current.instanceId,
                })
              )
                throw new PersonVmError('LEASE_CONFLICT', { cause: error });
            }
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
          return;
        }
      }
    }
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
  const workbench = createStageAAccountWorkbenchOwner({
    runtime,
    openCarrier: input.openCarrier,
    lifetime: input.lifetime,
    async startFirstVm(context, signal) {
      const workspaceId = context.workspaceId;
      if (!workspaceId) throw new PersonVmError('AUTHORIZATION_DENIED');
      const assertFirst = async (active: AbortSignal) => {
        if (!(await isDEntryFirstEmployee(context, workspaceId, active)))
          throw new PersonVmError('AUTHORIZATION_DENIED');
      };
      return input.authority.withFirstAccount(context, signal, () =>
        startRuntime(context, signal, assertFirst),
      );
    },
    async startVm(context, identity, signal) {
      async function assertCurrentAccount(active: AbortSignal) {
        await assertDEntryCutoverOpen('account');
        const current = await requireDEntryNativeIdentity(context, {
          workspaceId: identity.workspaceId,
          employeeInstanceId: identity.employeeInstanceId,
          threadId: identity.threadId,
        });
        if (!sameDEntryIdentity(current, identity))
          throw new PersonVmError('AUTHORIZATION_DENIED');
        active.throwIfAborted();
      }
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
      const predecessor = await input.vm.store.read(identity.personId);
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
    stoppingIdle: () => idle?.stopping() ?? false,
    publish() {
      if (closing || uninstall)
        throw Error('D_ENTRY_ACCOUNT_WORKBENCH_NOT_PUBLISHABLE');
      input.lifetime.throwIfAborted();
      uninstall = installDEntryAccountWorkbench(workbench);
    },
    watch(personId: string) {
      // The runtime owns and joins the actual observation task at close.
      void runtime.watchAccount(personId, report).catch(report);
    },
    async confirmPhysicalStop(binding: PersonVmBinding, signal: AbortSignal) {
      idle?.forget(binding.personId);
      const row = await input.store.read(binding.personId);
      if (!row || !sameDEntryAccountVm(row.key, binding)) return;
      const proof = await readPhysicalStop(row.key, signal);
      if (
        proof &&
        !(await input.store.confirmStopped({
          ...proof,
          receiptId: row.stopId ?? proof.receiptId,
        }))
      )
        throw Error('D_ENTRY_ACCOUNT_PHYSICAL_STOP_CHANGED');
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
