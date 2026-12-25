import { createProductionNativeModelExecution } from './person-vm/production-native-model-execution.js';
import { createProductionPersonVmSources } from './person-vm/production-sources.js';
import { createProductionPersonVmDeleteHttp } from './person-vm/production-delete-http.js';
import { accountUpgradeAdmission } from './person-vm/host-lifecycle/account-upgrade-drain.js';
import {
  openProductionRecoverySocket,
  productionMaintenanceFailureCode,
  type ProductionShutdownStatus,
} from './person-vm/production-recovery-socket.js';
import { PersonVmError } from '@allrice/person-vm';
import type { RequestContext } from '@allrice/contracts';
import { LocalStorageAdapter } from '@allrice/storage';
import { installDshCloseObservationIdentity } from './harness/dsh-close-observer.js';
import { observeDshWorkerCloseIdentity } from './harness/dsh-worker-close-identity.js';
import { processNextReference } from './reference-processing.js';
import { startCloudProjectPreviewTransport } from './cloud-runner/project-preview-transport.js';
import {
  cloudArchitectureTranslationProblem,
  configuredCloudCommandRuntimeLimits,
  runtimeFeatureEnabled,
} from '@allrice/contracts';
import { startExecutionPressureLog } from './execution-pressure.js';
import { detectWorkerCapacity } from './worker-capacity.js';
import {
  claimUnderMemoryGate,
  createMemoryGate,
  memoryGateSettings,
  waitForVmStartupMemory,
} from './memory-gate.js';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { closeOfficePreviewRuntime } from '@allrice/office-runtime/preview';
import { createThreadTrajectoryHttp } from './thread-diagnostics/http.js';
import { cleanStoppedThreadJournalScratch } from './thread-diagnostics/source.js';
import { recordThreadDiagnostic } from '@allrice/database/thread-diagnostics';
import { createNativeRunDiagnosticsHttpHandler } from './native-run-diagnostics-http.js';
import { createDEntryHttpHandler, dEntryHttpDefaults } from './d-entry/http.js';
import { createDEntryAccountWorkbenchHandlers } from './d-entry/account-workbench-http.js';
import { createScienceCitationRecheckHttp } from './science/board-citation-recheck.js';
import { assertDEntryCutoverOpen } from '@allrice/database';
import {
  createDEntryPageRequests,
  dEntryPageHistory,
} from './d-entry/principal-requests.js';
import { createDEntryPageMux } from './d-entry/principal-profile-mux.js';
import { createDEntryPageRpc } from './d-entry/principal-page-rpc.js';
import { createDEntryProfile } from './d-entry/profile.js';
import { createDEntryMuxHandler } from './d-entry/mux.js';
import { createSidebarBrowserWorkerSocket } from './browser-control/sidebar-socket.js';
import {
  recoverDEntryBrowserStartCancellations,
  recoverSidebarBrowserStops,
} from './browser-control/sidebar-recovery.js';
import { ownsDEntryBrowserWorkspace } from './browser-control/d-entry-workspace.js';
import { createWorkerCurrentBusinessRuntime } from './business-runtime/current-producer.js';
import {
  createProductionPersonVmHost,
  ProductionPersonVmHostUnavailable,
  type ProductionPersonVmHost,
} from './person-vm/production-host.js';
import { startCurrentDEntryPersonVmHost } from './person-vm/start-dentry-person-vm-host.js';
import { createWorkerReadinessResponder } from './worker-readiness.js';
import { createMcpServicesManagementHttp } from './mcp-services/management-http.js';

import {
  DSH_INSTALLED_DISTRIBUTION,
  NATIVE_JOURNAL_CONTRACT,
  UuidSchema,
  makeHealthResponse,
} from '@allrice/contracts';
import {
  authenticatePlatformSession,
  requireCurrentPlatformAdmin,
  runMaintenanceExecutionTick,
  processFolderTriggerEvents,
  claimNextJob,
  closeDatabase,
  initializeAccountPgReaders,
  maintainQueue,
  listenForReadyJobs,
  probeReadyJobs,
  recoverPlatformQualityOccurrences,
  collectPendingMemorySources,
  queueSummary,
  recoverCodexAuthorizationFlows,
  recordCodexProviderStatus,
  replaceWorkerDshRuntimeInventory,
  syncAutomationRuns,
  recordWorkerCapabilities,
  removeWorkerCapabilities,
  readServiceBuildIdentity,
  productionAdmissionOpen,
  readDevMaintenance,
  installDevProducerLifecycle,
  readDevProducerLifecycle,
  assertNativeJournalContractCovers,
  readNativeJournalContractHighWater,
  recordNativeJournalContract,
  type DevProducerContext,
} from '@allrice/database';
import { accountControlDiagnostic } from './native-web/startup-diagnostic.js';

import {
  CodexAuthorizationBroker,
  probeDshCodexProvider,
} from './codex-auth-broker.js';
import { executeClaimedJob } from './runtime.js';
import { createCoalescedTick, startQueueWakeups } from './queue-wakeup.js';
import { createWorkerDatabaseReadiness } from './worker-database-readiness.js';
import { createWorkerJournalAdmission } from './worker-journal-admission.js';
import {
  installDshNativeArtifact,
  checkedDshNativeLaunch,
  checkRetiredDshNativeSettings,
} from './harness/dsh-native-artifact.js';
import { configuredDshNativeLaunch } from './harness/dsh/runtime-pool.js';
import { fileURLToPath } from 'node:url';
import { closeHarnessAdapters, getHarnessRouter } from './harness/router.js';
import {
  canFinishWorkerAfterModelRecovery,
  closeWorkerResources,
  ownWorkerHttpSockets,
  startWorkerShutdownTask,
  WorkerShutdownError,
} from './worker-shutdown.js';
import {
  verifyWorkerDshRuntimeClosure,
  DshWorkerCloseError,
} from './harness/dsh-worker-close.js';
import { executeNextPlatformEmployeeTest } from './platform-employee-tests.js';
import { executeNextMcpDiscovery } from './mcp/lifecycle.js';
import { recoverMcpRuntimeOperations } from './mcp/executor.js';
import {
  recoverCloudCommandOperations,
  stopCloudProjectServices,
} from './cloud-runner/executor.js';
import { readWorkerCapabilities } from './harness/runtime-capabilities.js';
import { refreshManagedCloudEnvironments } from './managed-cloud-environments.js';
import { workerProducerRunner } from './dev-producer.js';
import { runMaintenanceReportingProducer } from './maintenance-reporting.js';
import {
  captureMaintenanceDiagnosticRuntime,
  runMaintenanceDiagnosisTick,
} from './maintenance-diagnosis.js';

import { createWorkerStartupObservation } from './startup-observation.js';
import {
  configuredNativeOnceControlSource,
  configuredNativeRecurringControlSource,
  createNativeOnceWorkerService,
} from './native-schedule-once-loader.js';

