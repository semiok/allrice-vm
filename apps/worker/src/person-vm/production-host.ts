import { isDeepStrictEqual } from 'node:util';
import { deploymentProfile } from '@allrice/contracts/deployment';
import {
  createStoppedThreadJournalReader,
  createThreadTrajectorySource,
} from '../thread-diagnostics/source.js';
import type { ThreadTrajectorySourcePort } from '../thread-diagnostics/http.js';
import {
  recordThreadDiagnostic,
  threadDiagnosticScope,
} from '@allrice/database/thread-diagnostics';
import {
  createAccountUpgradeMaintenance,
  reclaimStoppedAccountPermits,
  type UpgradeMaintenanceRequest,
} from './host-lifecycle/account-upgrade-maintenance.js';
import {
  accountUpgradeAdmission,
  readAccountUpgradeBatch,
} from './host-lifecycle/account-upgrade-drain.js';
import { waitForPromptFact } from '../native-web/prompt-observation.js';
import { randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import type {
  ApplicationBuiltinModulesProjection,
  RequestContext,
} from '@allrice/contracts';
import {
  createProductionNativeMemorySource,
  selectNativeMemoryConfiguration,
  type ProductionNativeMemorySource,
} from './production-native-memory.js';
import {
  confirmDEntryEmployeeArchive,
  createDedicatedDatabase,
  createDEntryAccountHostStore,
  createDEntryAuthorityFeed,
  dEntryRuntimeArtifactFromVerifiedGuest,
  createPostgresPersonVmScheduledWakeStore,
  productionAdmissionOpen,
  PERSON_VM_RELEASE_WAKE_RESERVE_MS,
  getDatabase,
  observePersonVmAdmissionLock,
  openDatabaseNotifications,
  projectPersonVmAdmissionBinding,
  readApplicationBuiltinModules,
  readContentPrincipal,
  readDEntryBacklogWakeBatch,
  readPersonNativeWebRosterInTransaction,
  readPersonVmDiskPreparationForegroundBusy,
  readPersonVmDiskPreparationRoster,
  readPersonVmDiskPreparationTarget,
  readPersonVmEmployeeInstructions,
  readCompletePersonVmWakeRoster,
  readCurrentPersonVmWakeRoster,
  requireCurrentPlatformAdmin,
  runDEntryCutoverWrite,
  subscribeDEntryEmployeeArchive,
  watchPersonVmEntryAdmission,
  withBoundedPersonVmWakeAuthorityRead,
  withAccountHostSnapshot,
  withOwnedPersonVmAuthorityTransaction,
} from '@allrice/database';
import {
  createModelGateway,
  createDshGatewayProvider,
  createPostgresModelGatewayStore,
  type ModelCallBinding,
  type ModelGatewayAuthority,
  type ModelGatewayPort,
  type GatewayProvider,
  type DshGatewayStreamScope,
} from '@allrice/model-gateway';
import {
  createEgressGateway,
  createPublicHttpsTransport,
  type EgressAuthority,
  EgressPrepareRollbackError,
  type EgressPolicy,
  type ManagedHostService,
} from '@allrice/egress-gateway';
import {
  createLinkedAbortSignal,
  withLinkedAbortSignal,
  PersonVmError,
  PersonVmUpgradeBlocked,
  PersonVmDiskPool,
  PersonVmService,
  PostgresPersonVmStore,
  sameVmBinding,
  type PersonVmBinding,
  type PersonVmEgressPort,
  type PersonVmEgressReceipt,
  type PersonVmLaunchProfile,
  type PersonVmNativeActivityPort,
  type PersonVmIdleStopSource,
  type PersonVmGuestLaunchDispatch,
  type PersonVmAdmissionSubscription,
  type PersonVmRuntimePort,
  type PersonVmScheduledIdleAuthority,
  type PersonVmWebRoster,
  type PlatformVmDeletionRequest,
  type PlatformVmDeletionResult,
} from '@allrice/person-vm';
import type { VmStartupMemoryWait } from '../memory-gate.js';
import { installAssignedDEntryNativeRuntime } from '../business-runtime/native-prewarm.js';
import {
  primeWorkerEmployeeWebRelease,
  readReleasedGuestProfile,
  readWorkerEmployeeWebSeal,
} from '../d-entry/released-profile.js';
import {
  createAssignedNativeWebStartup,
  personNativeWebRoster,
} from '../native-web/composition.js';
import { dEntryNativePublicUrl } from '../native-web/launch.js';
import { renderEmployeeInstructions } from '../native-web/employee-instructions.js';
import { createProductionAccountCarrier } from '../native-web/production-account-carrier.js';
import { createProductionStageAAccountControl } from '../native-web/production-account-control.js';
import {
  createModelStreamService,
  type ResolveManagedStream,
} from './native-model-turn/managed-stream.js';
import { createProductionAccountWorkbench } from './production-account-workbench.js';
import type { BusinessTransaction } from './production-dentry-business.js';
import {
  stopAccountForUpgrade,
  withAccountUpgradeAuthority,
} from './host-lifecycle/account-upgrade-drain.js';
import {
  createAccountUpgradeReaders,
  withAccountUpgradeDatabase,
} from './host-lifecycle/account-upgrade-read.js';
import {
  AccountUpgradeVmStore,
  createAccountUpgradeLeaseFence,
  isAccountUpgradeStop,
  openAccountPhysicalSql,
  reconcileAccountUpgradeReceipts,
  trackAccountUpgradeStop,
} from './host-lifecycle/account-upgrade-receipt.js';
import type {
  ProductionAccountControlService,
  ProductionAccountModelOwner,
} from './production-account-model.js';
import {
  authorizeProductionPersonVmDeletion,
  createProductionPersonVmAuthority,
} from './production-authority.js';
import {
  ProductionAccountDiskPoolPauseFailed,
  startProductionAccountDiskPoolRefill,
  startProductionDiskPreprovision,
} from './production-disk-preprovision.js';
import {
  createProductionCurrentPrewarm,
  createProductionStoppedEntryReconciliation,
} from './production-prewarm.js';
import {
  accountGatewayReceipt,
  createAccountCrashRecovery,
} from './host-lifecycle/account-crash-recovery.js';
import {
  assertNoPreviousWorker,
  withPreviousGatewayFenced,
} from './production-upgrade-fence.js';
import { createProductionPersonVmProviders } from './production-providers.js';
import { ProductionHostConfigurationUnavailable } from './production-config.js';
import { assertProductionHostMemoryCapacity } from './production-launch-profile.js';
import { ProductionPersonVmArtifactsUnavailable } from './production-artifacts.js';
import {
  createProductionScheduledWake,
  createProductionRetainedWake,
  createProductionScheduledWakeSource,
  type PersonVmWakePreparation,
  type ProductionScheduledWakeSource,
} from './production-scheduled-wake.js';
import {
  DEFAULT_IDLE_SAMPLE_INTERVAL_MS,
  getIdleScheduleGuardMs,
  IDLE_RECONCILE_TIMEOUT_MS,
} from './production-native-activity.js';
import type { PrepareStopWithWakeResult } from './scheduled-wake.js';
import { createProductionEmployeeRuntime } from './production-employee-runtime.js';

type Providers = Awaited<ReturnType<typeof createProductionPersonVmProviders>>;
type Startup = ReturnType<typeof createAssignedNativeWebStartup>;
type Admission = ReturnType<PersonVmService['createAdmissionHost']>;
type Current = ReturnType<typeof createProductionPersonVmAuthority>;

export class ProductionPersonVmHostUnavailable extends Error {
  constructor(
    readonly code:
      | 'HOST_SOURCES_UNAVAILABLE'
      | 'HOST_CONFIGURATION_UNAVAILABLE'
      | 'PERSON_VM_ARTIFACTS_UNAVAILABLE'
      | 'HOST_CLOSED'
      | 'MODEL_RECOVERY_UNAVAILABLE',
  ) {
    super(code);
    this.name = 'ProductionPersonVmHostUnavailable';
  }
}

/** Internal production owners, never a parsed DTO or browser-installed port.
 * bind is inert: it must not create/start a VM or enter a business operation,
 * and must roll back its own failed construction. On success this composition
 * owns each close, including actual model/observation transports and callbacks.
 * First-start facts must come from the valid native bootstrap scope, never
 * running-only resolve/assertCurrentBinding self-certification during readiness.
 * No producer is implemented by accepting an object of this shape. */
export type ProductionPersonVmHostSources = Readonly<{
  bind(input: {
    vm: PersonVmService;
    startup: Startup;
    account?: ProductionAccountModelOwner & {
      controlService: ProductionAccountControlService;
      mcpControlService?: ProductionAccountControlService;
    };
    admission: Admission;
    providers: Providers;
    current: Current;
    lifetime: AbortSignal;
    modelOwnerId: string;
    nativeExecutionBuild: ApplicationBuiltinModulesProjection['applicationBuild'];
    nativeMemory?: ReturnType<typeof selectNativeMemoryConfiguration>;
    reserveNativeModelCall(
      call: ModelCallBinding,
      transaction?: BusinessTransaction,
    ): Promise<void>;
    issueReference<T>(
      call: ModelCallBinding,
      signal: AbortSignal,
      issue: (active: AbortSignal) => Promise<T>,
    ): Promise<T>;
  }): Promise<{
    runtime: Pick<PersonVmRuntimePort, 'readiness' | 'activity'> & {
      /** Fence observations and join their actual work/subscriptions. */
      close(): Promise<void>;
    };
    nativeActivity?: PersonVmNativeActivityPort;
    scheduledWake?: ProductionScheduledWakeSource;
    egress: {
      authority: EgressAuthority;
      policy: EgressPolicy;
      services?: readonly ManagedHostService[];
      /** Register the exact private request context used by the model route
       * before EgressAuthority.allow receives it with the same signal. */
      bindModelCall?(call: ModelCallBinding, signal: AbortSignal): void;
      /** Host upstream transport/credentials stay owned by sources. */
      close(): Promise<void>;
    };
    model: {
      authority: ModelGatewayAuthority;
      llm: Parameters<typeof createDshGatewayProvider>[0];
      route: Parameters<typeof createDshGatewayProvider>[1];
      scopeStream?: DshGatewayStreamScope;
      selectProvider?(binding: ModelCallBinding): GatewayProvider;
      closeTransport?(): Promise<void>;
      confirmTransportStopped?(
        ownerId: string,
        signal: AbortSignal,
      ): Promise<string>;
      readMemoryIndex?(
        call: ModelCallBinding,
        signal: AbortSignal,
        phase: 'seal' | 'dispatch',
      ): Promise<string | undefined>;
      withMemoryIndex?: Parameters<
        typeof createModelGateway
      >[0]['withTrustedContext'];
      prepareReferences?: Parameters<
        typeof createModelGateway
      >[0]['prepareReferences'];
      transport?: Readonly<{
        fetchOwned: NonNullable<GatewayProvider['fetchOwned']>;
        beforeDispatch?: GatewayProvider['assertDispatchCurrent'];
        close(): Promise<void>;
        stoppedEvidence(ownerId: string, signal: AbortSignal): Promise<string>;
      }>;
      /** Resolve the current trusted native call. Host request metadata may
       * be used to find a registration; it cannot authorize that registration. */
      resolveCall(
        headers: Readonly<IncomingHttpHeaders>,
        binding: PersonVmBinding,
        signal: AbortSignal,
      ): Promise<ModelCallBinding>;
      resolveManaged?: ResolveManagedStream;
      redeemManaged?(
        call: ModelCallBinding,
        signal: AbortSignal,
      ): Promise<void>;
    };
  }>;
}>;
type BoundSources = Awaited<ReturnType<ProductionPersonVmHostSources['bind']>>;

const UPGRADE_HANDOFF_MS = 30_000;
const UPGRADE_WAIT_MS = 120_000;
const ACTIVE_TASK_WAIT_MS = 30_000;
type UpgradeDrainReceipt = Readonly<{
  stopped: number;
  expiresAt: string;
  wake?: { count: number; digest: string };
}>;

export interface ProductionPersonVmHost {
  readonly threadTrajectory?: ThreadTrajectorySourcePort;
  readonly upgradeDrainTimeoutMs?: number;
  isUpgradeQuiescing?(): boolean;
  upgradeMaintenance?: ReturnType<typeof createAccountUpgradeMaintenance>;
  resolveLaunchProfile(organizationId: string): PersonVmLaunchProfile;
  recoveryState(): 'host-ready' | 'wake-ready' | 'drain-required';
  wakeReadyForMs(): number;
  prepareStopWithWake(
    request: PersonVmWakePreparation,
    signal: AbortSignal,
  ): Promise<PrepareStopWithWakeResult>;
  deletePersonVm(
    context: RequestContext,
    request: PlatformVmDeletionRequest,
    signal: AbortSignal,
  ): Promise<PlatformVmDeletionResult>;
  assertWorkerShutdownSafe(
    signal: AbortSignal,
    drainExpiresAt?: string,
  ): Promise<void>;
  drainForUpgrade(
    context: RequestContext,
    signal: AbortSignal,
    onAuthorized?: () => void,
  ): Promise<UpgradeDrainReceipt>;
  close(): Promise<void>;
  modelOwnerMaintenancePending(): boolean;
  /** Trusted in-process maintenance only. The model authority verifies the
   * operator and independent proof of stopping this exact owner. */
  recoverModelOwner(
    context: RequestContext,
    signal: AbortSignal,
  ): Promise<number>;
}

/** Real inert construction and narrow-port installation. Required authorities
 * must already have formal producers; missing ones leave ALL ports uninstalled.
 * This does not start a VM, create an execution or acquire a business permit. */
export function createProductionPersonVmHost(input: {
  lifetime: AbortSignal;
  sources?: ProductionPersonVmHostSources;
  nativeMemory?: ProductionNativeMemorySource;
  workerUpgradeActive?(): boolean;
  admissionOpen?(): boolean;
  account?: {
    accountWebSearchEnabled?(): boolean;
    finalizedJournalHighWater?: number | (() => number | undefined);
    waitForStartupMemory?: VmStartupMemoryWait;
    prepareGuestModelAdapter: Parameters<
      typeof createProductionStageAAccountControl
    >[0]['prepareGuestModelAdapter'];
  };
}): Promise<ProductionPersonVmHost> {
  if (!input.sources)
    return Promise.reject(
      new ProductionPersonVmHostUnavailable('HOST_SOURCES_UNAVAILABLE'),
    );
  const sources = input.sources;
  const admissionOpen = input.admissionOpen ?? productionAdmissionOpen;
  const configuredMemory =
    input.nativeMemory &&
    Object.freeze({
      toolVersions: Object.freeze({ ...input.nativeMemory.toolVersions }),
      tools: input.nativeMemory.tools,
      publication: Object.freeze({
        root: input.nativeMemory.publication.root.bind(
          input.nativeMemory.publication,
        ),
        call: input.nativeMemory.publication.call.bind(
          input.nativeMemory.publication,
        ),
        dispatchRoot: input.nativeMemory.publication.dispatchRoot?.bind(
          input.nativeMemory.publication,
        ),
      }),
    });
  if (
    configuredMemory &&
    [
      configuredMemory.toolVersions.memory_read,
      configuredMemory.toolVersions.memory_remember,
    ].some((value) => typeof value !== 'string' || !value || value.length > 256)
  )
    return Promise.reject(
      new ProductionPersonVmHostUnavailable('HOST_SOURCES_UNAVAILABLE'),
    );
  const stopped = new AbortController();
  const lifetime = AbortSignal.any([input.lifetime, stopped.signal]);
  let finishConstruction: () => void = () => {
    throw Error('PERSON_VM_HOST_CONSTRUCTION_NOT_INITIALIZED');
  };
  const prepared = new Promise<void>((resolve) => {
    finishConstruction = resolve;
  });
  const pending = new Set<Promise<unknown>>();
  const receipts = new Set<PersonVmEgressReceipt>();
  const retiredReceipts = new Map<string, PersonVmEgressReceipt>();
  const ownedVms = new Map<
    string,
    {
      binding: PersonVmBinding;
      stopNative: boolean;
      idleContext?: RequestContext;
      scheduledIdleRoster?: PersonVmWebRoster;
      idleAccessOrder?: number;
    }
  >();
  let personVm: PersonVmService | undefined;
  let accountWorkbench:
    ReturnType<typeof createProductionAccountWorkbench> | undefined;
  let accountControl:
    ReturnType<typeof createProductionStageAAccountControl> | undefined;
  let diskPreprovision:
    ReturnType<typeof startProductionDiskPreprovision> | undefined;
  let accountDiskPool:
    ReturnType<typeof startProductionAccountDiskPoolRefill> | undefined;
  let diskPoolOwner: PersonVmDiskPool | undefined;
  let gracefulStop = false;
  let pauseIdle = false;
  const inspectingIdle = new Set<string>();
  let upgradeDraining = false;
  let shutdownChecking = false;
  let upgradeMaintenancePending = false;
  let upgradeDrained: UpgradeDrainReceipt | undefined;
  let upgradeShutdownRequiresReceipt = false;
  let upgradeHandoff: ReturnType<typeof setTimeout> | undefined;
  let resumeAccountClaims: (() => void) | undefined;
  const nativeSubscriptions = new Set<PersonVmAdmissionSubscription>();
  const uncertainPreparation = new Map<
    PersonVmBinding,
    EgressPrepareRollbackError
  >();
  const independentCloseFailures: unknown[] = [];
  // These owners can finish after the exact physical stop or egress join
  // becomes observable. Success removes only that stage's obligation.
  const pendingOwnerCloses = new Map<string, () => Promise<unknown>>();
  const modelOwnerId = randomUUID();
  let modelRecovery: { releasedAttempts: number } | undefined;
  let recovering = false;
  let recoveredClose: { error: AggregateError | null } | undefined;
  let providers: Providers | undefined,
    current: Current | undefined,
    startup: Startup | undefined,
    bound: BoundSources | undefined,
    gateway: ReturnType<typeof createEgressGateway> | undefined,
    model: ModelGatewayPort | undefined,
    modelCapacityNotifications:
      ReturnType<typeof openDatabaseNotifications> | undefined,
    scheduledWake: ReturnType<typeof createProductionScheduledWake> | undefined,
    installed:
      ReturnType<typeof installAssignedDEntryNativeRuntime> | undefined,
    closing: Promise<void> | undefined;
  function requireGateway() {
    if (!gateway) throw new PersonVmError('EGRESS_UNAVAILABLE');
    return gateway;
  }
  function requireStartup() {
    if (!startup) throw new PersonVmError('RUNTIME_NOT_READY');
    return startup;
  }
  function requireRuntime() {
    if (!bound) throw new PersonVmError('RUNTIME_NOT_READY');
    return bound.runtime;
  }
  function own<T>(work: () => Promise<T>) {
    const operation = Promise.resolve().then(work);
    pending.add(operation);
    void operation.then(
      () => pending.delete(operation),
      () => pending.delete(operation),
    );
    return operation;
  }
  async function currentWork<T>(
    signal: AbortSignal,
    work: (signal: AbortSignal) => Promise<T>,
  ) {
    using activeLink = createLinkedAbortSignal([signal, lifetime]);
    const active = activeLink.signal;
    active.throwIfAborted();
    const result = await Promise.resolve()
      .then(() => {
        active.throwIfAborted();
        return work(active);
      })
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
    if ('error' in result) {
      if (active.aborted && !Object.is(result.error, active.reason))
        throw new AggregateError(
          [result.error, active.reason],
          'PERSON_VM_HOST_OPERATION_FAILED',
        );
      throw result.error;
    }
    active.throwIfAborted();
    return result.value;
  }
  function ownsRunningBinding(binding: PersonVmBinding) {
    const retired = retiredReceipts.get(binding.personId);
    return (
      Boolean(retired && sameVmBinding(retired.binding, binding)) ||
      [...receipts].some((receipt) => sameVmBinding(receipt.binding, binding))
    );
  }
  function sameReceipt(
    left: PersonVmEgressReceipt,
    right: PersonVmEgressReceipt,
  ) {
    return (
      left.bindingId === right.bindingId &&
      sameVmBinding(left.binding, right.binding) &&
      left.gatewayPorts.length === right.gatewayPorts.length &&
      left.gatewayPorts.every(
        (port, index) => port === right.gatewayPorts[index],
      )
    );
  }
  const egress: PersonVmEgressPort = {
    prepare(binding, preparation, signal) {
      return own(async () => {
        using activeLink = createLinkedAbortSignal([signal, lifetime]);
        const active = activeLink.signal;
        active.throwIfAborted();
        const gateway = requireGateway();
        const receipt = await gateway
          .prepare(binding, preparation, active)
          .catch((error: unknown) => {
            if (error instanceof EgressPrepareRollbackError)
              uncertainPreparation.set(binding, error);
            throw error;
          });
        // A late receipt still belongs to the service cleanup. Hand it back
        // so the service can join egress before detaching its exact mount.
        receipts.add(receipt);
        return receipt;
      });
    },
    assertActive(receipt, signal) {
      return own(async () => {
        using activeLink = createLinkedAbortSignal([signal, lifetime]);
        const active = activeLink.signal;
        active.throwIfAborted();
        await requireGateway().assertActive(receipt, active);
        active.throwIfAborted();
      });
    },
    revoke(receipt, reason, signal) {
      // Genuine service failure cleanup has its own non-aborted cleanup scope.
      // Host shutdown must not make that existing cleanup impossible.
      return own(async () => {
        await requireGateway().revoke(receipt, reason, signal);
        // The service freezes fresh copies before saving and cleanup. Remove
        // only this exact value after actual revoke succeeds, never a new epoch.
        for (const retained of receipts) {
          if (!sameReceipt(retained, receipt)) continue;
          receipts.delete(retained);
          retiredReceipts.set(retained.binding.personId, retained);
        }
      });
    },
  };
  async function collectFailures(tasks: (() => Promise<unknown>)[]) {
    const results = await Promise.allSettled(
      tasks.map((task) => Promise.resolve().then(task)),
    );
    return results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
  }
  function retireReceipts() {
    if (!gateway || !providers) return Promise.resolve([]);
    const cleanup = AbortSignal.timeout(
      providers.configuration.lifecycle.cleanupTimeoutMs,
    );
    return collectFailures(
      [...receipts].map(
        (receipt) => () => egress.revoke(receipt, 'failure', cleanup),
      ),
    );
  }
  function hasUnconfirmedPreparation(binding: PersonVmBinding) {
    return [...uncertainPreparation.keys()].some((pending) =>
      sameVmBinding(pending, binding),
    );
  }
  async function retireFailedPreparations() {
    if (!uncertainPreparation.size || !providers) return [];
    const signal = AbortSignal.timeout(
      providers.configuration.lifecycle.cleanupTimeoutMs,
    );
    return collectFailures(
      [...uncertainPreparation.keys()].map((binding) => async () => {
        await requireGateway().retireFailedPrepare(binding, signal);
        uncertainPreparation.delete(binding);
        // The unpublished prepare never reached native create/start. Retain
        // only the obligation to reconcile its mount and exact local owners.
        const vm = ownedVms.get(binding.personId);
        if (vm && sameVmBinding(vm.binding, binding)) vm.stopNative = false;
      }),
    );
  }
  async function settleSupersededBinding(
    binding: PersonVmBinding,
    signal: AbortSignal,
  ) {
    for (const receipt of receipts)
      if (sameVmBinding(receipt.binding, binding))
        await egress.revoke(receipt, 'failure', signal);
    signal.throwIfAborted();
    if (
      hasUnconfirmedPreparation(binding) ||
      requireStartup().hasLocalOwner(binding)
    )
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    const retired = retiredReceipts.get(binding.personId);
    if (retired && sameVmBinding(retired.binding, binding))
      retiredReceipts.delete(binding.personId);
  }
  async function stopOwnedVms({ deferUnconfirmedEgress = false } = {}) {
    const vm = personVm;
    if (!vm || !providers) return [];
    const timeout = providers.configuration.lifecycle.cleanupTimeoutMs;
    const mountFailures = await collectFailures([
      () => vm.settleRetainedStartupMounts(AbortSignal.timeout(timeout)),
    ]);
    const targets = [...ownedVms.values()].filter(
      ({ binding }) =>
        !deferUnconfirmedEgress || !hasUnconfirmedPreparation(binding),
    );
    const vmFailures = await collectFailures(
      targets.map((target) => async () => {
        const { binding, stopNative } = target;
        await vm.shutdownOwned(binding, gracefulStop ? false : stopNative);
        if (ownedVms.get(binding.personId) === target)
          ownedVms.delete(binding.personId);
      }),
    );
    return [...mountFailures, ...vmFailures];
  }
  async function joinPendingOwnerCloses(includeSource = false) {
    const failures: unknown[] = [];
    for (const [stage, closeOwner] of pendingOwnerCloses) {
      if (stage === 'source_egress' && !includeSource) continue;
      try {
        await closeOwner();
        pendingOwnerCloses.delete(stage);
      } catch (error) {
        failures.push(error);
      }
    }
    return failures;
  }
  function close(): Promise<void> {
    clearTimeout(upgradeHandoff);
    if (recoveredClose)
      return recoveredClose.error
        ? Promise.reject(recoveredClose.error)
        : Promise.resolve();
    if (closing) return closing;
    closing = Promise.resolve().then(async () => {
      // Construction may be held in real I/O. Join it before taking the owner
      // snapshot; a late returned source must never escape rollback.
      await prepared;
      const failedStages: string[] = [];
      async function settle(stage: string, tasks: (() => Promise<unknown>)[]) {
        const failures = await collectFailures(tasks);
        if (failures.length) failedStages.push(stage);
        independentCloseFailures.push(...failures);
      }
      // Each close fences its own ingress synchronously and joins owned work.
      diskPoolOwner?.close();
      const installation = installed,
        preparation = accountDiskPool ?? diskPreprovision,
        authorityOwner = current,
        startupOwner = startup,
        sourceOwner = bound;
      if (scheduledWake) await settle('scheduled_wake', [scheduledWake.close]);
      await settle('host_sources', [
        ...(installation ? [() => installation.close()] : []),
        ...(accountWorkbench
          ? [
              async () => {
                await accountWorkbench!.close();
                resumeAccountClaims?.();
                resumeAccountClaims = undefined;
              },
            ]
          : []),
        ...(preparation ? [() => preparation.close()] : []),
        ...(authorityOwner ? [() => authorityOwner.close()] : []),
        ...(sourceOwner ? [() => sourceOwner.runtime.close()] : []),
        ...[...nativeSubscriptions].map(
          (subscription) => () => subscription.close(),
        ),
      ]);
      while (pending.size) await Promise.allSettled([...pending]);
      await settle(
        'native_subscriptions',
        [...nativeSubscriptions].map(
          (subscription) => () => subscription.close(),
        ),
      );
      let vmFailures = await stopOwnedVms();
      let receiptFailures = await retireReceipts();
      // Guest stop cannot prove upstream HTTP closure. Keep the ledger
      // fence until the exact dedicated dispatcher supplies its own proof.
      const modelOwner = model;
      let modelFailures = modelOwner
        ? await collectFailures([() => modelOwner.close()])
        : [];
      if (modelCapacityNotifications)
        await settle('model_capacity_listener', [
          modelCapacityNotifications.close,
        ]);
      const closeTransport =
        sourceOwner?.model.closeTransport ??
        sourceOwner?.model.transport?.close;
      if (closeTransport) await settle('model_transport', [closeTransport]);
      if (closeTransport && modelOwner?.reconcileClosedOwner && providers) {
        const cleanup = AbortSignal.timeout(
          providers.configuration.lifecycle.cleanupTimeoutMs,
        );
        const failures = await collectFailures([
          () => modelOwner.reconcileClosedOwner!(cleanup),
        ]);
        if (failures.length) modelFailures.push(...failures);
        else {
          modelFailures = [];
          if (vmFailures.length || receiptFailures.length) {
            // A proven stopped dispatcher can release a receipt that was
            // blocked by the previously unresolved ledger.
            vmFailures = await stopOwnedVms();
            receiptFailures = await retireReceipts();
          }
        }
      }
      // The lifetime drain may have started before an exact stop. Verify the
      // remaining owners after every stop/receipt retry has joined.
      if (startupOwner)
        pendingOwnerCloses.set('native_startup', () => startupOwner.close());
      const guestOwner = accountControl;
      if (guestOwner)
        pendingOwnerCloses.set('account_guest_control', () =>
          guestOwner.close(),
        );
      const providerOwner = providers;
      if (providerOwner)
        pendingOwnerCloses.set('egress_installation', () =>
          providerOwner.egressInstallation.close(),
        );
      const ownerFailures = await joinPendingOwnerCloses();
      // Source egress stays available while a VM or an exact receipt is
      // retained. A failed source close is also retried by maintenance.
      const retryable = [
        ...ownerFailures,
        ...uncertainPreparation.values(),
        ...vmFailures,
        ...receiptFailures,
        ...modelFailures,
      ];
      if (sourceOwner) {
        pendingOwnerCloses.set('source_egress', () =>
          sourceOwner.egress.close(),
        );
        if (!retryable.length)
          retryable.push(...(await joinPendingOwnerCloses(true)));
      }
      if (retryable.length) modelRecovery = { releasedAttempts: 0 };
      input.lifetime.removeEventListener('abort', aborted);
      const errors = [...independentCloseFailures, ...retryable];
      if (errors.length) {
        // Report only internal stage names. Provider errors can contain
        // connection details and belong to the local recovery owner.
        console.error('[person-vm] Host close unconfirmed', {
          failedStages: [
            ...failedStages,
            ...(uncertainPreparation.size ? ['egress_preparation'] : []),
            ...pendingOwnerCloses.keys(),
            ...(vmFailures.length ? ['vm_readback'] : []),
            ...(receiptFailures.length ? ['egress_receipts'] : []),
            ...(modelFailures.length ? ['model_gateway'] : []),
          ],
        });
        throw new AggregateError(errors, 'PERSON_VM_HOST_CLOSE_INCOMPLETE');
      }
    });
    stopped.abort(new ProductionPersonVmHostUnavailable('HOST_CLOSED'));
    return closing;
  }
  const aborted = () => {
    void close().catch(() => {});
  };
  async function recoverModelOwner(
    context: RequestContext,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const originalClose = closing;
    const modelOwner = model;
    const sourceOwner = bound;
    if (!originalClose || !modelOwner || !sourceOwner || recovering)
      throw new ProductionPersonVmHostUnavailable('MODEL_RECOVERY_UNAVAILABLE');
    // Set synchronously: a concurrent request cannot borrow this operator's
    // credential check or trigger a second provider close.
    recovering = true;
    try {
      await originalClose.catch(() => {});
      signal.throwIfAborted();
      const recovery = modelRecovery;
      if (!recovery)
        throw new ProductionPersonVmHostUnavailable(
          'MODEL_RECOVERY_UNAVAILABLE',
        );
      recovery.releasedAttempts += await modelOwner.reconcileOwner(
        context,
        modelOwnerId,
        signal,
      );
      const modelFailures = await collectFailures([() => modelOwner.close()]);
      // Once the stop proof has been accepted, join cleanup even if the
      // maintenance request disconnects or the Worker lifetime has ended.
      const prepareFailures = await retireFailedPreparations();
      const vmFailures = await stopOwnedVms({ deferUnconfirmedEgress: true });
      const receiptFailures = await retireReceipts();
      const retryable = [
        ...uncertainPreparation.values(),
        ...prepareFailures,
        ...vmFailures,
        ...receiptFailures,
        ...modelFailures,
      ];
      // Source egress still owns infrastructure needed by a failed VM or
      // receipt. Join the other pending owners before releasing that source.
      retryable.push(...(await joinPendingOwnerCloses()));
      if (!retryable.length)
        retryable.push(...(await joinPendingOwnerCloses(true)));
      if (!retryable.length) modelRecovery = undefined;
      const errors = [...independentCloseFailures, ...retryable];
      const error = errors.length
        ? new AggregateError(errors, 'PERSON_VM_HOST_CLOSE_INCOMPLETE')
        : null;
      recoveredClose = { error };
      if (error) throw error;
      return recovery.releasedAttempts;
    } finally {
      recovering = false;
    }
  }
  input.lifetime.addEventListener('abort', aborted, { once: true });
  const construction = (async () => {
    try {
      lifetime.throwIfAborted();
      let capacityStore: PostgresPersonVmStore | undefined;
      const accountDatabase = input.account ? getDatabase() : undefined;
      providers = await createProductionPersonVmProviders(
        lifetime,
        async ({ binding, memoryMiB }, signal) => {
          const store = capacityStore;
          if (
            !store ||
            providers?.resolveLaunchProfile(binding.organizationId)
              .memoryMiB !== memoryMiB
          )
            throw new PersonVmError('RUNTIME_NOT_READY');
          const assertCurrent = async (
            request: { binding: PersonVmBinding; memoryMiB: number },
            active: AbortSignal,
          ) => {
            if (
              request.memoryMiB !== memoryMiB ||
              !sameVmBinding(request.binding, binding)
            )
              throw new PersonVmError('LEASE_LOST');
            active.throwIfAborted();
            const row = await store.read(binding.personId);
            active.throwIfAborted();
            if (
              !row?.leaseOwner ||
              row.phase !== 'starting' ||
              !sameVmBinding(
                {
                  vmId: row.vmId,
                  personId: row.personId,
                  organizationId: row.organizationId,
                  instanceId: row.instanceId!,
                  leaseEpoch: row.leaseEpoch,
                },
                binding,
              )
            )
              throw new PersonVmError('LEASE_LOST');
          };
          await assertCurrent({ binding, memoryMiB }, signal);
          // The durable starting row is already charged. This exact guard is
          // the transfer to running: neither AbortSignal nor TTL frees the row.
          return {
            signal: lifetime,
            assertCurrent,
            commitRunning: assertCurrent,
          };
        },
        accountDatabase && {
          lane: 'account',
          database: accountDatabase,
          finalizedJournalHighWater: input.account?.finalizedJournalHighWater,
        },
      );
      await primeWorkerEmployeeWebRelease(
        lifetime,
        input.account ? 'account' : 'employee',
      );
      lifetime.throwIfAborted();
      current = createProductionPersonVmAuthority(lifetime);
      // The shared client supplies trusted connection options only. Every
      // actual store/admission operation opens its own dedicated SQL client.
      const trustedDatabase = accountDatabase ?? getDatabase();
      const formal = deploymentProfile() !== 'dev';
      const accountScheduledHandoff =
        input.account && formal ? true : undefined;
      const wakeStore = createPostgresPersonVmScheduledWakeStore(
        trustedDatabase,
        input.account ? 'account' : 'legacy',
      );
      const readUpgradeWake = async (signal: AbortSignal) => {
        if (!formal) return undefined;
        const proof = await wakeStore.readUpgradeHandoff(signal);
        // An installed successor must have the live wake runner for this lane.
        if (proof.count && !scheduledWake)
          throw new PersonVmError('ACTIVITY_UNKNOWN');
        return proof;
      };
      const assertNoCommittedWake = async (signal: AbortSignal) => {
        if (formal) {
          await readUpgradeWake(signal);
          return;
        }
        const wakeAt = await (scheduledWake ?? wakeStore).nextCommittedWakeAt(
          signal,
        );
        signal.throwIfAborted();
        // Snapshot, migration and restarting a release have no hard bound.
        // Keep the current scheduler responsible for any committed wake.
        if (wakeAt !== null) throw new PersonVmError('ACTIVITY_UNKNOWN');
      };
      const openSql = () =>
        input.account
          ? openAccountPhysicalSql(trustedDatabase)
          : createDedicatedDatabase(trustedDatabase);
      const storeModel = createPostgresModelGatewayStore(
        trustedDatabase,
        (notify, onListen) => {
          const owner = (modelCapacityNotifications ??=
            openDatabaseNotifications(
              trustedDatabase,
              ['allrice_model_gateway_capacity'],
              (_channel, personId) => notify(personId),
              { onListen },
            ));
          return owner.ready;
        },
      );
      const budget = providers.configuration.lifecycle.hostVmBudgetMiB;
      assertProductionHostMemoryCapacity(budget);
      const diskRoot = providers.configuration.disk.root;
      const accountDisk = providers.disk;
      const Store = input.account
        ? AccountUpgradeVmStore
        : PostgresPersonVmStore;
      const store = new Store(
        openSql,
        input.account &&
          createAccountUpgradeLeaseFence(
            trustedDatabase,
            async (disk, active) => {
              await assertNoPreviousWorker(diskRoot, active);
              const mount = await accountDisk.inspectMount(disk, active);
              if (mount.state !== 'absent') return mount.state;
              await accountDisk.verifyDeletionDetached(disk, active);
              return 'absent';
            },
          ),
        budget === undefined
          ? undefined
          : {
              budgetMiB: budget,
              memoryMiB: (organizationId) =>
                providers!.resolveLaunchProfile(organizationId).memoryMiB,
            },
      );
      if (
        budget === undefined &&
        (await store.hasUnreleasedExpandedCapacity(lifetime))
      )
        throw new PersonVmError('RUNTIME_NOT_READY');
      if (budget !== undefined) capacityStore = store;
      const employeeRuntime = createProductionEmployeeRuntime(
        providers.employeeRuntimeSettings,
        providers.platform.employeePortSlots,
      );
      const diskPool = new PersonVmDiskPool(
        diskRoot,
        store.diskPoolLocks(diskRoot),
        (event) => {
          console.warn('[person-vm.disk-pool]', event);
          if (
            event.event === 'claim-started' ||
            event.event === 'claim-bound' ||
            (event.event === 'pool-empty' && event.lane === 'foreground')
          )
            accountDiskPool?.requestRefill();
        },
        providers.diskPool && {
          ...providers.diskPool,
          onForegroundCooldownExpired: () => accountDiskPool?.requestRefill(),
        },
      );
      diskPoolOwner = diskPool;
      const runtime: PersonVmRuntimePort = {
        memoryGuestPlan: (...args) => requireStartup().memoryGuestPlan(...args),
        start: (...args) => requireStartup().start(...args),
        retireAfterNativeStop: (...args) =>
          requireStartup().retireAfterNativeStop(...args),
        assertScheduledReady: async (binding, signal) => {
          requireStartup().assertAuthenticatedGroup(binding, signal);
        },
        readiness: (binding, signal, context, editor) =>
          own(() =>
            currentWork(signal, async (active) => {
              const native = requireStartup();
              native.assertAuthenticatedGroup(binding, active);
              if (context && !editor)
                await native.prepareForegroundEditor(binding, context, active);
              const runtime = requireRuntime();
              const readiness =
                context && editor
                  ? await runtime.readiness(binding, active, context, editor)
                  : await runtime.readiness(binding, active);
              native.assertAuthenticatedGroup(binding, active);
              return readiness;
            }),
          ),
        activity: (binding, signal) =>
          own(() =>
            currentWork(signal, (active) =>
              requireRuntime().activity(binding, active),
            ),
          ),
      };
      const vmOptions = {
        authorizePlatformDeletion: authorizeProductionPersonVmDeletion,
        store,
        authority: current.authority,
        native: providers.native,
        ...(providers.industryLaunch && {
          withLaunchProfile: providers.industryLaunch.withLaunchProfile,
          assertLaunchProfileCurrent: providers.industryLaunch.assertCurrent,
          reconcileStoppedLaunch:
            providers.industryLaunch.reconcileStoppedLaunch,
        }),
        ...(budget !== undefined && { nativeCapacityAccounting: true }),
        disk: providers.disk,
        diskPool,
        nativeWeb: personNativeWebRoster,
        employeeMaxRunning: employeeRuntime?.maxRunning,
        ...((!input.account || accountScheduledHandoff) && {
          retainedWake: createProductionRetainedWake(wakeStore),
        }),
        egress,
        observeOwnedStart(binding, context) {
          ownedVms.set(binding.personId, {
            binding: Object.freeze({ ...binding }),
            stopNative: true,
            ...(context &&
              providers!.configuration.lifecycle.idleStopEnabled === true && {
                idleContext: structuredClone(context),
              }),
          });
        },
        ...(providers.configuration.lifecycle.idleStopEnabled === true && {
          observeScheduledStart(
            binding: PersonVmBinding,
            roster: PersonVmWebRoster,
          ) {
            const entry = ownedVms.get(binding.personId);
            if (entry?.stopNative && sameVmBinding(entry.binding, binding))
              entry.scheduledIdleRoster = structuredClone(roster);
          },
          observeOwnedAccess(
            binding: PersonVmBinding,
            context: RequestContext,
            order: number,
          ) {
            const entry = ownedVms.get(binding.personId);
            if (
              entry?.stopNative &&
              sameVmBinding(entry.binding, binding) &&
              order > (entry.idleAccessOrder ?? 0)
            ) {
              entry.idleContext = structuredClone(context);
              entry.idleAccessOrder = order;
              // A verified foreground access owns the current roster check.
              // Retire the wake-time roster, including any in-flight idle check.
              delete entry.scheduledIdleRoster;
            }
          },
        }),
        observeOwnedMount(binding) {
          const existing = ownedVms.get(binding.personId);
          if (
            existing?.binding.vmId === binding.vmId &&
            existing.binding.leaseEpoch >= binding.leaseEpoch
          )
            return;
          ownedVms.set(binding.personId, {
            binding: Object.freeze({ ...binding }),
            stopNative: false,
          });
        },
        async observeOwnedStop(binding) {
          if (accountWorkbench)
            await accountWorkbench.confirmPhysicalStop(
              binding,
              AbortSignal.timeout(
                providers!.configuration.lifecycle.cleanupTimeoutMs,
              ),
            );
          const entry = ownedVms.get(binding.personId);
          // A closing Host keeps custody until shutdownOwned and its PG
          // lease release have joined. stopOwnedVms removes that exact target.
          if (!closing && entry && sameVmBinding(entry.binding, binding))
            ownedVms.delete(binding.personId);
          const retired = retiredReceipts.get(binding.personId);
          if (retired && sameVmBinding(retired.binding, binding))
            retiredReceipts.delete(binding.personId);
        },
        ownsEgressReceipt(receipt) {
          const retired = retiredReceipts.get(receipt.binding.personId);
          if (retired && sameReceipt(retired, receipt)) return true;
          for (const retained of receipts)
            if (sameReceipt(retained, receipt)) return true;
          return false;
        },
        hasUnconfirmedEgress(binding) {
          return [...uncertainPreparation.keys()].some(
            (pending) =>
              pending.vmId === binding.vmId &&
              pending.personId === binding.personId &&
              pending.organizationId === binding.organizationId,
          );
        },
        settleSupersededBinding,
        upgradeActivity: {
          observe(binding, signal, purpose) {
            return currentWork(signal, (active) => {
              if (!bound?.nativeActivity)
                throw new PersonVmError('ACTIVITY_UNKNOWN');
              return bound.nativeActivity.observe(binding, active, purpose);
            });
          },
          assertSampleCurrent(binding, cursor, active) {
            if (!bound?.nativeActivity?.assertSampleCurrent)
              throw new PersonVmError('ACTIVITY_UNKNOWN');
            bound.nativeActivity.assertSampleCurrent(binding, cursor, active);
          },
        },
        async withPreviousGatewayFenced(binding, ports, signal, stop) {
          if (
            ownsRunningBinding(binding) ||
            requireStartup().hasLocalOwner(binding)
          )
            throw new PersonVmError('LEASE_CONFLICT');
          const address = providers!.configuration.egress?.listenAddress;
          if (!address) throw new PersonVmError('EGRESS_UNAVAILABLE');
          await assertNoPreviousWorker(diskRoot, signal);
          return withPreviousGatewayFenced(address, ports, signal, async () => {
            if (
              ownsRunningBinding(binding) ||
              requireStartup().hasLocalOwner(binding)
            )
              throw new PersonVmError('LEASE_CONFLICT');
            await assertNoPreviousWorker(diskRoot, signal);
            return stop();
          });
        },
        ...providers.configuration.lifecycle,
      } satisfies ConstructorParameters<typeof PersonVmService>[0];
      const recoverDetachedVm = createAccountCrashRecovery({
        store,
        disk: accountDisk,
        diskRoot,
        nativeBinary: providers.configuration.native.binary,
        listenAddress: providers.configuration.egress?.listenAddress,
        hasLocalOwner: (binding) =>
          ownedVms.has(binding.personId) ||
          ownsRunningBinding(binding) ||
          requireStartup().hasLocalOwner(binding) ||
          vmOptions.hasUnconfirmedEgress(binding),
      });
      async function restoreAccountEgress(
        binding: PersonVmBinding,
        signal: AbortSignal,
      ) {
        const hasGateway = () =>
          [...receipts].some((receipt) =>
            sameVmBinding(receipt.binding, binding),
          );
        if (hasGateway()) return;
        using callerLink = createLinkedAbortSignal([signal, lifetime]);
        const caller = callerLink.signal;
        await runDEntryCutoverWrite('account', caller, (assertRelease) =>
          store.withRunningGatewayFence(binding, caller, async (row, scope) => {
            const active = scope.signal;
            if (hasGateway()) return;
            const receipt = accountGatewayReceipt(binding, row);
            await assertNoPreviousWorker(diskRoot, active);
            const native = providers!.native;
            const mount = await providers!.disk.verifyAttachedMount(
              { vmId: binding.vmId, tier: row.diskTier },
              active,
            );
            if (
              !mount ||
              (await native.readAttachedStatus(binding, mount, active, {
                requireUnambiguousName: true,
              })) !== 'running'
            )
              throw new PersonVmError('ACTIVITY_UNKNOWN');
            await assertRelease(active);
            const restored = await requireGateway().restore(
              receipt,
              mount,
              active,
              async (access) => {
                const proof =
                  providers!.egressInstallation.retainedGuestAccessProof(
                    scope.binding,
                    access,
                  );
                await native.assertRetainedGuestAccess(scope, mount, proof);
                await assertRelease(active);
                await scope.assertCurrent();
              },
            );
            receipts.add(restored);
            ownedVms.set(binding.personId, {
              binding: scope.binding,
              stopNative: true,
            });
          }),
        );
      }
      if (input.account) {
        const accountReaders = createAccountUpgradeReaders(
          trustedDatabase,
          store,
          createDEntryAccountHostStore(trustedDatabase, undefined, {
            requireCutover: true,
            idleMs: providers.platform.idleMs,
          }),
          (signal, check) =>
            withAccountHostSnapshot(trustedDatabase, signal, check),
        );
        const accountStore = accountReaders.account;
        accountControl = createProductionStageAAccountControl({
          native: providers.native,
          vmStore: accountReaders.vm,
          store: accountStore,
          configuration: {
            ...providers.configuration.web,
            cleanupTimeoutMs:
              providers.configuration.lifecycle.cleanupTimeoutMs,
          },
          lifetime,
          readEgress: providers.egressInstallation.readAccess,
          prepareGuestModelAdapter: input.account.prepareGuestModelAdapter,
          accountWebSearchEnabled: input.account.accountWebSearchEnabled,
        });
        accountWorkbench = createProductionAccountWorkbench({
          providers,
          vm: vmOptions,
          upgradeVmReader: accountReaders.vm,
          scheduledHandoff: accountScheduledHandoff,
          store: accountStore,
          control: accountControl.control,
          waitForStartupMemory: input.account.waitForStartupMemory,
          recover: accountControl.recover,
          recoverPromptAcceptance: accountControl.recoverPromptAcceptance,
          restoreEgress: restoreAccountEgress,
          recoverDetachedVm,
          upgradeInProgress: () =>
            upgradeDraining || upgradeDrained !== undefined,
          idle: {
            idleMs: providers.platform.idleMs,
            sampleIntervalMs:
              providers.configuration.lifecycle.idleSampleIntervalMs ??
              DEFAULT_IDLE_SAMPLE_INTERVAL_MS,
            enabled: (binding) => {
              const owned = ownedVms.get(binding.personId);
              return (
                providers!.configuration.lifecycle.idleStopEnabled === true &&
                !pauseIdle &&
                Boolean(
                  owned?.stopNative && sameVmBinding(owned.binding, binding),
                )
              );
            },
          },
          openCarrier: createProductionAccountCarrier(
            accountControl.openNativeDocument,
          ),
          authority: current,
          lifetime,
        });
      }
      const vm =
        accountWorkbench?.runtime.service ??
        new PersonVmService({
          ...vmOptions,
          runtime,
        });
      personVm = vm;
      const { native, web } = providers.configuration;
      const nativeProvider = providers.native;
      const memory = web.nativeMemoryEnabled
        ? (configuredMemory ?? createProductionNativeMemorySource())
        : undefined;
      if (
        web.nativeMemoryEnabled &&
        (!memory?.tools || !memory.publication.dispatchRoot)
      )
        throw new ProductionPersonVmHostUnavailable('HOST_SOURCES_UNAVAILABLE');
      startup = createAssignedNativeWebStartup({
        vm,
        hotGuest: providers.native,
        async attestGuestBirthArtifact(binding, active) {
          const guest = await nativeProvider.attestRetainedDshGuest(
            binding,
            active,
          );
          const verified = dEntryRuntimeArtifactFromVerifiedGuest(
            guest.dshVersion,
            guest.artifactSha256,
          );
          if (!verified) throw new PersonVmError('PROVIDER_FAILED');
          return {
            birthGeneration: verified.runtimeGeneration,
            artifactId: verified.artifactId,
          };
        },
        employeeRuntime,
        archive: {
          subscribe: subscribeDEntryEmployeeArchive,
          confirm: (identity, signal) =>
            withBoundedPersonVmWakeAuthorityRead(
              trustedDatabase,
              signal,
              (tx) => confirmDEntryEmployeeArchive(identity, tx),
            ),
        },
        memoryGuestPlan: providers.memoryGuestPlan,
        commandMemory: {
          controls: native.readonlyCommandMemoryDirectory,
          readonlyDshDirectory: native.readonlyDshDirectory.guestDirectory,
        },
        async readEmployeeProfile(active) {
          if (
            !web.cliPath.startsWith(
              native.readonlyDshDirectory.guestDirectory + '/',
            )
          )
            throw new PersonVmError('PROVIDER_FAILED');
          return readReleasedGuestProfile(
            await readWorkerEmployeeWebSeal(active),
            active,
          );
        },
        employeeInstructions: {
          async read(binding, employee, active) {
            active.throwIfAborted();
            const profile = await readPersonVmEmployeeInstructions(
              binding,
              employee,
              trustedDatabase,
            );
            active.throwIfAborted();
            return renderEmployeeInstructions(profile);
          },
        },
        configuration: {
          ...providers.configuration.web,
          publicUrl: (endpoint) =>
            dEntryNativePublicUrl(web.publicOrigin, endpoint),
        },
        lifetime,
        cleanupTimeoutMs: providers.configuration.lifecycle.cleanupTimeoutMs,
      });
      const scheduledIdleAuthority: PersonVmScheduledIdleAuthority = {
        assertOwned(binding, roster) {
          const owner = ownedVms.get(binding.personId);
          if (
            !owner?.stopNative ||
            !sameVmBinding(owner.binding, binding) ||
            owner.scheduledIdleRoster !== roster
          )
            throw new PersonVmError('AUTHORIZATION_DENIED');
          lifetime.throwIfAborted();
        },
        async assertCurrent(binding, roster, signal) {
          if (!scheduledWake) throw new PersonVmError('RUNTIME_NOT_READY');
          await scheduledWake.assertScheduledIdleCurrent(
            binding,
            roster,
            signal,
          );
        },
        async dispatch(binding, roster, requestId, signal, stop) {
          this.assertOwned(binding, roster);
          if (!scheduledWake) throw new PersonVmError('RUNTIME_NOT_READY');
          await scheduledWake.dispatchScheduledIdleStop(
            binding,
            roster,
            requestId,
            signal,
            (active) => {
              this.assertOwned(binding, roster);
              return stop(active);
            },
          );
        },
      };
      const admission = vm.createAdmissionHost({
        openSql,
        observeLock: observePersonVmAdmissionLock,
        ...(input.account && {
          projectBinding: (signal, select) =>
            isAccountUpgradeStop() || PostgresPersonVmStore.usesDedicatedReads()
              ? undefined
              : projectPersonVmAdmissionBinding(
                  trustedDatabase,
                  signal,
                  select,
                ),
        }),
        watchEntry: watchPersonVmEntryAdmission,
        idleMs: providers.platform.idleMs,
        ...(providers.configuration.lifecycle.idleStopEnabled === true && {
          scheduledIdleAuthority,
          completeIdleActivityRoster: completeIdleRoster,
          idleReconcileTimeoutMs: IDLE_RECONCILE_TIMEOUT_MS,
          async prepareIdleStop(request, signal) {
            const wake = scheduledWake;
            if (!wake) return { blocked: true };
            if (!('context' in request))
              return wake.prepareStopWithWake(request, signal);

            const { binding, context } = request;
            const roster = await withBoundedPersonVmWakeAuthorityRead(
              trustedDatabase,
              signal,
              (tx, active) =>
                readPersonNativeWebRosterInTransaction(context, tx, active),
            );
            signal.throwIfAborted();
            const plan = await wake.prepareStopWithWake(request, signal);
            if ('blocked' in plan) return plan;
            return {
              ...plan,
              dispatch: (active, stop) =>
                wake.dispatchScheduledIdleStop(
                  binding,
                  roster,
                  context.requestId,
                  active,
                  stop,
                  async (tx, checking) => {
                    if (
                      !context.sessionId ||
                      !(await readContentPrincipal(context, tx, true))
                    )
                      throw new PersonVmError('AUTHORIZATION_DENIED');
                    checking.throwIfAborted();
                  },
                ),
            };
          },
        }),
        nativeActivity: {
          observe(binding, signal, purpose) {
            return own(() =>
              currentWork(signal, async (active) => {
                if (!bound?.nativeActivity)
                  throw new PersonVmError('ACTIVITY_UNKNOWN');
                return bound.nativeActivity.observe(binding, active, purpose);
              }),
            );
          },
          assertSampleCurrent(binding, cursor, signal) {
            if (!bound?.nativeActivity?.assertSampleCurrent)
              throw new PersonVmError('ACTIVITY_UNKNOWN');
            signal.throwIfAborted();
            lifetime.throwIfAborted();
            bound.nativeActivity.assertSampleCurrent(binding, cursor, signal);
          },
          subscribe(binding, signal) {
            return own(async () => {
              const scope = createLinkedAbortSignal([signal, lifetime]);
              const active = scope.signal;
              const subscription = await (async () => {
                try {
                  active.throwIfAborted();
                  if (!bound?.nativeActivity)
                    throw new PersonVmError('ACTIVITY_UNKNOWN');
                  const created = await bound.nativeActivity.subscribe(
                    binding,
                    active,
                  );
                  return {
                    ...created,
                    async close() {
                      try {
                        await created.close();
                      } finally {
                        scope.dispose();
                      }
                    },
                  };
                } catch (error) {
                  scope.dispose();
                  throw error;
                }
              })();
              nativeSubscriptions.add(subscription);
              if (active.aborted) {
                try {
                  await subscription.close();
                } catch (cleanup) {
                  throw new AggregateError(
                    [active.reason, cleanup],
                    'PERSON_VM_HOST_SUBSCRIPTION_CLOSE_FAILED',
                  );
                }
                nativeSubscriptions.delete(subscription);
                active.throwIfAborted();
              }
              return subscription;
            });
          },
        },
      });
      const verifiedBuild = await readApplicationBuiltinModules('worker').catch(
        () => null,
      );
      lifetime.throwIfAborted();
      const build = verifiedBuild?.applicationBuild;
      const nativeExecutionBuild =
        build &&
        build.sourceSha === providers.applicationBuild.sourceSha &&
        build.sourceTree === providers.applicationBuild.sourceTree &&
        build.manifestDigest === providers.applicationBuild.manifestDigest
          ? build
          : null;
      if (memory && !nativeExecutionBuild)
        throw new ProductionPersonVmHostUnavailable('HOST_SOURCES_UNAVAILABLE');
      bound = await sources.bind({
        vm,
        admission,
        startup,
        ...(accountControl && {
          account: {
            currentModel: accountControl.currentModel,
            runJournalOwners: accountControl.runJournalOwners,
            controlService: accountControl.service,
            ...(accountControl.mcpService && {
              mcpControlService: accountControl.mcpService,
            }),
          },
        }),
        current,
        providers,
        lifetime,
        modelOwnerId,
        nativeExecutionBuild,
        nativeMemory:
          nativeExecutionBuild && memory
            ? selectNativeMemoryConfiguration(memory, nativeExecutionBuild)
            : undefined,
        async issueReference(call, signal, issue) {
          if (!model?.issueReference)
            throw new ProductionPersonVmHostUnavailable(
              'HOST_SOURCES_UNAVAILABLE',
            );
          return model.issueReference(call, signal, issue);
        },
        async reserveNativeModelCall(call, transaction) {
          const store = transaction
            ? createPostgresModelGatewayStore(
                trustedDatabase,
                undefined,
                transaction,
              )
            : storeModel;
          if (!store.reserveNativeCall)
            throw new Error('MODEL_CALL_AUTHORIZATION_STORE_UNAVAILABLE');
          await store.reserveNativeCall(call);
        },
      });
      lifetime.throwIfAborted();
      const modelSource = bound.model;
      if (
        memory &&
        (!modelSource.readMemoryIndex || !modelSource.withMemoryIndex)
      )
        throw new ProductionPersonVmHostUnavailable('HOST_SOURCES_UNAVAILABLE');
      const egressSource = bound.egress;
      const modelRoute = Object.freeze({ ...modelSource.route });
      const modelOwner = createModelGateway({
        ownerId: modelOwnerId,
        authority: modelSource.authority,
        provider:
          modelSource.selectProvider ??
          createDshGatewayProvider(
            modelSource.llm,
            modelRoute,
            modelSource.transport?.fetchOwned,
            modelSource.transport?.beforeDispatch,
            modelSource.scopeStream,
          ),
        readTrustedContext: memory && modelSource.readMemoryIndex,
        withTrustedContext: memory && modelSource.withMemoryIndex,
        prepareReferences: modelSource.prepareReferences,
        store: storeModel,
        observeFailure(binding, failure) {
          recordThreadDiagnostic({
            key: binding.native.callId,
            scope: threadDiagnosticScope(
              binding.context,
              binding.allriceThreadRef,
              binding.vm.vmId,
            ),
            source: 'model',
            status: 'failed',
            code:
              failure.code === 'UNKNOWN'
                ? failure.stage.startsWith('provider-')
                  ? 'PROVIDER_FAILED'
                  : 'MODEL_GATEWAY_FAILED'
                : failure.code,
            stage: failure.stage,
            durationMs: failure.durationMs,
          });
        },
        confirmTransportStopped:
          modelSource.confirmTransportStopped ??
          modelSource.transport?.stoppedEvidence,
        admission: {
          boundary: admission,
          participant: admission.participant('gateway'),
          recoverStoppedPermit: (permit, signal) =>
            admission.recoverStoppedGatewayPermit(permit, signal),
        },
      });
      model = modelOwner;
      const modelService = createModelStreamService({
        model: modelOwner,
        admission,
        resolveLegacy: (request, binding, signal) =>
          modelSource.resolveCall(request.headers, binding, signal),
        resolveManaged: modelSource.resolveManaged,
        redeemManaged: modelSource.redeemManaged,
        checkRoute: (call) =>
          !!modelSource.selectProvider ||
          (call.provider === modelRoute.provider &&
            call.model === modelRoute.model),
        bind: egressSource.bindModelCall,
      });
      // The same shared boundary owns all egress calls. Sources may never
      // replace it or supply a different VM/store/connection factory.
      const vmCleanupTimeoutMs =
        providers.configuration.lifecycle.cleanupTimeoutMs;
      gateway = createEgressGateway({
        vm,
        prepareRollbackSignal: () => AbortSignal.timeout(vmCleanupTimeoutMs),
        admission,
        authority: egressSource.authority,
        policy: egressSource.policy,
        transport: createPublicHttpsTransport(),
        publicProxy: ['127.0.0.1', '::1'].includes(
          providers.configuration.egress?.listenAddress ?? '',
        )
          ? admission.withPublicEgress.bind(admission)
          : undefined,
        lifetime,
        async revokeModel(binding, active) {
          await modelOwner.revoke(binding);
          active.throwIfAborted();
        },
        services: [...(egressSource.services ?? []), modelService],
        provisioner: providers.egressInstallation.provisioner,
      });
      lifetime.throwIfAborted();
      if (accountWorkbench) {
        for (const row of await store.listUpgradeCandidates(lifetime)) {
          if (row.phase === 'running' && row.instanceId)
            accountWorkbench.watch(row.personId);
        }
        lifetime.throwIfAborted();
        accountWorkbench.publish();
        const workbench = accountWorkbench;
        void own(async () => {
          let cursor: Parameters<typeof readDEntryBacklogWakeBatch>[0] = null;
          while (!lifetime.aborted) {
            try {
              if (!pauseIdle && !gracefulStop && admissionOpen()) {
                const demand = await withAccountUpgradeDatabase(
                  trustedDatabase,
                  lifetime,
                  (sql) => readDEntryBacklogWakeBatch(cursor, sql),
                );
                const started = new Set<string>();
                for (const wake of demand) {
                  if (lifetime.aborted || pauseIdle || gracefulStop) break;
                  if (started.has(wake.personId)) continue;
                  try {
                    await workbench.resumeBacklog(wake, lifetime);
                    started.add(wake.personId);
                  } catch (error) {
                    if (!lifetime.aborted)
                      console.warn(
                        '[person-vm] retained backlog start declined',
                        {
                          personId: wake.personId,
                          code:
                            error instanceof PersonVmError
                              ? error.code
                              : 'BACKLOG_NOT_ADMITTED',
                        },
                      );
                  }
                }
                cursor = demand.at(-1) ?? null;
              }
            } catch {
              if (!lifetime.aborted)
                console.warn('[person-vm] backlog scan unavailable');
            }
            await sleep(5000, undefined, { signal: lifetime, ref: false });
          }
        }).catch(() => {});
      } else {
        installed = installAssignedDEntryNativeRuntime({
          vm,
          startup,
          lifetime,
          isLiveSlottedBinding: startup.isLiveSlottedBinding,
          prewarmCurrent: createProductionCurrentPrewarm({ vm, current }),
          ownsRunningBinding,
          reconcileStoppedEntry: createProductionStoppedEntryReconciliation({
            vm,
            current,
          }),
        });
      }
      lifetime.throwIfAborted();
      const wakeSource = accountScheduledHandoff
        ? createProductionScheduledWakeSource(
            vm,
            providers.employeeRuntimeSettings.employeeMaxRunning,
            trustedDatabase,
            'account',
          )
        : bound.scheduledWake;
      if (wakeSource && (!accountWorkbench || accountScheduledHandoff)) {
        const wake = createProductionScheduledWake({
          startup,
          database: trustedDatabase,
          admissionOpen,
          openedActivityOwnerForStop: startup.openedActivityOwnerForStop,
          source: wakeSource,
          ...(accountWorkbench && {
            account: { observe: accountWorkbench.observeUpgradeActivity },
          }),
          minimumLeadMs: Math.max(
            getIdleScheduleGuardMs(providers.configuration.lifecycle),
            accountScheduledHandoff ? 2 * PERSON_VM_RELEASE_WAKE_RESERVE_MS : 0,
          ),
          lifetime,
        });
        scheduledWake = wake;
        wake.start();
      }

      async function readActivityRoster(
        binding: PersonVmBinding,
        signal: AbortSignal,
      ) {
        signal.throwIfAborted();
        const roster = await withBoundedPersonVmWakeAuthorityRead(
          trustedDatabase,
          signal,
          (tx, active) => readCurrentPersonVmWakeRoster(tx, binding, active),
        );
        signal.throwIfAborted();
        if (!roster) throw new PersonVmError('ACTIVITY_UNKNOWN');
        return roster;
      }

      function activityRosterAuthority(
        binding: PersonVmBinding,
        authorize: (
          tx: Parameters<typeof readCompletePersonVmWakeRoster>[0],
          signal: AbortSignal,
        ) => Promise<void>,
      ) {
        return {
          read: (signal: AbortSignal) => readActivityRoster(binding, signal),
          dispatch:
            (roster: PersonVmWebRoster): PersonVmGuestLaunchDispatch =>
            (signal, launch) =>
              withOwnedPersonVmAuthorityTransaction(
                trustedDatabase,
                'isolation level read committed',
                signal,
                async (tx, active) => {
                  try {
                    // Roster writers take the user's row before changing its
                    // census. Read the census after taking the same lock.
                    const [person] = await tx`select id from allrice_users
                      where id=${binding.personId} for share nowait`;
                    if (!person)
                      throw new PersonVmError('AUTHORIZATION_DENIED');
                    const current = await readCompletePersonVmWakeRoster(
                      tx,
                      binding,
                      roster.entries,
                      true,
                      active,
                    );
                    if (current?.digest !== roster.digest)
                      throw new PersonVmError('ACTIVITY_UNKNOWN');
                    await authorize(tx, active);
                  } catch (cause) {
                    if ((cause as { code?: unknown } | null)?.code === '55P03')
                      throw new PersonVmError('LEASE_CONFLICT', { cause });
                    throw cause;
                  }
                  active.throwIfAborted();
                  return launch(active);
                },
              ),
        };
      }

      async function completeIdleRoster(
        request: PersonVmIdleStopSource,
        signal: AbortSignal,
      ) {
        const { binding } = request;
        const context = 'context' in request ? request.context : undefined;
        const scheduledRoster =
          'scheduledRoster' in request ? request.scheduledRoster : undefined;
        const nativeStartup = requireStartup();
        if (!nativeStartup.isLiveSlottedBinding(binding)) return;
        const snapshot = await store.read(binding.personId);
        const idleBefore = Date.now() - providers!.platform.idleMs;
        if (
          !snapshot ||
          Date.parse(snapshot.lastActivityAt) > idleBefore ||
          snapshot.leaseOwner ||
          snapshot.holds.length
        )
          return;
        const check = async (active: AbortSignal) => {
          const owned = ownedVms.get(binding.personId);
          if (
            pauseIdle ||
            !owned?.stopNative ||
            !sameVmBinding(owned.binding, binding)
          )
            throw new PersonVmError('LEASE_LOST');
          if (scheduledRoster) {
            scheduledIdleAuthority.assertOwned(binding, scheduledRoster);
            await scheduledIdleAuthority.assertCurrent(
              binding,
              scheduledRoster,
              active,
            );
          } else if (
            !context?.sessionId ||
            context.actor.type !== 'user' ||
            context.actor.id !== binding.personId ||
            context.organizationId !== binding.organizationId ||
            !(await withBoundedPersonVmWakeAuthorityRead(
              trustedDatabase,
              active,
              (tx) => readContentPrincipal(context, tx),
            ))
          )
            throw new PersonVmError('AUTHORIZATION_DENIED');
          active.throwIfAborted();
        };
        await check(signal);
        // A complete running group needs no extra entry permit. The later
        // native and SQL sample still rechecks its authority.
        const roster = await readActivityRoster(binding, signal);
        if (
          !nativeStartup.activityRosterFits(binding, roster) ||
          nativeStartup.activityRosterIsCurrent(binding, roster, signal)
        )
          return;
        await admission.withActivityRosterEntry(
          binding,
          check,
          (active) =>
            nativeStartup.completeActivityRoster(
              binding,
              activityRosterAuthority(binding, async (tx, checking) => {
                if (scheduledRoster) {
                  scheduledIdleAuthority.assertOwned(binding, scheduledRoster);
                  const current = await readCompletePersonVmWakeRoster(
                    tx,
                    binding,
                    scheduledRoster.entries,
                    true,
                    checking,
                  );
                  if (current?.digest !== scheduledRoster.digest)
                    throw new PersonVmError('AUTHORIZATION_DENIED');
                  scheduledIdleAuthority.assertOwned(binding, scheduledRoster);
                } else if (
                  !context ||
                  !(await readContentPrincipal(context, tx, true))
                )
                  throw new PersonVmError('AUTHORIZATION_DENIED');
                checking.throwIfAborted();
              }),
              check,
              active,
            ),
          signal,
          idleBefore,
        );
      }

      function inspectIdle(
        binding: PersonVmBinding,
        inspect: (signal: AbortSignal) => Promise<void>,
        timeoutMs = IDLE_RECONCILE_TIMEOUT_MS,
      ) {
        if (pauseIdle || inspectingIdle.has(binding.personId)) return;
        inspectingIdle.add(binding.personId);
        return own(async () => {
          try {
            if (pauseIdle || lifetime.aborted) return;
            await withLinkedAbortSignal([lifetime], inspect, { timeoutMs });
          } catch (error) {
            if (!lifetime.aborted && !(error instanceof PersonVmError))
              console.error('[person-vm] idle reconciliation failed');
          } finally {
            inspectingIdle.delete(binding.personId);
          }
        });
      }

      void own(async () => {
        while (!lifetime.aborted) {
          try {
            if (!pauseIdle && !accountWorkbench?.stoppingIdle()) {
              using activeLink = createLinkedAbortSignal([lifetime], {
                timeoutMs: 3000,
              });
              const active = activeLink.signal;
              await admission.recoverAllJoinedPermits(active).catch(() => {
                if (!active.aborted)
                  console.warn(
                    '[person-vm] joined permit release still pending',
                  );
              });
              const rows =
                scheduledWake || accountWorkbench
                  ? await store.listJoinedIdleStopCandidates(active)
                  : [];
              for (const row of rows) {
                if (!row.instanceId) continue;
                const binding = {
                  personId: row.personId,
                  organizationId: row.organizationId,
                  vmId: row.vmId,
                  instanceId: row.instanceId,
                  leaseEpoch: row.leaseEpoch,
                };
                // After a restart, ownedVms has no record of a stop the
                // previous Worker joined without publishing its receipt.
                await inspectIdle(binding, async (signal) => {
                  const recover = () =>
                    vm.recoverJoinedIdleStop(binding, signal);
                  if (accountWorkbench)
                    await trackAccountUpgradeStop(binding, undefined, recover);
                  else await recover();
                });
              }
              if (accountWorkbench)
                await reconcileAccountUpgradeReceipts(
                  trustedDatabase,
                  lifetime,
                );
            }
          } catch {
            if (!lifetime.aborted)
              console.warn(
                '[person-vm] idle stop recovery inventory unavailable',
              );
          }
          await sleep(5000, undefined, { signal: lifetime, ref: false });
        }
      }).catch(() => {}); // Host close aborts and joins the recovery loop.
      if (
        providers.configuration.lifecycle.idleStopEnabled === true &&
        bound.nativeActivity &&
        scheduledWake
      ) {
        const period =
          providers.configuration.lifecycle.idleSampleIntervalMs ??
          DEFAULT_IDLE_SAMPLE_INTERVAL_MS;
        void own(async () => {
          let slot = Math.floor(performance.now() / period);
          while (!lifetime.aborted) {
            const delay = Math.max(
              1,
              Math.ceil((slot + 1) * period - performance.now()),
            );
            await sleep(delay, undefined, { signal: lifetime, ref: false });
            const current = Math.floor(performance.now() / period);
            if (current <= slot) continue;
            slot = current;
            if (pauseIdle) continue;
            // Each VM owns its own in-flight inspection. A stalled read
            // leaves a gap for that VM without delaying the other clocks.
            for (const {
              binding,
              idleContext,
              scheduledIdleRoster,
            } of ownedVms.values()) {
              void inspectIdle(
                binding,
                async (active) => {
                  if (scheduledIdleRoster)
                    await admission.reconcileScheduledIdle(
                      binding,
                      scheduledIdleRoster,
                      active,
                    );
                  else if (idleContext)
                    await admission.reconcileIdle(
                      { ...idleContext, requestId: randomUUID() },
                      binding,
                      active,
                    );
                },
                IDLE_RECONCILE_TIMEOUT_MS +
                  (employeeRuntime?.maxRunning ?? 1) *
                    providers!.configuration.web.startupTimeoutMs,
              );
            }
          }
        }).catch((error: unknown) => {
          if (!lifetime.aborted)
            console.error('[person-vm] idle owner failed', error);
        });
      }
      void own(async () => {
        const reported = new Set<string>();
        while (!lifetime.aborted) {
          await sleep(60_000, undefined, { signal: lifetime, ref: false });
          try {
            using activeLink = createLinkedAbortSignal([lifetime], {
              timeoutMs: 3000,
            });
            const active = activeLink.signal;
            const running = await store.listUpgradeCandidates(active);
            const unknown = new Set<string>();
            for (const row of running) {
              if (row.phase !== 'running' || !row.instanceId) continue;
              // Startup attaches immediately. Reuse the existing inventory
              // to cover a missed start handoff without polling stopped VMs.
              if (!pauseIdle) accountWorkbench?.watch(row.personId);
              if (
                ownsRunningBinding({
                  personId: row.personId,
                  organizationId: row.organizationId,
                  vmId: row.vmId,
                  instanceId: row.instanceId,
                  leaseEpoch: row.leaseEpoch,
                })
              )
                continue;
              const key = row.vmId + ':' + row.leaseEpoch;
              unknown.add(key);
              if (!reported.has(key))
                console.warn(
                  '[person-vm] previous VM activity unconfirmed; awaiting employee open',
                  {
                    vmId: row.vmId,
                    leaseEpoch: row.leaseEpoch,
                  },
                );
              reported.add(key);
            }
            for (const key of reported)
              if (!unknown.has(key)) reported.delete(key);
          } catch {
            if (!lifetime.aborted)
              console.warn('[person-vm] previous VM inventory unavailable');
          }
        }
      }).catch(() => {}); // Host close aborts and joins the inventory loop.
      const { disk } = providers.configuration;
      const { inventory } = providers.storage;
      if (accountWorkbench) {
        const refillProofLocks = store.diskPoolLocks(diskRoot, {
          cancelReadOnAbort: true,
        });
        accountDiskPool = startProductionAccountDiskPoolRefill({
          lifetime,
          refill: async (signal) =>
            admissionOpen()
              ? diskPool.refill(signal, { lane: 'account' })
              : 'retry',
          inForeground: (work, options) =>
            diskPool.inForeground(work, { ...options, skipCooldown: true }),
          checkRefillSettled: (signal) =>
            diskPool.checkRefillSettled(
              signal,
              (slots, active) => inventory.verifyStockInventory(slots, active),
              refillProofLocks,
            ),
          observe: (event) =>
            console.warn('[person-vm.account-disk-pool]', event),
        });
      } else if (disk.preprovision?.enabled) {
        const databaseUrl = process.env.DATABASE_URL;
        if (!databaseUrl) throw Error('DATABASE_URL is required');
        diskPreprovision = startProductionDiskPreprovision({
          lifetime,
          openFeed: () => createDEntryAuthorityFeed(databaseUrl),
          readRoster: readPersonVmDiskPreparationRoster,
          readTarget: readPersonVmDiskPreparationTarget,
          foregroundBusy: readPersonVmDiskPreparationForegroundBusy,
          refill: async (signal) => {
            await diskPool.refill(signal);
          },
          availableBytes: (signal) => diskPool.availableBytes(signal),
          minimumFreeBytes: disk.preprovision.minimumFreeBytes,
          reserveBytes: disk.preprovision.reserveBytes,
          port: vm.diskPreparationPort(),
          observe: (event) =>
            console.warn('[person-vm.disk-preprovision]', event),
        });
      }
      async function pauseAccountDiskPool(signal: AbortSignal) {
        if (!accountDiskPool) return;
        try {
          await accountDiskPool.pause(signal, { skipCooldown: true });
        } catch (cause) {
          throw new ProductionAccountDiskPoolPauseFailed(cause);
        }
      }
      const { readonlyDshRuntimeDisk, accountLaunch } =
        providers.configuration.native;
      if (readonlyDshRuntimeDisk || accountLaunch) {
        const native = providers.native;
        void own(async () => {
          const warm = (read: () => Promise<void>) =>
            read().catch((error: unknown) => {
              if (lifetime.aborted) return;
              console.warn(
                '[person-vm] Static disk prewarm failed. Launch will verify the disk.',
                error instanceof PersonVmError
                  ? error.code
                  : 'UNEXPECTED_ERROR',
              );
            });
          if (readonlyDshRuntimeDisk)
            await warm(() => native.prewarmReadonlyDshRuntimeDisk(lifetime));
          if (!accountLaunch || lifetime.aborted) return;
          await warm(() => native.prewarmReadonlyVolumes(lifetime));
          const profiles = new Map(
            Object.entries(accountLaunch.industryVm?.organizations ?? {}).map(
              ([organizationId, { industryId }]) => [
                industryId,
                organizationId,
              ],
            ),
          );
          for (const organizationId of profiles.values()) {
            if (lifetime.aborted) return;
            await warm(() =>
              native.prewarmReadonlyVolumes(lifetime, organizationId),
            );
          }
        });
      }
      async function reconcileUpgradeReceipts(
        context: RequestContext,
        signal: AbortSignal,
      ) {
        await admission.recoverAllJoinedPermits(signal);
        return reconcileAccountUpgradeReceipts(trustedDatabase, signal, {
          withFence: vmOptions.withPreviousGatewayFenced,
          reclaim: (tx, proof) =>
            reclaimStoppedAccountPermits(
              trustedDatabase,
              admission,
              tx,
              context,
              proof,
              signal,
            ),
        });
      }
      const maintainAccountUpgrade = createAccountUpgradeMaintenance({
        database: trustedDatabase,
        vm: store,
        admission,
        withPredecessorFence: vmOptions.withPreviousGatewayFenced,
        async recoverPredecessor(
          context,
          {
            generation,
            personId,
            organizationId,
            vmId,
            instanceId,
            leaseEpoch,
          },
          signal,
        ) {
          await assertNoCommittedWake(signal);
          await drainAccount(
            context,
            { personId, organizationId, vmId, instanceId, leaseEpoch },
            signal,
            generation,
          );
        },
      });
      function drainAccount(
        context: RequestContext,
        binding: PersonVmBinding,
        signal: AbortSignal,
        generation?: string,
      ) {
        if (!accountWorkbench) throw new PersonVmError('ACTIVITY_UNKNOWN');
        return stopAccountForUpgrade({
          vm,
          binding,
          signal,
          admission,
          ...(generation && { predecessor: { generation } }),
          withBrowserFence: accountWorkbench.withUpgradeBrowserFence,
          async authorize(active, tx) {
            active.throwIfAborted();
            if (tx) await requireCurrentPlatformAdmin(context, tx, false);
            else
              await withAccountUpgradeDatabase(trustedDatabase, active, (sql) =>
                requireCurrentPlatformAdmin(context, sql, false),
              );
            active.throwIfAborted();
          },
          withDispatchAuthority: (active, dispatch, tx) =>
            withAccountUpgradeAuthority(
              trustedDatabase,
              context,
              active,
              dispatch,
              tx,
            ),
          recoverDetachedVm: (requestId, active, authorize) =>
            recoverDetachedVm(binding, requestId, active, authorize),
          assertNoCommittedWake,
          ...(accountScheduledHandoff &&
            scheduledWake && {
              prepareWake: (request, active) =>
                scheduledWake!.prepareAccountUpgradeStop(
                  request,
                  active,
                  (tx, checking) =>
                    withAccountUpgradeAuthority(
                      trustedDatabase,
                      context,
                      checking,
                      async () => {},
                      tx,
                    ),
                ),
            }),
        });
      }
      return Object.freeze({
        ...(accountControl && {
          threadTrajectory: createThreadTrajectorySource(
            accountControl.readThreadTrajectory,
            createStoppedThreadJournalReader(
              store,
              providers.storage.maintenance,
            ),
          ),
        }),
        ...(accountWorkbench && {
          upgradeDrainTimeoutMs: UPGRADE_WAIT_MS,
          upgradeMaintenance(
            context: RequestContext,
            request: UpgradeMaintenanceRequest,
            signal: AbortSignal,
            publish: (result: object) => void,
          ) {
            if (
              upgradeDraining ||
              upgradeDrained ||
              gracefulStop ||
              shutdownChecking ||
              upgradeMaintenancePending
            )
              throw new PersonVmError('LEASE_CONFLICT');
            upgradeMaintenancePending = true;
            return own(() =>
              maintainAccountUpgrade(
                context,
                request,
                AbortSignal.any([signal, lifetime]),
                publish,
              ),
            ).finally(() => {
              upgradeMaintenancePending = false;
            });
          },
        }),
        isUpgradeQuiescing: () =>
          upgradeDraining || upgradeDrained !== undefined || gracefulStop,
        resolveLaunchProfile: (organizationId: string) =>
          providers!.resolveLaunchProfile(organizationId),
        wakeReadyForMs: () =>
          upgradeDraining || upgradeDrained
            ? 0
            : (scheduledWake?.recoveryReadyForMs() ?? 0),
        recoveryState: () =>
          upgradeDraining || upgradeDrained
            ? 'drain-required'
            : scheduledWake?.readyForRecovery()
              ? 'wake-ready'
              : 'host-ready',
        async prepareStopWithWake(
          request: PersonVmWakePreparation,
          signal: AbortSignal,
        ) {
          using activeLink = createLinkedAbortSignal([signal, lifetime]);
          const active = activeLink.signal;
          active.throwIfAborted();
          if (!scheduledWake)
            return {
              blocked: true,
              reason: 'SCHEDULE_WAKE_UNAVAILABLE',
            } as const;
          return await scheduledWake.prepareStopWithWake(request, active);
        },
        async drainForUpgrade(
          context: RequestContext,
          signal: AbortSignal,
          onAuthorized?: () => void,
        ) {
          using budget = createLinkedAbortSignal(
            [signal, lifetime],
            accountWorkbench ? { timeoutMs: UPGRADE_WAIT_MS } : undefined,
          );
          const active = budget.signal;
          active.throwIfAborted();
          const authorize = async (
            current: AbortSignal,
            tx?: BusinessTransaction,
          ) => {
            current.throwIfAborted();
            if (tx) await requireCurrentPlatformAdmin(context, tx, false);
            else if (accountWorkbench)
              await withAccountUpgradeDatabase(
                trustedDatabase,
                current,
                (sql) => requireCurrentPlatformAdmin(context, sql, false),
              );
            else
              await requireCurrentPlatformAdmin(
                context,
                trustedDatabase,
                false,
              );
            current.throwIfAborted();
          };
          await authorize(active);
          active.throwIfAborted();
          onAuthorized?.();
          if (
            upgradeDraining ||
            shutdownChecking ||
            gracefulStop ||
            upgradeMaintenancePending
          )
            throw new PersonVmError('LEASE_CONFLICT');
          if (upgradeDrained) {
            const receipt = upgradeDrained;
            if (accountWorkbench)
              await withLinkedAbortSignal(
                [active],
                async (current) => {
                  await reconcileUpgradeReceipts(context, current);
                  await readAccountUpgradeBatch(trustedDatabase, current, null);
                },
                {
                  timeoutMs: Math.max(
                    0,
                    Date.parse(receipt.expiresAt) - Date.now(),
                  ),
                },
              );
            await assertNoCommittedWake(active);
            if (
              receipt.wake &&
              !isDeepStrictEqual(await readUpgradeWake(active), receipt.wake)
            )
              throw new PersonVmError('ACTIVITY_UNKNOWN');
            if ((await store.listUpgradeCandidates(active)).length)
              throw new PersonVmError('CLEANUP_INCOMPLETE');
            if (
              upgradeDrained !== receipt ||
              Date.now() >= Date.parse(receipt.expiresAt)
            )
              throw new PersonVmError('RUNTIME_NOT_READY');
            return receipt;
          }
          upgradeDraining = true;
          upgradeShutdownRequiresReceipt = true;
          pauseIdle = true;
          let reopen: (() => void) | undefined;
          const resume = () => {
            upgradeDrained = undefined;
            pauseIdle = false;
            reopen?.();
            resumeAccountClaims?.();
            resumeAccountClaims = undefined;
            scheduledWake?.resume();
            accountDiskPool?.resume();
          };
          try {
            using taskWindow = accountWorkbench
              ? createLinkedAbortSignal([active], {
                  timeoutMs: ACTIVE_TASK_WAIT_MS,
                })
              : undefined;
            const taskDeadline = taskWindow?.signal;
            if (accountWorkbench && taskDeadline) {
              const gate = accountUpgradeAdmission.freeze();
              resumeAccountClaims = gate.resume;
              try {
                await waitForPromptFact(gate.joined, taskDeadline);
              } catch (error) {
                active.throwIfAborted();
                if (!taskDeadline.aborted) throw error;
                throw new PersonVmUpgradeBlocked('VM_ACTIVE', 'CURRENT_ACTIVE');
              }
            }
            async function waitForAccountActivity(error: unknown) {
              if (
                !taskDeadline ||
                taskDeadline.aborted ||
                !(error instanceof PersonVmError) ||
                error.code !== 'VM_ACTIVE' ||
                (error instanceof PersonVmUpgradeBlocked &&
                  error.phase !== 'CURRENT_ACTIVE')
              )
                throw error;
              try {
                // No transaction or VM stop lease survives the probe that declined.
                await sleep(500, undefined, {
                  signal: taskDeadline,
                  ref: false,
                });
              } catch {
                active.throwIfAborted();
                throw error;
              }
            }
            while (input.workerUpgradeActive?.())
              await waitForAccountActivity(
                new PersonVmUpgradeBlocked('VM_ACTIVE', 'CURRENT_ACTIVE'),
              );
            // An older idle inspection can still publish its wake after
            // dispatch. Let it finish with the scheduler running.
            if (inspectingIdle.size || accountWorkbench?.stoppingIdle())
              throw new PersonVmError('ACTIVITY_UNKNOWN');
            await assertNoCommittedWake(active);
            await scheduledWake?.pause(active);
            await pauseAccountDiskPool(active);
            // Join an already claimed wake before fencing the next startup.
            // The new gate must not strand a claim staged in the next epoch.
            reopen = vm.fenceWorkerStartup();
            await assertNoCommittedWake(active);
            using legacyBudget = accountWorkbench
              ? undefined
              : createLinkedAbortSignal([active], {
                  timeoutMs: UPGRADE_WAIT_MS,
                });
            const deadline = legacyBudget?.signal ?? active;
            let candidates = await store.listUpgradeCandidates(deadline);
            while (
              candidates.some(
                (row) => row.phase === 'starting' || !row.instanceId,
              )
            ) {
              await assertNoCommittedWake(deadline);
              if (taskDeadline)
                await waitForAccountActivity(new PersonVmError('VM_ACTIVE'));
              else
                await sleep(1000, undefined, { signal: deadline, ref: false });
              candidates = await store.listUpgradeCandidates(
                taskDeadline ?? deadline,
              );
            }
            // Let every known local Host finish before stopping any VM.
            // A predecessor without a local owner still needs its exact
            // Guest/disk proof in the physical stop path below.
            if (accountWorkbench && taskDeadline) {
              for (;;) {
                try {
                  await assertNoCommittedWake(taskDeadline);
                  const running = candidates.flatMap((row) => {
                    const owned = ownedVms.get(row.personId);
                    if (
                      !owned ||
                      row.phase !== 'running' ||
                      !row.instanceId ||
                      !sameVmBinding(owned.binding, {
                        ...row,
                        instanceId: row.instanceId,
                      })
                    )
                      return [];
                    return [owned.binding];
                  });
                  if (running.length) {
                    const hosts = await readAccountUpgradeBatch(
                      trustedDatabase,
                      taskDeadline,
                      running,
                    );
                    for (const host of hosts)
                      await accountWorkbench.sampleUpgradeActivity(
                        host,
                        taskDeadline,
                      );
                  }
                  break;
                } catch (error) {
                  await waitForAccountActivity(error);
                }
              }
            }
            for (const row of candidates) {
              if (!row.instanceId) throw new PersonVmError('LEASE_LOST');
              const binding = {
                vmId: row.vmId,
                personId: row.personId,
                organizationId: row.organizationId,
                instanceId: row.instanceId,
                leaseEpoch: row.leaseEpoch,
              };
              const drain = async () => {
                if (accountWorkbench)
                  return drainAccount(context, binding, deadline);
                const startup = requireStartup();
                return vm.stopRunningForUpgrade(
                  binding,
                  randomUUID(),
                  deadline,
                  authorize,
                  async (request, reading) => {
                    const wake = scheduledWake;
                    if (!wake) throw new PersonVmError('ACTIVITY_UNKNOWN');
                    await request.assertStopCurrent(reading);
                    const catalogs = startup.activityCatalogs(
                      request.binding,
                      reading,
                    );
                    const roster = await withBoundedPersonVmWakeAuthorityRead(
                      trustedDatabase,
                      reading,
                      (tx, active) =>
                        readCompletePersonVmWakeRoster(
                          tx,
                          request.binding,
                          catalogs.map(({ endpoint }) => endpoint),
                          false,
                          active,
                        ),
                    );
                    reading.throwIfAborted();
                    if (!roster) throw new PersonVmError('ACTIVITY_UNKNOWN');
                    const plan = await wake.prepareUpgradeStop(
                      { ...request, scheduledRoster: roster },
                      reading,
                    );
                    if (!('ok' in plan))
                      throw new PersonVmError('ACTIVITY_UNKNOWN');
                    if (plan.nextWakeAt !== null && !formal)
                      throw new PersonVmError('RUNTIME_NOT_READY');
                    return {
                      nextWakeAt: plan.nextWakeAt,
                      scheduleFingerprints: plan.scheduleFingerprints,
                      dispatch: (checking, stop) =>
                        wake.dispatchUpgradeStop(
                          request.binding,
                          roster,
                          request.requestId,
                          checking,
                          stop,
                          async (tx, fenced) => {
                            await requireCurrentPlatformAdmin(context, tx);
                            fenced.throwIfAborted();
                          },
                        ),
                    };
                  },
                  async (preparing) => {
                    if (
                      row.phase === 'running' &&
                      startup.isLiveSlottedBinding(binding)
                    ) {
                      const roster = await readActivityRoster(
                        binding,
                        preparing,
                      );
                      if (!startup.activityRosterFits(binding, roster))
                        throw new PersonVmError('RUNTIME_NOT_READY');
                      if (
                        !startup.activityRosterIsCurrent(
                          binding,
                          roster,
                          preparing,
                        )
                      )
                        await admission.withActivityRosterEntry(
                          binding,
                          authorize,
                          (active) =>
                            startup.completeActivityRoster(
                              binding,
                              activityRosterAuthority(
                                binding,
                                async (tx, checking) => {
                                  await requireCurrentPlatformAdmin(
                                    context,
                                    tx,
                                  );
                                  checking.throwIfAborted();
                                },
                              ),
                              authorize,
                              active,
                            ),
                          preparing,
                        );
                      // Once we have started a native owner for inspection, do
                      // not claim the physical lease while it needs the gateway.
                      // The ordinary stop still rechecks native and SQL facts.
                      if (startup.openedActivityOwnerForStop(binding)) {
                        const sample = await bound?.nativeActivity?.observe(
                          binding,
                          preparing,
                          'inspection',
                        );
                        if (
                          sample?.activity.state !== 'known' ||
                          sample.coverage.state === 'unknown' ||
                          sample.activeScheduleDeliveries !== 0
                        )
                          throw new PersonVmError('ACTIVITY_UNKNOWN');
                      }
                    }
                  },
                );
              };
              for (;;) {
                deadline.throwIfAborted();
                await authorize(deadline);
                await assertNoCommittedWake(deadline);
                try {
                  await drain();
                  break;
                } catch (error) {
                  if (accountWorkbench) {
                    await waitForAccountActivity(error);
                    continue;
                  }
                  if (
                    !(error instanceof PersonVmError) ||
                    ![
                      'VM_ACTIVE',
                      'ACTIVITY_UNKNOWN',
                      'LEASE_CONFLICT',
                    ].includes(error.code) ||
                    deadline.aborted
                  )
                    throw error;
                  await assertNoCommittedWake(deadline);
                  await sleep(1000, undefined, {
                    signal: deadline,
                    ref: false,
                  });
                }
              }
              // A joined stop can publish a wake while it is recovered.
              await assertNoCommittedWake(deadline);
            }
            if (input.workerUpgradeActive?.())
              throw new PersonVmUpgradeBlocked('VM_ACTIVE', 'CURRENT_ACTIVE');
            const verifying = accountWorkbench ? deadline : active;
            if (accountWorkbench) {
              await reconcileUpgradeReceipts(context, verifying);
              await readAccountUpgradeBatch(trustedDatabase, verifying, null);
            }
            if ((await store.listUpgradeCandidates(verifying)).length)
              throw new PersonVmError('CLEANUP_INCOMPLETE');
            // Recovery of a joined stop can publish a previously invisible
            // wake without preparing a plan during this drain attempt.
            await assertNoCommittedWake(verifying);
            const wake = await readUpgradeWake(verifying);
            const receipt = Object.freeze({
              stopped: candidates.length,
              ...(wake && { wake }),
              expiresAt: new Date(
                Date.now() + UPGRADE_HANDOFF_MS,
              ).toISOString(),
            });
            upgradeHandoff = setTimeout(resume, UPGRADE_HANDOFF_MS).unref();
            return (upgradeDrained = receipt);
          } finally {
            upgradeDraining = false;
            if (!upgradeDrained) resume();
          }
        },
        deletePersonVm(
          context: RequestContext,
          request: PlatformVmDeletionRequest,
          signal: AbortSignal,
        ) {
          return own(() =>
            withLinkedAbortSignal([signal, lifetime], (active) =>
              vm.deleteForPlatform(context, request, active),
            ),
          );
        },
        async assertWorkerShutdownSafe(
          signal: AbortSignal,
          drainExpiresAt?: string,
        ) {
          signal.throwIfAborted();
          if (
            drainExpiresAt !== undefined &&
            upgradeDrained?.expiresAt !== drainExpiresAt
          )
            throw new PersonVmError('RUNTIME_NOT_READY');
          if (gracefulStop) return;
          if (upgradeDraining || shutdownChecking || upgradeMaintenancePending)
            throw new PersonVmError('LEASE_CONFLICT');
          if (upgradeDrained) {
            // A signal may complete an already claimed shutdown. It cannot
            // consume a release receipt before the launcher records its intent.
            if (drainExpiresAt === undefined)
              throw new PersonVmError('RUNTIME_NOT_READY');
            shutdownChecking = true;
            const receipt = upgradeDrained;
            try {
              if (accountWorkbench)
                await withLinkedAbortSignal(
                  [signal],
                  async (current) => {
                    await reconcileAccountUpgradeReceipts(
                      trustedDatabase,
                      current,
                    );
                    await readAccountUpgradeBatch(
                      trustedDatabase,
                      current,
                      null,
                    );
                  },
                  {
                    timeoutMs: Math.max(
                      0,
                      Date.parse(receipt.expiresAt) - Date.now(),
                    ),
                  },
                );
              if ((await store.listUpgradeCandidates(signal)).length)
                throw new PersonVmError('CLEANUP_INCOMPLETE');
              await assertNoCommittedWake(signal);
              if (
                receipt.wake &&
                !isDeepStrictEqual(await readUpgradeWake(signal), receipt.wake)
              )
                throw new PersonVmError('ACTIVITY_UNKNOWN');
              if (
                upgradeDrained !== receipt ||
                Date.now() >= Date.parse(receipt.expiresAt)
              )
                throw new PersonVmError('RUNTIME_NOT_READY');
              clearTimeout(upgradeHandoff);
              gracefulStop = true;
              return;
            } finally {
              shutdownChecking = false;
            }
          }
          // An expired or failed release attempt cannot be treated as an
          // ordinary process shutdown and bypass the whole-host drain.
          if (upgradeShutdownRequiresReceipt)
            throw new PersonVmError('RUNTIME_NOT_READY');
          shutdownChecking = true;
          pauseIdle = true;
          let reopen: (() => void) | undefined;
          try {
            if (inspectingIdle.size || accountWorkbench?.stoppingIdle())
              throw new PersonVmError('ACTIVITY_UNKNOWN');
            await assertNoCommittedWake(signal);
            await scheduledWake?.pause(signal);
            await pauseAccountDiskPool(signal);
            signal.throwIfAborted();
            // The current wake may already own the next epoch. Let it join
            // before closing the startup path it still needs.
            reopen = vm.fenceWorkerStartup();
            await vm.settleRetainedStartupMounts(signal);
            for (const { binding } of ownedVms.values()) {
              await admission.recoverJoinedPermits(binding.personId, signal);
              await vm.recoverStoppedEntryWork(binding, signal);
              await vm.assertWorkerShutdownSafe(binding, signal);
            }
            await assertNoCommittedWake(signal);
            gracefulStop = true;
          } catch (error) {
            pauseIdle = false;
            reopen?.();
            scheduledWake?.resume();
            accountDiskPool?.resume();
            throw error;
          } finally {
            shutdownChecking = false;
          }
        },
        close,
        recoverModelOwner,
        modelOwnerMaintenancePending: () =>
          modelRecovery !== undefined || uncertainPreparation.size > 0,
      });
    } finally {
      finishConstruction();
    }
  })();
  return construction.catch(async (primary: unknown) => {
    try {
      await close();
    } catch (cleanup) {
      throw new AggregateError(
        [primary, cleanup],
        'PERSON_VM_HOST_CONSTRUCTION_FAILED',
      );
    }
    if (primary instanceof ProductionHostConfigurationUnavailable)
      throw new ProductionPersonVmHostUnavailable(
        'HOST_CONFIGURATION_UNAVAILABLE',
      );
    if (primary instanceof ProductionPersonVmArtifactsUnavailable)
      throw new ProductionPersonVmHostUnavailable(
        'PERSON_VM_ARTIFACTS_UNAVAILABLE',
      );
    throw primary;
  });
}