// An x64 Node translated by Rosetta would select the amd64 cloud toolchain on an
// Apple-silicon host (MET-216): refuse to start instead of running emulated.
configuredCloudCommandRuntimeLimits();
if (runtimeFeatureEnabled('ALLRICE_CLOUD_RUNNER_ENABLED')) {
  const problem = cloudArchitectureTranslationProblem();
  if (problem) throw new Error(problem);
}
const startup = createWorkerStartupObservation();
const port = Number(process.env.ALLRICE_WORKER_PORT ?? 3101);
const listenHost = process.env.ALLRICE_WORKER_HOST?.trim() ?? '0.0.0.0';
if (!listenHost)
  throw new Error('ALLRICE_WORKER_HOST must be a listen address');
function integerSetting(
  name: string,
  fallback: number,
  min: number,
  max: number,
) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

const readinessIntervalMs = 5000;
const codexProviderStatusIntervalMs = 30_000;
const dshRuntimeInventoryIntervalMs = 5_000;
const pollIntervalMs = integerSetting(
  'ALLRICE_WORKER_POLL_INTERVAL_MS',
  1000,
  100,
  60_000,
);
// MET-223: LISTEN/NOTIFY wakeups only add earlier ticks; '0' falls back to
// the poll alone. The poll keeps its interval because the same tick also runs
// maintainQueue (lease expiry, retry release) and covers lost announcements.
const queueWakeupEnabled =
  integerSetting('ALLRICE_WORKER_QUEUE_WAKEUP', 1, 0, 1) === 1;
const queueWakeupProbeMs = integerSetting(
  'ALLRICE_WORKER_QUEUE_WAKEUP_PROBE_MS',
  30_000,
  1_000,
  600_000,
);
const queueWakeupTimeoutMs = integerSetting(
  'ALLRICE_WORKER_QUEUE_WAKEUP_TIMEOUT_MS',
  10_000,
  1_000,
  120_000,
);
const leaseMs = integerSetting(
  'ALLRICE_WORKER_LEASE_MS',
  30_000,
  1_000,
  300_000,
);
const heartbeatMs = integerSetting(
  'ALLRICE_WORKER_HEARTBEAT_MS',
  Math.max(500, Math.floor(leaseMs / 3)),
  250,
  Math.max(250, leaseMs - 100),
);
process.env.ALLRICE_SERVICE_ROLE = 'worker';
const capacity = detectWorkerCapacity();
const concurrency = capacity.concurrency;
const memoryGate = createMemoryGate({ settings: memoryGateSettings() });
const workerId = UuidSchema.parse(
  process.env.ALLRICE_WORKER_ID ?? randomUUID(),
);
const executionRoot = process.env.ALLRICE_EXECUTION_ROOT ?? '.local/executions';
const codexAuthorizationBroker = new CodexAuthorizationBroker(
  workerId,
  executionRoot,
);
const serviceBuildIdentity = await startup.run('service_identity', (observe) =>
  readServiceBuildIdentity('worker', { bootId: startup.bootId, observe }),
);
// The expected content ID comes from the reviewed deployment/image release,
// not the manifest's own claim. Verify before any producer can consume work.
const nativeArtifact = await startup.run('native_primary', (observe) =>
  installDshNativeArtifact({
    root: fileURLToPath(new URL('../../..', import.meta.url)),
    expectedId:
      serviceBuildIdentity?.version === 2
        ? serviceBuildIdentity.dshNativeArtifactId
        : (process.env.ALLRICE_DSH_NATIVE_ARTIFACT_ID ?? ''),
    observe,
    ...(serviceBuildIdentity
      ? {
          sourceSha: serviceBuildIdentity.sourceSha,
          sourceTree: serviceBuildIdentity.sourceTree,
        }
      : {}),
  }),
);
// Provider probes/authentication also use the configured profile before a Run
// reaches the pool. Reject unapproved deployment overrides before producers.
await startup.run('native_launch_policy', () => {
  checkedDshNativeLaunch(configuredDshNativeLaunch());
  if (nativeArtifact.generation !== DSH_INSTALLED_DISTRIBUTION.generation)
    throw Error('DSH_NATIVE_ARTIFACT_GENERATION');
  const ignored = checkRetiredDshNativeSettings();
  if (ignored.length)
    console.info('[MET-221] ignoring retired native settings', ignored);
});
if (process.argv[2] === '--verify-managed-resign-startup') {
  try {
    if (
      !serviceBuildIdentity ||
      serviceBuildIdentity.sourceSha !== process.env.ALLRICE_RELEASE_SHA
    )
      throw Error('DSH_NATIVE_RESIGN_STARTUP_IDENTITY');
    const journal = await readNativeJournalContractHighWater();
    assertNativeJournalContractCovers(
      NATIVE_JOURNAL_CONTRACT,
      journal.highWater,
    );
    const signal = AbortSignal.timeout(30_000);
    await initializeAccountPgReaders(signal);
    await queueSummary(signal);
    console.info(
      'verified-managed-resign worker ' + serviceBuildIdentity.sourceSha,
    );
  } finally {
    await closeDatabase();
  }
  process.exit(0);
}
// Keep the predecessor rollback-compatible while the candidate is staged.
const journalAdmission = createWorkerJournalAdmission({
  contract: NATIVE_JOURNAL_CONTRACT,
  installationOpen: productionAdmissionOpen,
  read: readNativeJournalContractHighWater,
  record: () => recordNativeJournalContract(NATIVE_JOURNAL_CONTRACT),
});
await startup.run('native_journal_contract', async () => {
  await journalAdmission.verify();
  await journalAdmission.activate();
});
const workerAdmissionOpen = journalAdmission.open;
const workerJournalStatus = journalAdmission.status;
const nativeCloseIdentity = await observeDshWorkerCloseIdentity({
  workerId,
  workerBootId: startup.bootId,
  entrypoint: import.meta.url,
  nativeArtifactId: nativeArtifact.artifactId,
  serviceBuildIdentity,
});
installDshCloseObservationIdentity(nativeCloseIdentity.identity);
console.info('[MET-195] worker native close identity', nativeCloseIdentity);
const nativeOnceControlSource = configuredNativeOnceControlSource();
startup.mark('verification_checks_completed');
const producerLifecycle = await startup.run('producer_lifecycle', () =>
  installDevProducerLifecycle('worker'),
);
// MET-223: a timer delivery dispatches its occurrence now; the automation poll
// stays the fallback.
const nativeOnceControl = createNativeOnceWorkerService({
  workerId,
  source: nativeOnceControlSource,
  readMaintenance: readDevMaintenance,
  onDelivery: () => requestAutomationTick(),
});
const nativeRecurringControl = createNativeOnceWorkerService({
  workerId,
  source: configuredNativeRecurringControlSource(),
  readMaintenance: readDevMaintenance,
  onDelivery: () => requestAutomationTick(),
});
const nativeScheduleControls = [nativeOnceControl, nativeRecurringControl];
const maintenanceDiagnosticRuntime =
  process.env.ALLRICE_MAINTENANCE_CENTRAL_ENABLED === '1'
    ? await startup.run('maintenance_diagnostics', () =>
        captureMaintenanceDiagnosticRuntime(serviceBuildIdentity),
      )
    : null;

const stopPressureLog = startExecutionPressureLog(
  executionRoot,
  workerId,
  capacity,
  startup.bootId,
);
// A closed-gate probe does not acknowledge writer or scheduler admission.
let admittedOnReadyProbe = false;
const workerAdmissionReady = () =>
  admittedOnReadyProbe && workerAdmissionOpen();
const readiness = createWorkerDatabaseReadiness(
  async (signal) => {
    try {
      await initializeAccountPgReaders(signal);
    } catch (error) {
      const diagnostic = accountControlDiagnostic(error, signal);
      console.warn('[worker] account PG reader readiness failed', diagnostic);
      throw Error(
        diagnostic.errorCode ?? 'ACCOUNT_PG_READER_READINESS_UNAVAILABLE',
      );
    }
    await queueSummary(signal);
    signal.throwIfAborted();
    const previouslyAdmitted = workerAdmissionOpen();
    await journalAdmission.activate();
    const admitted = workerAdmissionOpen();
    if (admitted) {
      if (!previouslyAdmitted) refreshDshRuntimeInventory();
      for (const control of nativeScheduleControls)
        if (control.enabled) await control.admissionOpen(signal);
    }
    signal.throwIfAborted();
    admittedOnReadyProbe = admitted;
  },
  () => queueTicks.request(),
);
let stopping = false;
const runProducer = workerProducerRunner(
  producerLifecycle,
  () => stopping || !workerAdmissionOpen(),
);
// Idle DSH close writes durable close receipts; never start one unready.
getHarnessRouter().setIdleCloseGate(
  () => readiness.ready && !stopping && workerAdmissionOpen(),
);
const maintenanceReportingAborter = new AbortController();
let platformEmployeeTestTask: Promise<void> | null = null;
const activeExecutions = new Set<Promise<void>>();
const activeAborters = new Set<() => void>();
let platformEmployeeTestAborter: AbortController | null = null;
const mcpDiscoveryAborter = new AbortController();
let mcpDiscoveryTask: Promise<void> | null = null;
let cloudRecoveryTask: Promise<void> | null = null;
let managedCloudTask: Promise<unknown> | null = null;
function managedCloudTick() {
  if (
    managedCloudTask ||
    stopping ||
    !readiness.ready ||
    !runtimeFeatureEnabled('ALLRICE_RUNTIME_POLICY_ENABLED')
  )
    return;
  managedCloudTask = runProducer('managed_cloud', () =>
    refreshManagedCloudEnvironments(workerId),
  )
    .catch(() => console.error('[MET-159] managed cloud preparation failed'))
    .finally(() => {
      managedCloudTask = null;
    });
}
let mcpRecoveryTask: Promise<void> | null = null;
function mcpRecoveryTick() {
  if (mcpRecoveryTask || stopping || !readiness.ready) return;
  mcpRecoveryTask = runProducer('mcp_recovery', () =>
    recoverMcpRuntimeOperations(),
  )
    .then(() => undefined)
    .catch(() => {
      console.error('[P16] MCP recovery failed');
    })
    .finally(() => {
      mcpRecoveryTask = null;
    });
}
function cloudRecoveryTick() {
  if (cloudRecoveryTask || stopping || !readiness.ready) return;
  cloudRecoveryTask = runProducer('cloud_recovery', async () => {
    await recoverDEntryBrowserStartCancellations().catch(() =>
      console.error('[browser] start cancellation recovery unavailable'),
    );
    await recoverSidebarBrowserStops(ownsDEntryBrowserWorkspace).catch(() =>
      console.error('[browser] stop recovery unavailable'),
    );
    await recoverCloudCommandOperations();
  })
    .then(() => undefined)
    .catch(() => {
      console.error('[P15] cloud recovery failed');
    })
    .finally(() => {
      cloudRecoveryTask = null;
    });
}
function mcpDiscoveryTick() {
  if (
    mcpDiscoveryTask ||
    stopping ||
    !readiness.ready ||
    !runtimeFeatureEnabled('ALLRICE_CLOUD_MCP_ENABLED')
  )
    return;
  mcpDiscoveryTask = runProducer('mcp_discovery', () =>
    executeNextMcpDiscovery({
      workerId,
      signal: mcpDiscoveryAborter.signal,
    }),
  )
    .then(() => undefined)
    .catch(() => {
      console.error('[P16] MCP discovery failed');
    })
    .finally(() => {
      mcpDiscoveryTask = null;
    });
}

let codexProbeTask: Promise<void> | null = null;
let firstProviderProbe = true;
function refreshCodexProviderStatus() {
  if (codexProbeTask || stopping) return codexProbeTask;
  const observation = firstProviderProbe
    ? startup.start('provider_probes')
    : undefined;
  firstProviderProbe = false;
  let admitted = false;
  codexProbeTask = runProducer('provider_probe', async () => {
    admitted = true;
    await mkdir(executionRoot, { recursive: true, mode: 0o700 });
    for (const slot of [1, 2] as const) {
      const codex = await probeDshCodexProvider(executionRoot, slot);
      await recordCodexProviderStatus(codex, slot);
    }
  })
    .then(() => {
      if (admitted) observation?.complete();
      else observation?.skip();
    })
    .catch((error) => {
      observation?.fail(error);
      console.error('[M5] Codex provider probe failed', {
        message: error instanceof Error ? error.message : 'codex_probe_failed',
      });
    })
    .finally(() => {
      codexProbeTask = null;
    });
  return codexProbeTask;
}

let codexAuthorizationTask: Promise<void> | null = null;
let codexAuthorizationRecovered = false;
async function recoverProviderAuthorization() {
  if (codexAuthorizationRecovered) return;
  await recoverCodexAuthorizationFlows();
  codexAuthorizationRecovered = true;
}
function codexAuthorizationTick() {
  if (
    codexAuthorizationTask ||
    stopping ||
    !readiness.ready ||
    codexAuthorizationBroker.hasUnconfirmedClose()
  )
    return;
  codexAuthorizationTask = runProducer('provider_authorization', async () => {
    await recoverProviderAuthorization();
    await codexAuthorizationBroker.tick(
      () => !stopping && workerAdmissionOpen(),
    );
  })
    .catch(() => console.error('[MET-167] authorization lifecycle failed'))
    .finally(() => {
      codexAuthorizationTask = null;
    });
}

let dshInventoryTask: Promise<void> | null = null;
function refreshDshRuntimeInventory() {
  if (stopping || dshInventoryTask || !workerAdmissionOpen()) return;
  dshInventoryTask = runProducer('runtime_inventory', async () => {
    const results = await Promise.allSettled([
      Promise.resolve().then(() =>
        recordWorkerCapabilities(readWorkerCapabilities(workerId)),
      ),
      replaceWorkerDshRuntimeInventory({
        workerId,
        // This registry owns chat sessions. Private background adapters are
        // scoped to their leased Job and closed with its isolated directory.
        runtimes: getHarnessRouter()
          .runtimeInventory()
          .flatMap((runtime) =>
            runtime.sessionId === null
              ? []
              : [{ ...runtime, sessionId: runtime.sessionId }],
          ),
      }),
    ]);
    if (results.some((result) => result.status === 'rejected'))
      console.error('[MET-90] DSH runtime inventory sync failed');
  })
    .catch(() => {
      console.error('[MET-90] DSH runtime inventory admission failed');
    })
    .finally(() => {
      dshInventoryTask = null;
    });
}

const httpAborter = new AbortController();
const storageRoot = process.env.ALLRICE_STORAGE_ROOT ?? '.local/storage';
let personVmRecovery: () => string = () => 'pending';
let personVmWakeReadyForMs = () => 0;
let localMaintenanceReady = false;
const personVmHost = startCurrentDEntryPersonVmHost(
  httpAborter.signal,
  (lane) => {
    const execution = createProductionNativeModelExecution(
      new LocalStorageAdapter(storageRoot),
      undefined,
      { workerId, storageRoot },
    );
    return createProductionPersonVmHost({
      lifetime: httpAborter.signal,
      sources: createProductionPersonVmSources(execution),
      workerUpgradeActive: () => activeExecutions.size > 0,
      admissionOpen: workerAdmissionOpen,
      ...(lane === 'account' && {
        account: {
          prepareGuestModelAdapter: execution.prepareGuestModelAdapter,
          accountWebSearchEnabled: execution.accountWebSearchEnabled,
          finalizedJournalHighWater: journalAdmission.highWater,
          waitForStartupMemory: (signal, alreadyReady) =>
            waitForVmStartupMemory(memoryGate, signal, alreadyReady),
        },
      }),
    });
  },
).then(
  (host) => {
    personVmRecovery = () => host.recoveryState();
    personVmWakeReadyForMs = () => host.wakeReadyForMs();
    return { state: 'installed' as const, host };
  },
  (error: unknown) => {
    // The constructor joins rollback before rejecting; an aggregate rollback
    // failure cannot certify the absence of an owner.
    if (!(error instanceof AggregateError))
      personVmRecovery = () => 'uninstalled';
    console.info('[MET-273] person VM Host unavailable', {
      code:
        error instanceof ProductionPersonVmHostUnavailable
          ? error.code
          : 'HOST_CONSTRUCTION_UNCONFIRMED',
    });
    return { state: 'uninstalled' as const, error };
  },
);
/** Internal maintenance only. The Host checks a current platform administrator
 * and actual physical proof from its own dedicated upstream dispatcher. */
export async function recoverProductionPersonVmModelOwner(
  context: RequestContext,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const result = await personVmHost;
  signal.throwIfAborted();
  if (result.state !== 'installed')
    throw new ProductionPersonVmHostUnavailable('MODEL_RECOVERY_UNAVAILABLE');
  const released = await result.host.recoverModelOwner(context, signal);
  const receipt = shutdownStatus;
  if (
    stopping &&
    receipt?.state === 'drain-failed' &&
    receipt.reason !== 'WORKER_SHUTDOWN_TIMEOUT' &&
    !result.host.modelOwnerMaintenancePending() &&
    canFinishWorkerAfterModelRecovery(
      await shutdownTask?.catch((error: unknown) => error),
    )
  ) {
    shutdownStatus = undefined;
    const endpoint = recoveryEndpoint;
    // This request owns the socket until it returns. Join it outside the
    // handler before closing the pool shared by other maintenance requests.
    void (async () => {
      try {
        if (endpoint) await (await endpoint).close();
        if (recoveryEndpoint === endpoint) recoveryEndpoint = undefined;
        await recordThreadDiagnostic.close();
        await closeDatabase();
        process.exitCode = 0;
      } catch {
        shutdownStatus = receipt;
        if (recoveryEndpoint === endpoint) recoveryEndpoint = undefined;
        console.error('[MET-273] Worker closure after recovery is unconfirmed');
        await keepLocalShutdownMaintenance(result.host);
      }
    })();
  }
  return released;
}
const threadTrajectoryHttp = createThreadTrajectoryHttp(async () => {
  const vm = await personVmHost;
  return vm.state === 'installed' ? vm.host.threadTrajectory : undefined;
}, httpAborter.signal);
const threadScratchCleanup = cleanStoppedThreadJournalScratch().catch(() => {
  console.warn('[thread-diagnostics] abandoned scratch cleanup failed');
});
const nativeRunDiagnosticsHttp = createNativeRunDiagnosticsHttpHandler(
  undefined,
  undefined,
  httpAborter.signal,
);
const respondWorkerReadiness = createWorkerReadinessResponder();
const currentBusiness = createWorkerCurrentBusinessRuntime({
  lifetime: httpAborter.signal,
});
const dEntryDependencies = {
  ...dEntryHttpDefaults,
  identity: currentBusiness.identity,
  assertLegacyCutover: () => assertDEntryCutoverOpen('legacy'),
};
const dEntryHttp = createDEntryHttpHandler(
  dEntryDependencies,
  httpAborter.signal,
);
const dEntryAccount = createDEntryAccountWorkbenchHandlers(httpAborter.signal);
const mcpServicesManagement = createMcpServicesManagementHttp(
  httpAborter.signal,
);
const scienceCitationRecheck = createScienceCitationRecheckHttp(
  httpAborter.signal,
);
const dEntryMux = createDEntryMuxHandler(
  dEntryDependencies,
  httpAborter.signal,
);
const dEntryPages = createDEntryPageRequests({
  ...dEntryDependencies,
  ...dEntryPageHistory,
});
const dEntryPageMux = createDEntryPageMux(dEntryPages, httpAborter.signal);
const dEntryPageRpc = createDEntryPageRpc(
  dEntryPages,
  dEntryDependencies.authenticate,
  httpAborter.signal,
);
const dEntryProfile = createDEntryProfile(dEntryPages, httpAborter.signal);
const personVmDeleteHttp = createProductionPersonVmDeleteHttp({
  authenticate: authenticatePlatformSession,
  lifetime: httpAborter.signal,
  async execute(context, request, signal) {
    const result = await personVmHost;
    signal.throwIfAborted();
    if (result.state !== 'installed')
      throw new PersonVmError('RUNTIME_NOT_READY');
    return result.host.deletePersonVm(context, request, signal);
  },
});
const server = createServer(async (request, response) => {
  if (
    (stopping || upgradeQuiescing() || !workerAdmissionOpen()) &&
    !request.url?.startsWith('/health/')
  ) {
    response.writeHead(503, { connection: 'close' }).end();
    return;
  }
  if (
    request.url === '/internal/mcp-services' &&
    (await mcpServicesManagement(request, response))
  )
    return;
  if (await personVmDeleteHttp.handle(request, response)) return;
  if (await dEntryProfile.handle(request, response)) return;
  if (await dEntryPageRpc.handle(request, response)) return;
  if (await dEntryAccount.handle(request, response, stopping)) return;
  if (await scienceCitationRecheck(request, response, stopping)) return;
  if (await dEntryHttp(request, response, stopping)) return;
  if (await threadTrajectoryHttp(request, response, stopping)) return;
  if (await nativeRunDiagnosticsHttp(request, response, stopping)) return;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  if (/^[a-f0-9]{40}$/.test(process.env.ALLRICE_RELEASE_SHA ?? ''))
    response.setHeader(
      'x-allrice-release-sha',
      process.env.ALLRICE_RELEASE_SHA!,
    );

  if (request.url === '/health/live') {
    response.statusCode = 200;
    response.end(JSON.stringify(makeHealthResponse('worker', 'live')));
    return;
  }

  if (request.url === '/health/ready') {
    if (productionAdmissionOpen() && !workerAdmissionReady() && !stopping)
      void readiness.refresh(true);
    await respondWorkerReadiness(
      response,
      async () => {
        let maintenance;
        try {
          maintenance = await readDevMaintenance();
          if (workerAdmissionOpen())
            for (const control of nativeScheduleControls)
              await control.observeMaintenance(maintenance);
        } catch {
          await Promise.allSettled(
            nativeScheduleControls.map((control) => control.stop()),
          );
          return () =>
            makeHealthResponse(
              'worker',
              'not_ready',
              'dev_maintenance_unavailable',
            );
        }
        return () => {
          const nativeOnceStatus = nativeOnceControl.status();
          const nativeOnceBlocked =
            nativeOnceStatus.state === 'blocked' ||
            (nativeOnceStatus.state === 'cold' &&
              'lastFault' in nativeOnceStatus &&
              nativeOnceStatus.lastFault?.phase === 'initialization');
          const nativeOnceRestartRequired =
            nativeOnceControl.enabled &&
            nativeOnceStatus.state === 'closed' &&
            (!maintenance || maintenance.state === 'open');
          const nativeRecurringStatus = nativeRecurringControl.status();
          const nativeRecurringBlocked =
            nativeRecurringStatus.state === 'blocked' ||
            (nativeRecurringStatus.state === 'cold' &&
              'lastFault' in nativeRecurringStatus &&
              nativeRecurringStatus.lastFault?.phase === 'initialization');
          const nativeRecurringRestartRequired =
            nativeRecurringControl.enabled &&
            nativeRecurringStatus.state === 'closed' &&
            (!maintenance || maintenance.state === 'open');
          const admitted = workerAdmissionReady();
          const admissionPending = productionAdmissionOpen() && !admitted;
          const ready =
            !stopping &&
            readiness.ready &&
            !admissionPending &&
            (serviceBuildIdentity?.version !== 2 ||
              (localMaintenanceReady &&
                ['host-ready', 'wake-ready', 'drain-required'].includes(
                  personVmRecovery(),
                ))) &&
            !nativeOnceBlocked &&
            !nativeOnceRestartRequired &&
            !nativeRecurringBlocked &&
            !nativeRecurringRestartRequired;
          return {
            ...makeHealthResponse(
              'worker',
              ready ? 'ready' : 'not_ready',
              nativeOnceBlocked
                ? 'native_once_blocked'
                : nativeOnceRestartRequired
                  ? 'native_once_restart_required'
                  : nativeRecurringBlocked
                    ? 'native_recurring_blocked'
                    : nativeRecurringRestartRequired
                      ? 'native_recurring_restart_required'
                      : (readiness.lastError ??
                        (stopping
                          ? 'worker_stopping'
                          : admissionPending
                            ? 'worker_admission_pending'
                            : undefined)),
            ),
            ...(serviceBuildIdentity ? { identity: serviceBuildIdentity } : {}),
            ...(['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(
              request.socket.remoteAddress ?? '',
            ) && {
              personVmRecovery: {
                pid: process.pid,
                state: personVmRecovery(),
                wakeReadyForMs: personVmWakeReadyForMs(),
                admissionReady: admitted && ready,
                maintenanceReady: localMaintenanceReady,
                upgradeQuiescing: upgradeQuiescing(),
              },
            }),
            nativeCloseIdentity,
            nativeArtifact,
            nativeJournalContract: workerJournalStatus(),
            queueWakeup: queueWakeup?.status() ?? { state: 'disabled' },
            ...(nativeOnceControl.enabled
              ? { nativeOnceControl: nativeOnceStatus }
              : {}),
            ...(nativeRecurringControl.enabled
              ? { nativeRecurringControl: nativeRecurringStatus }
              : {}),
            ...(maintenance ? { maintenance } : {}),
            ...(maintenance
              ? { producerLifecycle: readDevProducerLifecycle('worker') }
              : {}),
          };
        };
      },
      () => startup.mark('health_ready'),
    );
    return;
  }

  response.statusCode = 404;
  response.end(JSON.stringify({ error: 'not_found' }));
});

async function runClaimed(jobId: string, leaseToken: string) {
  let abort: () => void = () => undefined;
  activeAborters.add(abort);
  try {
    await executeClaimedJob({
      workerId,
      jobId,
      leaseToken,
      leaseMs,
      heartbeatMs,
      executionRoot,
      stopping: () => stopping,
      onAbortReady(nextAbort) {
        activeAborters.delete(abort);
        abort = nextAbort;
        activeAborters.add(abort);
      },
    });
  } finally {
    activeAborters.delete(abort);
  }
}

const queueTicks = createCoalescedTick(
  async () => {
    await accountUpgradeAdmission.run(runQueueTick);
  },
  () =>
    !stopping &&
    !accountUpgradeAdmission.frozen &&
    readiness.ready &&
    workerAdmissionOpen(),
);
function tick() {
  return queueTicks.tick();
}
async function runQueueTick() {
  try {
    await runProducer(
      'ordinary_consumer',
      async (scope: DevProducerContext) => {
        startup.mark('ordinary_consumer_entered');
        await maintainQueue();
        await claimUnderMemoryGate({
          gate: memoryGate,
          concurrency,
          active: () => activeExecutions.size,
          stopping: () =>
            stopping ||
            accountUpgradeAdmission.frozen ||
            !workerAdmissionOpen(),
          claim: () => claimNextJob(workerId, leaseMs),
          start(job, leaseToken) {
            const execution = scope
              .child(async () => runClaimed(job.id, leaseToken))
              .catch((error: unknown) => {
                console.error('[M5] Worker execution failed', {
                  jobId: job.id,
                  message:
                    error instanceof Error ? error.message : 'unknown error',
                });
              })
              .finally(() => {
                activeExecutions.delete(execution);
                // A freed slot or a released follow-up need not wait a poll.
                queueTicks.request();
              });
            activeExecutions.add(execution);
          },
        });
      },
    );
  } catch (error) {
    readiness.fail(error, 'Unknown queue error');
  }
}

const automationTicks = createCoalescedTick(
  async () => {
    await accountUpgradeAdmission.run(runAutomationTick);
  },
  () =>
    !stopping &&
    !accountUpgradeAdmission.frozen &&
    readiness.ready &&
    workerAdmissionOpen(),
);
function automationTick() {
  return automationTicks.tick();
}
function requestAutomationTick() {
  automationTicks.request();
}
async function runAutomationTick() {
  let admitted = false;
  try {
    // workerProducerRunner swallows maintenance refusal. Observe it outside that
    // wrapper too, so a native Schedule timer cannot outlive closed admission.
    // Its own admission still guards the independent producers below. A once
    // Host fault must not starve existing automations or reference ingestion.
    for (const control of nativeScheduleControls)
      if (control.enabled) {
        await control.admissionOpen().catch((error: unknown) => {
          console.error('[M6] native schedule admission failed', {
            message: error instanceof Error ? error.message : 'unknown error',
          });
        });
      }
    await runProducer('automation', async () => {
      admitted = true;
      if (stopping) return;
      for (const control of nativeScheduleControls)
        await control
          .tick()
          .then((result) => {
            // MET-223: a capped burst continues at once, not a second later.
            if (result?.limitReached) requestAutomationTick();
          })
          .catch((error: unknown) => {
            console.error('[M6] native schedule scheduler failed', {
              message: error instanceof Error ? error.message : 'unknown error',
            });
          });
      if (stopping) return;
      await processNextReference(storageRoot);
      await syncAutomationRuns();
      await processFolderTriggerEvents(Math.max(1, concurrency));
      const limit = Math.max(1, concurrency);

      await collectPendingMemorySources({ limit });
      const recovered = await recoverPlatformQualityOccurrences(limit);
      if (recovered > 0) {
        console.info('[M6] recovered quality occurrences', {
          count: recovered,
        });
      }
    });
    if (!admitted)
      await Promise.all(
        nativeScheduleControls.map((control) => control.stop()),
      );
  } catch (error) {
    console.error('[M6] automation scheduler failed', {
      message: error instanceof Error ? error.message : 'unknown error',
    });
  }
}

let maintenanceReportingTask: Promise<void> | null = null;
let maintenanceDiagnosisNextAt = 0;
function maintenanceReportingTick() {
  if (
    maintenanceReportingTask ||
    stopping ||
    !readiness.ready ||
    (!process.env.ALLRICE_MAINTENANCE_CONNECTION_FILE &&
      !maintenanceDiagnosticRuntime)
  )
    return;
  maintenanceReportingTask = runProducer('automation', async () => {
    await runMaintenanceReportingProducer({
      signal: maintenanceReportingAborter.signal,
    });
    if (Date.now() >= maintenanceDiagnosisNextAt) {
      maintenanceDiagnosisNextAt = Date.now() + 60000;
      await runMaintenanceDiagnosisTick(
        maintenanceDiagnosticRuntime,
        maintenanceReportingAborter.signal,
      );
      await runMaintenanceExecutionTick(maintenanceReportingAborter.signal);
    }
  })
    .catch(() =>
      console.error('[MET-167] maintenance report database outcome unknown'),
    )
    .finally(() => {
      maintenanceReportingTask = null;
    });
}

function platformEmployeeTestTick() {
  if (
    platformEmployeeTestTask ||
    stopping ||
    accountUpgradeAdmission.frozen ||
    !readiness.ready
  )
    return platformEmployeeTestTask;
  platformEmployeeTestTask = accountUpgradeAdmission
    .run(runPlatformEmployeeTestTick)
    .finally(() => {
      platformEmployeeTestTask = null;
    });
  return platformEmployeeTestTask;
}
async function runPlatformEmployeeTestTick() {
  const aborter = new AbortController();
  platformEmployeeTestAborter = aborter;
  try {
    await runProducer('employee_test', () =>
      executeNextPlatformEmployeeTest({
        workerId,
        executionRoot,
        signal: aborter.signal,
      }),
    );
  } catch (error) {
    console.error('[MET-93] platform employee test failed', {
      message: error instanceof Error ? error.message : 'unknown error',
    });
  } finally {
    platformEmployeeTestAborter = null;
  }
}

const databaseReadinessObservation = startup.start('database_readiness');
await readiness.refresh();
if (readiness.ready) databaseReadinessObservation.complete();
else databaseReadinessObservation.fail();
const authorizationRecoveryObservation = startup.start(
  'provider_authorization_recovery',
);
let authorizationRecoveryAdmitted = false;
try {
  await runProducer('provider_authorization', async () => {
    authorizationRecoveryAdmitted = true;
    await recoverProviderAuthorization();
  });
  if (authorizationRecoveryAdmitted)
    authorizationRecoveryObservation.complete();
  else authorizationRecoveryObservation.skip();
} catch (error) {
  authorizationRecoveryObservation.fail(error);
  throw error;
}
await refreshCodexProviderStatus();
// MET-223: readiness recovery requests a sweep missed while the DB was down.
const readinessTimer = setInterval(
  () => void readiness.refresh(true),
  readinessIntervalMs,
);
const codexProviderStatusTimer = setInterval(
  () => void refreshCodexProviderStatus(),
  codexProviderStatusIntervalMs,
);
const dshRuntimeInventoryTimer = setInterval(
  () => void refreshDshRuntimeInventory(),
  dshRuntimeInventoryIntervalMs,
);
const queueTimer = setInterval(() => void tick(), pollIntervalMs);
const mcpDiscoveryTimer = setInterval(mcpDiscoveryTick, pollIntervalMs);
const cloudRecoveryTimer = setInterval(cloudRecoveryTick, 10_000);
const managedCloudTimer = setInterval(managedCloudTick, 60_000);
const mcpRecoveryTimer = setInterval(mcpRecoveryTick, 10_000);
const automationTimer = setInterval(() => {
  void automationTick();
  maintenanceReportingTick();
}, pollIntervalMs);
const platformEmployeeTestTimer = setInterval(
  () => void platformEmployeeTestTick(),
  pollIntervalMs,
);
const codexAuthorizationTimer = setInterval(
  codexAuthorizationTick,
  pollIntervalMs,
);
void tick();
void automationTick();
const queueWakeup = queueWakeupEnabled
  ? startQueueWakeups({
      listen: (onReady, onListen, { signal }) =>
        listenForReadyJobs(onReady, onListen, {
          signal,
          timeoutMs: queueWakeupTimeoutMs,
        }),
      probe: probeReadyJobs,
      wake: () => queueTicks.request(),
      probeIntervalMs: queueWakeupProbeMs,
      probeTimeoutMs: queueWakeupTimeoutMs,
    })
  : null;
maintenanceReportingTick();
void platformEmployeeTestTick();
codexAuthorizationTick();
void refreshDshRuntimeInventory();
managedCloudTick();

const cloudPreviewTransport = process.env.ALLRICE_CLOUD_PREVIEW_SOCKET
  ? await startCloudProjectPreviewTransport(
      process.env.ALLRICE_CLOUD_PREVIEW_SOCKET,
    )
  : null;
const httpListenObservation = startup.start('http_listen');
const httpSockets = ownWorkerHttpSockets(server);
const sidebarBrowserSocket = createSidebarBrowserWorkerSocket();
let upgradeQuiescing = () => false;
server.on('upgrade', (request, socket, head) => {
  const reject = (status: string) => {
    socket.once('error', () => socket.destroy());
    socket.end(
      `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      () => socket.destroy(),
    );
  };
  if (stopping || upgradeQuiescing() || !workerAdmissionOpen())
    return reject('503 Service Unavailable');
  const endpoint = [
    dEntryAccount,
    dEntryPageMux,
    dEntryMux,
    sidebarBrowserSocket,
  ].find((candidate) => candidate.matches(request));
  if (!endpoint) return reject('404 Not Found');
  // Each endpoint takes ownership synchronously. A failed upgrade may leave
  // the HTTP parser detached, so it cannot fall back to the HTTP server.
  try {
    void endpoint.upgrade(request, socket, head).catch((error: unknown) => {
      if (!socket.destroyed) socket.destroy();
      if (stopping) return;
      console.warn('[worker] upgrade closed', {
        errorType: error instanceof Error ? error.name : 'Error',
      });
    });
  } catch {
    socket.destroy();
  }
});
server.listen(port, listenHost, () => {
  httpListenObservation.complete();
  startup.mark('http_listening');
  console.info(`[M5] AllRice worker 0.1.0 listening on ${port}`, {
    workerId,
    concurrency,
    capacity,
    leaseMs,
  });
});

let shutdownTask: Promise<void> | undefined;
function shutdown(signal: string) {
  if (shutdownTask) return shutdownTask;
  startup.mark('shutdown_requested');
  stopping = true;
  const readinessClosing = readiness.close();
  // Fence preview admission before waiting for commands or service shutdown.
  const previewClosing = startWorkerShutdownTask(() =>
    cloudPreviewTransport?.close(),
  );
  const officePreviewClosing = startWorkerShutdownTask(
    closeOfficePreviewRuntime,
  );
  // stop() fences further once ticks/consumer admission synchronously, then
  // drains the current tick, public Schedule/SDK/root, both backends and writes.
  const nativeClosing = nativeScheduleControls.map((control) =>
    startWorkerShutdownTask(() => control.stop()),
  );
  shutdownTask = (async () => {
    console.info(`[M5] received ${signal}; stopping worker`);
    stopping = true;
    const fenceTasks = [
      { name: 'pressure_log', run: stopPressureLog },
      { name: 'queue_wakeup', run: () => queueWakeup?.stop() },
      { name: 'mcp_abort', run: () => mcpDiscoveryAborter.abort() },
      { name: 'd_entry_account', run: () => dEntryAccount.close() },
      { name: 'd_entry_mux', run: () => dEntryMux.close() },
      { name: 'd_entry_page_mux', run: () => dEntryPageMux.close() },
      { name: 'd_entry_page_rpc', run: () => dEntryPageRpc.close() },
      { name: 'd_entry_profile', run: () => dEntryProfile.close() },
      { name: 'd_entry_http', run: () => dEntryHttp.close() },
      { name: 'thread_trajectory', run: threadTrajectoryHttp.close },
      { name: 'thread_scratch_cleanup', run: () => threadScratchCleanup },
      {
        name: 'sidebar_browser_socket',
        run: () => sidebarBrowserSocket.close(),
      },
      {
        name: 'maintenance_abort',
        run: () => maintenanceReportingAborter.abort(),
      },
      {
        name: 'employee_test_abort',
        run: () => platformEmployeeTestAborter?.abort(),
      },
      {
        name: 'http_server',
        run: () => {
          httpAborter.abort();
          return httpSockets.close();
        },
      },
      ...[...activeAborters].map((abort, index) => ({
        name: `execution_abort_${index}`,
        run: abort,
      })),
    ].map(({ name, run }) => ({ name, task: startWorkerShutdownTask(run) }));
    clearInterval(readinessTimer);
    clearInterval(codexProviderStatusTimer);
    clearInterval(dshRuntimeInventoryTimer);
    clearInterval(queueTimer);
    clearInterval(mcpDiscoveryTimer);
    clearInterval(cloudRecoveryTimer);
    clearInterval(managedCloudTimer);
    clearInterval(mcpRecoveryTimer);
    clearInterval(automationTimer);
    clearInterval(platformEmployeeTestTimer);
    clearInterval(codexAuthorizationTimer);
    const pendingStages = new Set<string>();
    let overdueShutdown = false;
    await closeWorkerResources({
      observe(event) {
        if (event.phase === 'timeout') {
          overdueShutdown = true;
          process.exitCode = 1;
        }
        if (event.phase === 'started') pendingStages.add(event.stage);
        if (event.phase === 'finished' || event.phase === 'failed')
          pendingStages.delete(event.stage);
        if (
          shutdownStatus?.state === 'draining' ||
          (shutdownStatus?.state === 'drain-failed' &&
            shutdownStatus.reason === 'WORKER_SHUTDOWN_TIMEOUT')
        ) {
          const overdue =
            event.phase === 'timeout' ||
            shutdownStatus.state === 'drain-failed';
          shutdownStatus = {
            ...shutdownStatus,
            ...(overdue
              ? {
                  state: 'drain-failed' as const,
                  reason: 'WORKER_SHUTDOWN_TIMEOUT',
                }
              : { state: 'draining' as const }),
            stage: event.stage,
            pendingStages: [...pendingStages],
            sockets: httpSockets.remaining,
          };
        }
        console.info('[MET-273] worker shutdown stage', {
          ...event,
          sockets: httpSockets.remaining,
        });
      },
      drainTasks: [
        ...fenceTasks.map(({ name, task }) => ({ name, run: () => task })),
        {
          name: 'executions',
          run: async () => {
            // A claim already awaiting SQL can publish its execution after the
            // first abort snapshot. Drain that tick, then abort/wait the new set.
            const results: PromiseSettledResult<unknown>[] =
              await Promise.allSettled([queueTicks.current()]);
            results.push(
              ...(await Promise.allSettled(
                [...activeAborters].map((abort) =>
                  startWorkerShutdownTask(abort),
                ),
              )),
            );
            results.push(...(await Promise.allSettled([...activeExecutions])));
            const errors = results.flatMap((result) =>
              result.status === 'rejected' ? [result.reason] : [],
            );
            if (errors.length)
              throw new AggregateError(
                errors,
                'Execution drain remains unconfirmed',
              );
          },
        },
        { name: 'preview', run: () => previewClosing },
        { name: 'office_preview', run: () => officePreviewClosing },
        { name: 'readiness', run: () => readinessClosing },
        { name: 'mcp_discovery', run: () => mcpDiscoveryTask },
        { name: 'cloud_recovery', run: () => cloudRecoveryTask },
        { name: 'managed_cloud', run: () => managedCloudTask },
        { name: 'mcp_recovery', run: () => mcpRecoveryTask },
        {
          name: 'authorization_close',
          run: () => codexAuthorizationBroker.close(),
        },
        { name: 'authorization_tick', run: () => codexAuthorizationTask },
        { name: 'provider_probe', run: () => codexProbeTask },
        { name: 'maintenance_reporting', run: () => maintenanceReportingTask },
        ...nativeClosing.map((task, index) => ({
          name: `native_control_${index}`,
          run: () => task,
        })),
        { name: 'automation', run: () => automationTicks.current() },
        { name: 'employee_test', run: () => platformEmployeeTestTask },
        {
          name: 'person_vm_host',
          run: async () => {
            const result = await personVmHost;
            if (result.state === 'installed') return result.host.close();
            if (!(result.error instanceof ProductionPersonVmHostUnavailable))
              throw result.error;
          },
        },
        {
          name: 'person_vm_delete_http',
          run: () => personVmDeleteHttp.close(),
        },
      ],
      waitForProducerRoots: () => producerLifecycle.waitForCurrentRoots(),
      stopCloudProjects: stopCloudProjectServices,
      closeHarness: closeHarnessAdapters,
      waitForInventory: async () => {
        await dshInventoryTask;
      },
      verifyRuntimeClosure: async () => {
        try {
          const summary = await verifyWorkerDshRuntimeClosure({
            ...nativeCloseIdentity.identity,
            runtimeInventory: () => getHarnessRouter().runtimeInventory(),
            closureInventory: () =>
              getHarnessRouter().runtimeClosureInventory(),
          });
          console.info('[MET-195] native close readback', summary);
        } catch (error) {
          if (error instanceof DshWorkerCloseError)
            console.error('[MET-195] native close unconfirmed', error.summary);
          throw error;
        }
      },
      removeCapabilities: () => removeWorkerCapabilities(workerId),
      closeDatabase: async (failedStages) => {
        const result = await personVmHost;
        if (
          result.state === 'installed' &&
          (failedStages.length || result.host.modelOwnerMaintenancePending())
        )
          throw new Error('WORKER_SHUTDOWN_MAINTENANCE_RETAINED');
        const endpoint = recoveryEndpoint;
        if (endpoint) {
          await (await endpoint).close();
          if (recoveryEndpoint === endpoint) recoveryEndpoint = undefined;
        }
        await recordThreadDiagnostic.close();
        await closeDatabase();
      },
    });
    if (overdueShutdown) process.exitCode = 0;
  })();
  return shutdownTask;
}

let recoveryEndpoint:
  ReturnType<typeof openProductionRecoverySocket> | undefined;
let shutdownStatus: ProductionShutdownStatus | undefined;
let shutdownProbe: Promise<void> | undefined;
async function keepLocalShutdownMaintenance(host: ProductionPersonVmHost) {
  if (recoveryEndpoint) return;
  const listening = (recoveryEndpoint = openProductionRecoverySocket({
    authenticate: dEntryHttpDefaults.authenticate,
    recover: recoverProductionPersonVmModelOwner,
    pending: () =>
      !stopping ||
      shutdownStatus !== undefined ||
      host.modelOwnerMaintenancePending(),
    upgrade: {
      bootId: startup.bootId,
      authenticate: authenticatePlatformSession,
      drainTimeoutMs: host.upgradeDrainTimeoutMs,
      maintain: host.upgradeMaintenance,
      drain: (context, signal, onAuthorized) => {
        if (shutdownProbe || stopping)
          throw new PersonVmError('LEASE_CONFLICT');
        return host.drainForUpgrade(context, signal, onAuthorized);
      },
      async claimShutdown(context, expiresAt, signal) {
        if (shutdownProbe || stopping)
          throw new PersonVmError('LEASE_CONFLICT');
        await requireCurrentPlatformAdmin(context, undefined, false);
        signal.throwIfAborted();
        await host.assertWorkerShutdownSafe(signal, expiresAt);
        return () => stopWorker('release upgrade');
      },
    },
    shutdown: {
      authenticate: authenticatePlatformSession,
      authorize: (context) =>
        requireCurrentPlatformAdmin(context, undefined, false),
      status: () => shutdownStatus,
    },
  }));
  try {
    const recovery = await listening;
    localMaintenanceReady = true;
    console.info('[MET-273] authorized local maintenance socket', {
      path: recovery.path,
      bootId: startup.bootId,
    });
  } catch {
    if (recoveryEndpoint === listening) recoveryEndpoint = undefined;
    console.error('[MET-273] local maintenance socket unavailable');
  }
}
const stopWorker = (signal: string) => {
  if (shutdownProbe || stopping) return;
  const attempt = {
    bootId: startup.bootId,
    pid: process.pid,
    attemptId: randomUUID(),
  };
  shutdownProbe = (async () => {
    const result = await personVmHost;
    if (result.state === 'installed') {
      shutdownStatus = { ...attempt, state: 'checking' };
      try {
        await result.host.assertWorkerShutdownSafe(AbortSignal.timeout(5000));
      } catch (error) {
        const reason = productionMaintenanceFailureCode(
          error,
          'PRECHECK_UNCONFIRMED',
        );
        shutdownStatus = { ...attempt, state: 'deferred', reason };
        console.warn('[MET-273] worker stop deferred', shutdownStatus);
        await keepLocalShutdownMaintenance(result.host);
        return;
      }
      shutdownStatus = { ...attempt, state: 'draining' };
    }
    await shutdown(signal);
  })()
    .catch(async (error) => {
      console.error('[M5] shutdown incomplete; resource closure unconfirmed', {
        failedStages:
          error instanceof WorkerShutdownError
            ? error.failures.map(({ name }) => name)
            : ['shutdown_setup'],
        databaseRetainedForMaintenance:
          error instanceof WorkerShutdownError &&
          error.failures.some(
            ({ name, error }) =>
              name === 'database' &&
              error instanceof Error &&
              error.message === 'WORKER_SHUTDOWN_MAINTENANCE_RETAINED',
          ),
      });
      process.exitCode = 1;
      const result = await personVmHost;
      if (result.state === 'installed') {
        shutdownStatus = {
          ...attempt,
          state: 'drain-failed',
          reason: 'WORKER_SHUTDOWN_UNCONFIRMED',
        };
        await keepLocalShutdownMaintenance(result.host);
      }
    })
    .finally(() => {
      shutdownProbe = undefined;
    });
};
void personVmHost.then((result) => {
  if (!stopping && result.state === 'installed') {
    upgradeQuiescing = result.host.isUpgradeQuiescing ?? upgradeQuiescing;
    return keepLocalShutdownMaintenance(result.host);
  }
});
process.on('SIGINT', () => stopWorker('SIGINT'));
process.on('SIGTERM', () => stopWorker('SIGTERM'));
