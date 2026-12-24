import { addAbortListener } from 'node:events';
import {
  DEntryAccountWorkbenchRootSchema,
  sameDEntryAccountHost,
  sameDEntryAccountVm,
  type DEntryAccountHostKey,
  type DEntryAccountHostStop,
  type DEntryEmployeeSessionTarget,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import {
  assertDEntryCutoverAdmission,
  assertDEntryCutoverOpen,
  createDEntryAccountHostStore,
  getDatabase,
  isDEntryFirstEmployee,
  readCurrentPersonVmWakeRoster,
  withContentPrincipalReadSnapshot,
  withDatabaseShortRead,
} from '@allrice/database';
import type { BusinessTransaction } from '../person-vm/production-dentry-business.js';
import type { NativeWebOwner } from './owner.js';
import { DEntryNativeHostReplaced } from '../d-entry/native-owner.js';
import {
  MicrosandboxPersonVm,
  PersonVmError,
  PersonVmService,
  PostgresPersonVmStore,
  createLinkedAbortSignal,
  emitPersonVmStartupTiming,
  isPersonVmStartupTimingWrapped,
  measurePersonVmStartupTiming,
  measurePersonVmStartupTimingExcluded,
  withoutPersonVmStartupTiming,
  type PersonVmActivity,
  type PersonVmBinding,
  type PersonVmDiskPort,
  type PersonVmEditorSelection,
  type PersonVmGuestCommand,
  type PersonVmLaunchProfile,
  type PersonVmManagedJob,
  type PersonVmRuntimePort,
  type PersonVmWakeStartup,
  type PersonVmStartingScope,
  type PersonVmStartupTimingObserver,
  type PersonVmStore,
} from '@allrice/person-vm';
import {
  provisionStageAAccountGuest,
  readStageAAccountGuestFiles,
} from './account-guest-artifacts.js';
import {
  createAccountHostSupervisor,
  type AccountHostReconciliationStage,
  type DEntryAccountHostProcessPort,
} from './account-host-supervisor.js';
import {
  createEmployeeSessionAuthority,
  type EmployeeSessionNativePort,
} from './employee-session-authority.js';
import type { accountGuestHistory } from './account-guest-runtime.js';
import type {
  DEntryAccountMetadataAdmission,
  DEntryAccountMetadataResult,
} from '@allrice/database';
import type { AccountHostInput } from './account-host/state.js';
import { AccountAuthorityLeaseBusy } from '../d-entry/account-stream-authority.js';
import {
  AccountWorkbenchCarrierLoginDenied,
  createAccountAuthorityCache,
  type AccountRouteScope,
  withAccountWorkbenchCarrierRead,
} from './account-authority-cache.js';

export class AccountWorkbenchHostLost extends PersonVmError {
  constructor() {
    super('LEASE_LOST');
  }
}

export type StageAAccountGuestControl = Readonly<{
  host: DEntryAccountHostKey;
  jobId: string;
  revoked?: AbortSignal;
  startTaskObserver?(signal: AbortSignal): Promise<void>;
  scheduleRetirement?: Readonly<{
    active(
      signal: AbortSignal,
    ): Promise<readonly Readonly<{ id: string; sessionId: string }>[]>;
    delete(
      address: Readonly<{ id: string; sessionId: string }>,
      signal: AbortSignal,
    ): Promise<void>;
  }>;
  sessions: EmployeeSessionNativePort;
  history?: Pick<
    ReturnType<typeof accountGuestHistory>,
    'readTitle' | 'readArchived'
  > & {
    rename(
      id: string,
      title: string,
      signal: AbortSignal,
      beforeWrite: DEntryAccountMetadataAdmission,
    ): Promise<
      DEntryAccountMetadataResult & ({ seq: number } | { archived: boolean })
    >;
    archive(
      id: string,
      archived: boolean,
      stopActivity: boolean,
      signal: AbortSignal,
      beforeWrite: DEntryAccountMetadataAdmission,
    ): Promise<DEntryAccountMetadataResult>;
  };
  employeeWorkspace(
    employeeId: string,
    signal: AbortSignal,
  ): Promise<string | null>;
  enrollEmployee?(
    context: RequestContext,
    identity: DEntryIdentity,
    signal: AbortSignal,
  ): Promise<string>;
  editor(
    context: RequestContext,
    editor: PersonVmEditorSelection,
    signal: AbortSignal,
  ): Promise<{
    authenticated: boolean;
    editorReady: boolean;
    canSend: boolean;
  }>;
  activity(signal: AbortSignal): Promise<PersonVmActivity>;
  assertScheduledReady(
    signal: AbortSignal,
    expected?: PersonVmWakeStartup['accountSchedules'],
  ): Promise<void>;
}>;

type Native = Pick<
  MicrosandboxPersonVm,
  'attestAccountGuest' | 'launchPreparedAccountGuest' | 'inspectAccountGuestJob'
> &
  Partial<Pick<MicrosandboxPersonVm, 'attachAccountGuestJob'>>;

/** Private account control, owned by final A8 startup. A socket Upgrade,
 * browser input, or a response from an employee tool cannot implement this. */
export interface StageAAccountControlPort {
  command(
    host: DEntryAccountHostKey,
    signal: AbortSignal,
    guest?: Readonly<{
      scope: PersonVmStartingScope;
      attachedMount: string;
      seal: Awaited<ReturnType<Native['attestAccountGuest']>>;
      authorizeEmptyAccount?(signal: AbortSignal): Promise<void>;
    }>,
  ): Promise<PersonVmGuestCommand>;
  readIdleSample?(
    host: DEntryAccountHostKey,
    signal: AbortSignal,
    frozen?: { owner: string; stopId?: string },
    scheduledHandoff?: true,
  ): Promise<{
    revision: number;
    quiet: boolean;
    busy?: boolean;
    catalog?: Awaited<
      ReturnType<NativeWebOwner['readScheduleCatalog']>
    >;
  }>;
  idleSampleCurrent?(host: DEntryAccountHostKey, revision: number): boolean;
  adopt?(
    host: DEntryAccountHostKey,
    job: PersonVmManagedJob,
    signal: AbortSignal,
  ): void | Promise<void>;
  recoverRetained?(
    host: DEntryAccountHostKey,
    jobId: string,
    signal: AbortSignal,
    read: (active: AbortSignal) => Promise<{
      scope: PersonVmStartingScope;
      mount: string;
      job: PersonVmManagedJob;
      seal?: Awaited<ReturnType<Native['attestAccountGuest']>>;
    }>,
  ): Promise<Extract<DEntryAccountHostStop, { kind: 'job-joined' }> | void>;
  /** Local lookup. The caller must prove the exact binding from PG. */
  attached?(
    host: DEntryAccountHostKey,
    jobId: string,
  ): StageAAccountGuestControl | null;
  get(
    host: DEntryAccountHostKey,
    jobId: string,
    signal: AbortSignal,
    options?: { shortRead: true },
  ): Promise<StageAAccountGuestControl | null>;
  abandonUnlaunched?(host: DEntryAccountHostKey): void;
  retireAfterJobJoin?(
    host: DEntryAccountHostKey,
    jobId: string,
    signal: AbortSignal,
  ): Promise<void>;
  retireAfterPhysicalStop(
    binding: PersonVmBinding,
    signal: AbortSignal,
  ): Promise<void>;
}

const accountHome = '/var/lib/allrice/host-private/dsh';

// Overall deadline for afterAccountPhysicalStart waiting on the Account Host
// carrier to become ready (preserves the existing 60 s startup recovery cap).
const AFTER_PHYSICAL_START_TIMEOUT_MS = 60_000;

// Heartbeat fallback schedule when an active local opening/reattach signal is
// tracked in this Worker (2_000 ms -> 3_000 ms cap). Empirical basis (Wave 1
// 61b8b4a9a 12-round Dev benchmark): guestAuth averages 3_664 ms (P50 3_699 ms);
// the previous [1_000, 2_000] schedule summed to 3_000 ms, firing an extra 3rd
// observe() ~0.66 s before Guest auth finished (11/12 rounds acquireCount=4 and
// guestReadyTail=1.04 s vs 291 ms when acquireCount=3). Checking at 2 s / 5 s
// avoids lock contention during the ~3.7 s auth window while local settle
// wakeup remains immediate (<1 ms).
const ACTIVE_OPENING_HEARTBEAT_SCHEDULE_MS = [2_000, 3_000] as const;

// Capped backoff schedule when no active local opening/reattach signal exists
// in this Worker (e.g., cross-generation stop/reattach, another process owning
// launch, or a void-returning control stub). Starts short (250 ms) for prompt
// recovery and caps strictly at 1_000 ms (Opus P2-4) to avoid blind multi-second
// stalls. Each wait uses a per-wait AbortController so losing timers (.unref())
// and abort listeners are deterministically cleared.
const NO_LOCAL_OPENING_BACKOFF_SCHEDULE_MS = [250, 500, 1_000] as const;

type OpeningWaitSignal = {
  readonly host: DEntryAccountHostKey;
  settled: boolean;
  readonly waiters: Set<() => void>;
};

function selectScheduledDelayMs(
  schedule: readonly number[],
  attempt: number,
): number {
  return schedule[Math.min(attempt, schedule.length - 1)]!;
}

function unrefDelay(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abortSubscription: Disposable | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      timer = undefined;
      abortSubscription?.[Symbol.dispose]();
      abortSubscription = undefined;
      resolve();
    };
    abortSubscription = addAbortListener(signal, finish);
    if (done) {
      abortSubscription[Symbol.dispose]();
      abortSubscription = undefined;
      return;
    }
    if (signal.aborted) {
      finish();
      return;
    }
    timer = setTimeout(finish, delayMs);
    timer.unref?.();
  });
}

async function waitForNextAcquire(
  active: AbortSignal,
  delayMs: number,
  opening?: OpeningWaitSignal,
): Promise<'settled' | 'timeout'> {
  active.throwIfAborted();
  if (opening?.settled) return 'settled';
  const waitAbort = new AbortController();
  using waitLink = createLinkedAbortSignal([active, waitAbort.signal]);
  let onOpeningSettled: (() => void) | undefined;
  try {
    if (!opening) {
      await unrefDelay(delayMs, waitLink.signal);
      active.throwIfAborted();
      return 'timeout';
    }
    const settled = new Promise<'settled'>((resolve) => {
      onOpeningSettled = () => resolve('settled');
      opening.waiters.add(onOpeningSettled);
    });
    const timer = unrefDelay(delayMs, waitLink.signal).then(
      () => 'timeout' as const,
    );
    const outcome = await Promise.race([settled, timer]);
    active.throwIfAborted();
    return outcome;
  } finally {
    if (onOpeningSettled) opening?.waiters.delete(onOpeningSettled);
    if (!waitAbort.signal.aborted) waitAbort.abort();
  }
}

class RetainedAccountJobUnavailable extends PersonVmError {
  constructor(cause: PersonVmError) {
    super('RUNTIME_NOT_READY', { cause });
  }
}

function workbenchLoginWindow(started: number, remainingMs?: number) {
  const received = performance.now();
  if (remainingMs === undefined || remainingMs <= 0)
    throw new AccountWorkbenchCarrierLoginDenied();
  if (!Number.isFinite(remainingMs)) return unavailable();
  return { stopAt: started + remainingMs, expiredBy: received + remainingMs };
}

function assertWorkbenchLoginDeadline({
  stopAt,
  expiredBy,
}: ReturnType<typeof workbenchLoginWindow>) {
  const now = performance.now();
  if (now >= expiredBy) throw new AccountWorkbenchCarrierLoginDenied();
  if (now >= stopAt) throw new AccountAuthorityLeaseBusy();
}

async function readWorkbenchLoginDeadline(
  tx: BusinessTransaction,
  { loginId, host }: AccountRouteScope,
) {
  const started = performance.now();
  const [login] = await tx<{ remaining_ms: number }[]>`
    select (extract(epoch from (expires_at - clock_timestamp())) * 1000)::float8 remaining_ms
    from allrice_sessions where id=${loginId} and user_id=${host.personId} and revoked_at is null`;
  return workbenchLoginWindow(started, login?.remaining_ms);
}

function unavailable(): never {
  throw new PersonVmError('RUNTIME_NOT_READY');
}

export function createStageAAccountRuntime(input: {
  native: Native;
  vmStore: Pick<PersonVmStore, 'read'>;
  disk: Pick<
    PersonVmDiskPort,
    'inspect' | 'inspectMount' | 'inspectAttachedMount'
  >;
  resolveLaunchProfile(organizationId: string): PersonVmLaunchProfile;
  memoryGuestPlan: PersonVmRuntimePort['memoryGuestPlan'];
  control: StageAAccountControlPort;
  lifetime: AbortSignal;
  accountStore?: AccountHostInput['store'];
  requireCutover?: boolean;
  onSupervisorError?: (
    error: unknown,
    diagnostic?: {
      stage: AccountHostReconciliationStage;
      elapsedMs: number;
    },
  ) => void;
  /** Runs once the exact Guest is authenticated and its A3 writer is published. */
  onReady?(
    control: StageAAccountGuestControl,
    signal: AbortSignal,
  ): Promise<void>;
  /** Final A8 supplies the exact physical stop custody receipt. */
  readPhysicalStop?: (
    host: DEntryAccountHostKey,
    signal: AbortSignal,
  ) => Promise<(DEntryAccountHostStop & { kind: 'vm-stopped' }) | null>;
  /** A4/A5 supply the joined native and business admission facts. */
  recover?: DEntryAccountHostProcessPort['recover'];
  recoverPromptAcceptance?: DEntryAccountHostProcessPort['recoverPromptAcceptance'];
  restoreEgress?(binding: PersonVmBinding, signal: AbortSignal): Promise<void>;
  stopUnlaunchedFirstHost?(binding: PersonVmBinding): Promise<void>;
  withIdleFence?: DEntryAccountHostProcessPort['withIdleFence'];
  onStartupTiming?: PersonVmStartupTimingObserver;
}) {
  const nativeTracksAttest =
    input.native instanceof MicrosandboxPersonVm ||
    isPersonVmStartupTimingWrapped(input.native.attestAccountGuest);
  const nativeTracksDispatch =
    input.native instanceof MicrosandboxPersonVm ||
    isPersonVmStartupTimingWrapped(input.native.launchPreparedAccountGuest);
  const requireCutover = input.requireCutover ?? !input.accountStore;
  const store: AccountHostInput['store'] =
    input.accountStore ??
    createDEntryAccountHostStore(undefined, undefined, { requireCutover });

  async function assertPhysical(
    binding: PersonVmBinding,
    signal: AbortSignal,
    options?: {
      freezeOwner?: string | undefined;
      shortRead?: true;
      transaction?: BusinessTransaction;
    },
  ) {
    signal.throwIfAborted();
    const row = await (options?.transaction
      ? input.vmStore.read(binding.personId, signal, options.transaction)
      : input.vmStore.read(
          binding.personId,
          options?.shortRead || PostgresPersonVmStore.usesDedicatedReads()
            ? signal
            : undefined,
        ));
    if (
      !row ||
      !row.instanceId ||
      !sameDEntryAccountVm(binding, {
        ...row,
        instanceId: row.instanceId,
      }) ||
      row.phase !== 'running' ||
      !row.diskRetained ||
      !row.nativeCreated
    )
      throw new PersonVmError('LEASE_LOST');
    if (row.leaseOwner !== null && row.leaseOwner !== options?.freezeOwner) {
      if (
        row.egressReceipt &&
        row.leaseExpiresAt &&
        Date.parse(row.leaseExpiresAt) > Date.now()
      )
        throw new AccountAuthorityLeaseBusy();
      throw new PersonVmError('LEASE_LOST');
    }
    signal.throwIfAborted();
  }

  const closing = new AbortController();
  const lifetime = AbortSignal.any([input.lifetime, closing.signal]);
  const routes = createAccountAuthorityCache(lifetime);
  const openingSignals = new Map<string, OpeningWaitSignal>();
  type SettlementListener = {
    readonly binding: PersonVmBinding;
    readonly notify: (host: DEntryAccountHostKey) => void;
  };
  const settlementListeners = new Map<string, Set<SettlementListener>>();
  function registerSettlementListener(
    binding: PersonVmBinding,
    listener: SettlementListener,
  ) {
    let listeners = settlementListeners.get(binding.personId);
    if (!listeners) {
      listeners = new Set();
      settlementListeners.set(binding.personId, listeners);
    }
    listeners.add(listener);
    return listeners;
  }
  function unregisterSettlementListener(
    personId: string,
    listeners: Set<SettlementListener>,
    listener: SettlementListener,
  ) {
    listeners.delete(listener);
    if (listeners.size === 0 && settlementListeners.get(personId) === listeners)
      settlementListeners.delete(personId);
  }
  function hasSettlementListenerForVm(binding: PersonVmBinding) {
    const listeners = settlementListeners.get(binding.personId);
    if (!listeners) return false;
    for (const entry of listeners) {
      if (sameDEntryAccountVm(entry.binding, binding)) return true;
    }
    return false;
  }
  function notifySettlement(host: DEntryAccountHostKey) {
    const listeners = settlementListeners.get(host.personId);
    if (!listeners) return;
    for (const listener of [...listeners]) listener.notify(host);
  }
  function clearOpeningSignal(
    personId: string,
    predicate?: (entry: OpeningWaitSignal) => boolean,
  ) {
    const current = openingSignals.get(personId);
    if (!current || (predicate && !predicate(current))) return;
    current.settled = true;
    openingSignals.delete(personId);
    const callbacks = [...current.waiters];
    current.waiters.clear();
    for (const wake of callbacks) wake();
  }
  function trackOpeningSignal(
    host: DEntryAccountHostKey,
    pending: Promise<unknown>,
    options?: { keepExisting?: boolean; notifyOnSettle?: boolean },
  ) {
    const existing = openingSignals.get(host.personId);
    if (
      options?.keepExisting &&
      existing &&
      !existing.settled &&
      sameDEntryAccountHost(existing.host, host)
    )
      return existing;
    if (existing) clearOpeningSignal(host.personId);
    const entry: OpeningWaitSignal = {
      host,
      settled: false,
      waiters: new Set(),
    };
    openingSignals.set(host.personId, entry);
    const finish = () => {
      if (entry.settled) return;
      entry.settled = true;
      if (openingSignals.get(host.personId) === entry)
        openingSignals.delete(host.personId);
      if (options?.notifyOnSettle) notifySettlement(host);
      const callbacks = [...entry.waiters];
      entry.waiters.clear();
      for (const wake of callbacks) wake();
    };
    void pending.then(finish, finish);
    return entry;
  }
  function activeOpeningSignal(
    host: DEntryAccountHostKey,
  ): OpeningWaitSignal | undefined {
    const current = openingSignals.get(host.personId);
    if (!current || current.settled) return undefined;
    return sameDEntryAccountHost(current.host, host) ? current : undefined;
  }
  const emptyPhysical = new Map<string, PersonVmBinding>();
  const firstStops = new Map<
    string,
    {
      host: DEntryAccountHostKey;
      orphanJobId?: string | null;
      task?: Promise<void>;
    }
  >();
  const firstCleanupPending = new Map<string, PersonVmBinding>();
  function ownsEmptyPhysical(binding: PersonVmBinding) {
    const tracked = emptyPhysical.get(binding.personId);
    return tracked !== undefined && sameDEntryAccountVm(tracked, binding);
  }

  function clearFirstCleanup(binding: PersonVmBinding) {
    const pending = firstCleanupPending.get(binding.personId);
    if (pending && sameDEntryAccountVm(pending, binding))
      firstCleanupPending.delete(binding.personId);
  }

  async function stopReservedFirstHost(
    host: DEntryAccountHostKey,
    orphanJobId?: string | null,
  ) {
    if (!input.stopUnlaunchedFirstHost) return unavailable();
    const previous = firstStops.get(host.personId);
    const existing =
      previous && sameDEntryAccountHost(previous.host, host)
        ? previous
        : { host };
    if (orphanJobId) existing.orphanJobId = orphanJobId;
    firstStops.set(host.personId, existing);
    const stop = input.stopUnlaunchedFirstHost;
    existing.task ??= (async () => {
      await stop(host);
      const stopJobId = existing.orphanJobId ?? null;
      if (
        !(await store.confirmStopped(
          stopJobId
            ? {
                kind: 'job-joined',
                host,
                jobId: stopJobId,
                receiptId: host.generation,
              }
            : {
                kind: 'launch-fenced',
                host,
                receiptId: host.generation,
              },
        ))
      )
        return unavailable();
      if (firstStops.get(host.personId) === existing)
        firstStops.delete(host.personId);
      clearFirstCleanup(host);
    })();
    try {
      await existing.task;
    } catch (error) {
      existing.task = undefined;
      if (firstStops.get(host.personId) === existing) watchFirstCleanup(host);
      throw error;
    }
  }

  async function stopEmptyPhysical(binding: PersonVmBinding) {
    if (!ownsEmptyPhysical(binding) || !input.stopUnlaunchedFirstHost)
      return false;
    const reserved = await store.reserve(binding);
    if (reserved.kind !== 'launch') return false;
    await stopReservedFirstHost(reserved.record.key);
    return true;
  }

  function physicalScope(
    binding: PersonVmBinding,
    signal: AbortSignal,
    freezeOwner?: string,
  ): PersonVmStartingScope {
    return {
      binding,
      signal,
      assertCurrent: () => assertPhysical(binding, signal, { freezeOwner }),
    };
  }

  async function attachedMount(scope: PersonVmStartingScope) {
    await scope.assertCurrent();
    const actual = input.disk.inspectAttachedMount
      ? await input.disk.inspectAttachedMount(scope.binding.vmId, scope.signal)
      : await (async () => {
          const known = await input.disk.inspect(
            scope.binding.vmId,
            scope.signal,
          );
          if (known.state !== 'ready' || !input.disk.inspectMount)
            return unavailable();
          const mounted = await input.disk.inspectMount(
            known.disk,
            scope.signal,
          );
          return mounted.state === 'unknown'
            ? mounted
            : { ...mounted, disk: known.disk };
        })();
    await scope.assertCurrent();
    if (actual.state !== 'attached' || actual.disk.vmId !== scope.binding.vmId)
      return unavailable();
    return actual.mount;
  }

  async function exactControl(
    host: DEntryAccountHostKey,
    jobId: string,
    signal: AbortSignal,
    options?: { shortRead: true },
  ) {
    const port = await input.control.get(host, jobId, signal, options);
    signal.throwIfAborted();
    return port &&
      sameDEntryAccountHost(port.host, host) &&
      port.jobId === jobId
      ? port
      : null;
  }

  const process: DEntryAccountHostProcessPort = {
    async launch(host, signal, context) {
      const scope = physicalScope(host, signal);
      let emptyAccount = false;
      async function authorizeEmptyAccount(
        active: AbortSignal,
        tx?: Parameters<typeof isDEntryFirstEmployee>[3],
      ) {
        emptyAccount = true;
        if (
          context?.actor.type !== 'user' ||
          context.actor.id !== host.personId ||
          context.organizationId !== host.organizationId ||
          !context.workspaceId ||
          !(await isDEntryFirstEmployee(
            context,
            context.workspaceId,
            active,
            tx,
          ))
        )
          throw new PersonVmError('AUTHORIZATION_DENIED');
      }
      let acknowledged: string | null = null;
      let dispatched = false;
      let orphanJobId: string | null = null;
      const checkLaunch = async () => {
        await scope.assertCurrent();
        const row = await store.read(host.personId);
        if (
          !row ||
          (row.phase !== 'starting' &&
            !(row.phase === 'running' && acknowledged !== null)) ||
          row.jobId !== acknowledged ||
          !sameDEntryAccountHost(host, row.key)
        )
          return unavailable();
        signal.throwIfAborted();
      };
      try {
        const job = await measurePersonVmStartupTimingExcluded(
          async () => {
            await input.restoreEgress?.(host, signal);
            const mount = await attachedMount(scope);
            const profile = input.resolveLaunchProfile(host.organizationId);
            const seal = nativeTracksAttest
              ? await input.native.attestAccountGuest(scope, profile, {
                  attachedMount: mount,
                  stage: 'host-start',
                })
              : await measurePersonVmStartupTiming(
                  () =>
                    input.native.attestAccountGuest(scope, profile, {
                      attachedMount: mount,
                      stage: 'host-start',
                    }),
                  (durationMs) => ({
                    phase: 'attest',
                    durationMs,
                    stage: 'host-start',
                  }),
                  input.onStartupTiming,
                );
            const plan = await input.memoryGuestPlan(host, signal);
            const command = await input.control.command(host, signal, {
              scope: { ...scope, assertCurrent: checkLaunch },
              attachedMount: mount,
              seal,
              authorizeEmptyAccount,
            });
            if (
              command.executable !== 'node' ||
              command.args[0] !==
                '/opt/allrice/dsh/' +
                  seal.runtimeDigest +
                  '/node_modules/@deepseek-ai/dsh/lib/bin.js' ||
              command.env?.DSH_HOME !== accountHome ||
              command.workdir !== accountHome
            )
              return unavailable();
            await checkLaunch();
            const launchGuest = () =>
              input.native.launchPreparedAccountGuest(
                { ...scope, assertCurrent: checkLaunch },
                plan,
                command,
                profile,
                mount,
                async (active, dispatch) => {
                  const id = await store.dispatchManagedJob(
                    host,
                    active,
                    (current) => {
                      dispatched = true;
                      return dispatch(current);
                    },
                    emptyAccount
                      ? (tx, current) => authorizeEmptyAccount(current, tx)
                      : undefined,
                    async (jobId) => {
                      orphanJobId = jobId;
                    },
                  );
                  acknowledged = id;
                  return id;
                },
              );
            const launched = nativeTracksDispatch
              ? await launchGuest()
              : await measurePersonVmStartupTimingExcluded(
                  launchGuest,
                  ['attest'],
                  (durationMs) => ({ phase: 'dispatch', durationMs }),
                  input.onStartupTiming,
                );
            if (
              !sameDEntryAccountVm(host, launched.binding) ||
              launched.jobId !== acknowledged
            )
              return unavailable();
            return launched;
          },
          ['attest', 'stage', 'dispatch'],
          (durationMs) => ({ phase: 'launchPrep', durationMs }),
          input.onStartupTiming,
        );
        const adopted = input.control.adopt?.(host, job, signal);
        const opening = adopted
          ? trackOpeningSignal(host, adopted, { notifyOnSettle: true })
          : undefined;
        if (await exactControl(host, job.jobId, signal)) {
          if (opening)
            clearOpeningSignal(host.personId, (entry) => entry === opening);
          return { kind: 'ready', host, jobId: job.jobId };
        }
        return { kind: 'waiting' };
      } catch (cause) {
        // Only a generation whose managed exec was never dispatched — or whose
        // unregistered orphan job was confirmed cancelled before returning —
        // can be abandoned without a native job or physical stop receipt.
        const orphanCleaned =
          orphanJobId !== null &&
          acknowledged === null &&
          !(
            cause instanceof PersonVmError &&
            cause.code === 'CLEANUP_INCOMPLETE'
          );
        if (!dispatched || orphanCleaned) {
          clearOpeningSignal(host.personId, (entry) =>
            sameDEntryAccountHost(entry.host, host),
          );
          input.control.abandonUnlaunched?.(host);
          if (ownsEmptyPhysical(host)) {
            // Keep the original no-job Host reservation until physical stop
            // joins. A competing acquire can only observe this generation.
            // When orphanCleaned is true, pass orphanJobId so confirmStopped
            // uses 'job-joined' and handles a lost Phase-3 COMMIT where PG
            // already persisted job_id.
            try {
              await stopReservedFirstHost(
                host,
                orphanCleaned ? orphanJobId : null,
              );
            } catch (cleanup) {
              throw new PersonVmError('CLEANUP_INCOMPLETE', {
                cause: new AggregateError([cause, cleanup]),
              });
            }
            throw cause;
          }
          // When orphanCleaned is true, spawnMicrosandboxJob already confirmed
          // cancelAndWait(orphanJobId). Use 'job-joined' so confirmStopped also
          // handles a lost Phase-3 COMMIT where PG already persisted job_id.
          await store.confirmStopped(
            orphanCleaned
              ? {
                  kind: 'job-joined',
                  host,
                  jobId: orphanJobId!,
                  receiptId: host.generation,
                }
              : {
                  kind: 'launch-fenced',
                  host,
                  receiptId: host.generation,
                },
          );
        }
        throw cause;
      }
    },

    async canRelaunch(binding, signal) {
      if (ownsEmptyPhysical(binding)) {
        await stopEmptyPhysical(binding);
        return false;
      }
      if (!requireCutover) return true;
      return !!(await getDatabase().begin((tx) =>
        readCurrentPersonVmWakeRoster(tx, binding, signal),
      ));
    },

    async observe(record, signal) {
      const { key, jobId } = record;
      const firstStop = firstStops.get(key.personId);
      if (
        firstStop &&
        sameDEntryAccountHost(firstStop.host, key) &&
        (!jobId ||
          (firstStop.orphanJobId != null && jobId === firstStop.orphanJobId))
      ) {
        const stopJobId = firstStop.orphanJobId ?? null;
        await stopReservedFirstHost(key, stopJobId);
        return {
          kind: 'stopped',
          proof: stopJobId
            ? {
                kind: 'job-joined',
                host: key,
                jobId: stopJobId,
                receiptId: key.generation,
              }
            : {
                kind: 'launch-fenced',
                host: key,
                receiptId: key.generation,
              },
        };
      }
      const stopped = await input.readPhysicalStop?.(key, signal);
      if (stopped && sameDEntryAccountHost(stopped.host, key)) {
        clearOpeningSignal(key.personId, (entry) =>
          sameDEntryAccountVm(entry.host, key),
        );
        await input.control.retireAfterPhysicalStop(key, signal);
        return { kind: 'stopped', proof: stopped };
      }
      if (!jobId) return { kind: 'waiting' };
      let idle: { stopId: string; freezeOwner: string } | undefined;
      if (record.phase === 'stopping') {
        const { stopId, stopFreezeOwner } = record;
        if (
          record.stopReason !== 'idle' ||
          !stopId ||
          !stopFreezeOwner ||
          !(await store.canReclaimIdleStop(key, stopId, stopFreezeOwner, jobId))
        )
          return { kind: 'waiting' };
        idle = { stopId, freezeOwner: stopFreezeOwner };
      }
      const originalStop = idle;
      const physical = physicalScope(key, signal, originalStop?.freezeOwner);
      const scope = originalStop
        ? {
            ...physical,
            async assertCurrent() {
              await physical.assertCurrent();
              const current = await store.read(key.personId);
              if (
                !current ||
                !sameDEntryAccountHost(current.key, key) ||
                current.phase !== 'stopping' ||
                current.stopReason !== 'idle' ||
                current.stopId !== originalStop.stopId ||
                current.stopFreezeOwner !== originalStop.freezeOwner ||
                current.jobId !== jobId
              )
                return unavailable();
              signal.throwIfAborted();
            },
          }
        : physical;
      const mount = await attachedMount(scope);
      const result = await input.native.inspectAccountGuestJob(
        scope,
        jobId,
        mount,
      );
      if (originalStop) await scope.assertCurrent();
      const proof = result.joined
        ? { kind: 'job-joined' as const, host: key, jobId, receiptId: jobId }
        : undefined;
      if (proof) {
        clearOpeningSignal(key.personId, (entry) =>
          sameDEntryAccountHost(entry.host, key),
        );
        await input.control.retireAfterJobJoin?.(key, jobId, signal);
      }
      if (idle) {
        if (!proof && result.job.state !== 'running')
          return { kind: 'waiting' };
        return {
          kind: 'idle-undispatched',
          ...idle,
          host: key,
          jobId,
          orphanedFreeze: true,
          ...(proof && { joined: proof }),
        };
      }
      if (proof) return { kind: 'stopped', proof };
      if (result.job.state !== 'running') return { kind: 'waiting' };
      // Join a known exit even if the old egress cannot be restored. An
      // acknowledged job can also survive a crash before publishReady.
      await input.restoreEgress?.(key, signal);
      const attach = input.native.attachAccountGuestJob?.bind(input.native);
      if (attach) {
        const recovery = input.control.recoverRetained?.(
          key,
          jobId,
          signal,
          async (active) => {
            const retained = physicalScope(key, active);
            const attestRetained = () =>
              input.native.attestAccountGuest(
                retained,
                input.resolveLaunchProfile(key.organizationId),
                {
                  attachedMount: mount,
                  stage: 'host-start',
                },
              );
            const seal = nativeTracksAttest
              ? await attestRetained()
              : await measurePersonVmStartupTiming(
                  attestRetained,
                  (durationMs) => ({
                    phase: 'attest',
                    durationMs,
                    stage: 'host-start',
                  }),
                  input.onStartupTiming,
                );
            const job = await attach(retained, jobId, mount).catch(
              (error: unknown) => {
                if (
                  error instanceof PersonVmError &&
                  error.code === 'RUNTIME_NOT_READY'
                )
                  throw new RetainedAccountJobUnavailable(error);
                throw error;
              },
            );
            return { scope: physicalScope(key, lifetime), mount, job, seal };
          },
        );
        if (recovery) trackOpeningSignal(key, recovery, { keepExisting: true });
        const retired = await recovery?.catch(async (error: unknown) => {
          if (!(error instanceof RetainedAccountJobUnavailable)) throw error;
          // An overlapping observer can join the job after our running
          // sample and before attach. Only a second exact join proves it.
          const refreshed = await input.native.inspectAccountGuestJob(
            scope,
            jobId,
            mount,
          );
          if (!refreshed.joined) throw error;
          return {
            kind: 'job-joined',
            host: key,
            jobId,
            receiptId: jobId,
          } as const;
        });
        if (retired) {
          signal.throwIfAborted();
          if (
            !sameDEntryAccountHost(retired.host, key) ||
            retired.jobId !== jobId ||
            retired.receiptId !== jobId
          )
            return unavailable();
          clearOpeningSignal(key.personId, (entry) =>
            sameDEntryAccountHost(entry.host, key),
          );
          await input.control.retireAfterJobJoin?.(key, jobId, signal);
          return { kind: 'stopped', proof: retired };
        }
      }
      return (await exactControl(key, jobId, signal))
        ? { kind: 'ready', host: key, jobId }
        : { kind: 'waiting' };
    },

    recover: input.recover ?? (async () => null),
    recoverPromptAcceptance: input.recoverPromptAcceptance,
    withIdleFence:
      input.withIdleFence ?? ((_host, _signal, operation) => operation(null)),
  };
  const supervisor = createAccountHostSupervisor({
    store,
    process,
    lifetime,
    ...(input.onReady && {
      async onReady(host, jobId, signal) {
        const port = await exactControl(host, jobId, signal);
        if (!port) return unavailable();
        await withoutPersonVmStartupTiming(() => input.onReady!(port, signal));
      },
    }),
  });

  const watches = new Map<
    string,
    { revision: { value: number }; joined: Promise<void> }
  >();
  const starting = new Set<Promise<unknown>>();
  function watchFirstCleanup(binding: PersonVmBinding) {
    const report = input.onSupervisorError;
    if (!report || lifetime.aborted) return;
    firstCleanupPending.set(binding.personId, binding);
    watchAccount(binding.personId, report);
  }

  function watchAccount(
    personId: string,
    onError: NonNullable<typeof input.onSupervisorError>,
  ) {
    lifetime.throwIfAborted();
    const existing = watches.get(personId);
    if (existing) {
      existing.revision.value++;
      return existing.joined;
    }
    const revision = { value: 0 };
    const joined = withoutPersonVmStartupTiming(() =>
      supervisor.supervise({
        async currentVm() {
          const requested = revision.value;
          const row = await input.vmStore.read(personId, lifetime);
          lifetime.throwIfAborted();
          if (!row) return null;
          const binding = row.instanceId
            ? {
                personId,
                vmId: row.vmId,
                organizationId: row.organizationId,
                instanceId: row.instanceId,
                leaseEpoch: row.leaseEpoch,
              }
            : null;
          const firstCleanup = firstCleanupPending.get(personId);
          if (
            firstCleanup &&
            binding &&
            !sameDEntryAccountVm(binding, firstCleanup)
          )
            clearFirstCleanup(firstCleanup);
          const firstStop = firstStops.get(personId);
          if (!row.leaseOwner && (firstStop || (firstCleanup && binding))) {
            const host = await store.read(personId);
            if (
              host &&
              firstStop &&
              !firstStop.task &&
              firstStops.get(personId) === firstStop &&
              !sameDEntryAccountHost(firstStop.host, host.key)
            ) {
              // The current A3 generation could only replace the reservation
              // after its predecessor stopped. Join a lost first-stop ACK.
              firstStops.delete(personId);
              clearFirstCleanup(firstStop.host);
            }
            if (
              binding &&
              host &&
              (host.jobId === null ||
                (firstStop?.orphanJobId != null &&
                  host.jobId === firstStop.orphanJobId)) &&
              sameDEntryAccountVm(host.key, binding) &&
              firstStop &&
              firstStops.get(personId) === firstStop &&
              sameDEntryAccountHost(firstStop.host, host.key)
            ) {
              await stopReservedFirstHost(host.key, firstStop.orphanJobId);
              return null;
            }
            const pending = firstCleanupPending.get(personId);
            if (
              binding &&
              pending &&
              sameDEntryAccountVm(pending, binding) &&
              row.phase === 'running' &&
              (await stopEmptyPhysical(binding))
            )
              return null;
          }
          if (
            (row.phase === 'stopped' ||
              row.phase === 'cold' ||
              row.phase === 'deleted') &&
            !row.leaseOwner &&
            !row.egressReceipt &&
            !firstCleanupPending.has(personId) &&
            !firstStops.has(personId) &&
            (await store.canRetirePhysicalWatch(row, lifetime))
          ) {
            // A start or cleanup can register while the terminal SELECT is
            // outstanding. Only retire the exact unrenewed subscription.
            lifetime.throwIfAborted();
            if (requested === revision.value) {
              watches.delete(personId);
              return 'retired';
            }
          }
          if (
            row.phase !== 'running' ||
            !binding ||
            !row.nativeCreated ||
            !row.diskRetained
          )
            return null;
          if (row.leaseOwner) {
            const stopped = await store.read(personId);
            if (
              !stopped?.jobId ||
              !stopped.stopId ||
              stopped.phase !== 'stopping' ||
              stopped.stopReason !== 'idle' ||
              stopped.stopFreezeOwner !== row.leaseOwner ||
              !sameDEntryAccountVm(stopped.key, binding)
            )
              return null;
          }
          return binding;
        },
        intervalMs: 1_000,
        onError,
      }),
    ).finally(() => {
      if (watches.get(personId)?.revision === revision)
        watches.delete(personId);
    });
    watches.set(personId, { revision, joined });
    void joined.catch(onError);
    return joined;
  }

  function runningControl(
    binding: PersonVmBinding,
    signal: AbortSignal,
    expected?: { host: DEntryAccountHostKey; jobId: string },
    observe?: true,
  ) {
    return readRunningControl(binding, signal, {
      expected,
      observe,
      shortRead: true,
    });
  }

  function readRoutePreparation(
    { root, loginId, host, jobId }: AccountRouteScope,
    signal: AbortSignal,
  ) {
    return withDatabaseShortRead(
      signal,
      async (tx, active) => {
        const started = performance.now();
        const [login] = await tx<
          { remaining_ms: number; employee_id: string | null }[]
        >`
        select (extract(epoch from (s.expires_at - clock_timestamp())) * 1000)::float8 remaining_ms,
          (select a.employee_id from allrice_employee_instances i
            join allrice_employee_assignments a on a.id=i.assignment_id
            where i.id=${root.employeeInstanceId} and i.organization_id=${root.organizationId}
              and i.workspace_id=${root.workspaceId} and i.owner_id=s.user_id) employee_id
        from allrice_sessions s
        where s.id=${loginId} and s.user_id=${host.personId} and s.revoked_at is null`;
        const window = workbenchLoginWindow(started, login?.remaining_ms);
        assertWorkbenchLoginDeadline(window);
        const vm = await input.vmStore.read(host.personId, active, tx);
        if (
          !vm?.instanceId ||
          !sameDEntryAccountVm(host, { ...vm, instanceId: vm.instanceId }) ||
          vm.phase !== 'running' ||
          !vm.nativeCreated ||
          !vm.diskRetained ||
          vm.leaseOwner !== null ||
          !vm.egressReceipt
        )
          return null;
        const row = await store.read(host.personId, tx);
        if (
          !row ||
          !sameDEntryAccountHost(host, row.key) ||
          row.phase !== 'running' ||
          row.jobId !== jobId
        )
          return null;
        return {
          loginDeadline: window.stopAt,
          employeeId: login?.employee_id ?? null,
        };
      },
      getDatabase(),
    );
  }

  /** Share the prepared locator while looking up the local carrier. The
   * current login, VM access and carrier are proved in the same fresh read. */
  async function checkWorkbenchRoute(
    address: AccountRouteScope,
    binding: PersonVmBinding,
    signal: AbortSignal,
    check: (
      current: StageAAccountGuestControl,
      active: AbortSignal,
    ) => Promise<void>,
    observe?: true,
    checkBinding?: (
      tx: BusinessTransaction,
      active: AbortSignal,
    ) => Promise<void>,
  ) {
    const { root, host, jobId } = address;
    if (
      !sameDEntryAccountVm(binding, host) ||
      root.vmId !== binding.vmId ||
      root.personId !== binding.personId ||
      root.organizationId !== binding.organizationId
    )
      throw new AccountWorkbenchHostLost();
    const verifyCarrier = async (
      port: StageAAccountGuestControl,
      active: AbortSignal,
    ) => {
      let bindingChecked = !checkBinding;
      await withAccountWorkbenchCarrierRead(
        address,
        async (checking, read) => {
          const sql = getDatabase();
          const prove = async (tx: BusinessTransaction, live: AbortSignal) => {
            await checkBinding?.(tx, live);
            if (requireCutover)
              await assertDEntryCutoverAdmission(tx, 'account', live);
            const deadline = await readWorkbenchLoginDeadline(tx, address);
            await read(tx, live);
            return deadline;
          };
          const deadline = PostgresPersonVmStore.usesDedicatedReads()
            ? await PostgresPersonVmStore.readDedicatedSql(
                sql.options,
                checking,
                (tx) => prove(tx, checking),
              )
            : await withDatabaseShortRead(
                checking,
                (tx, live) =>
                  withContentPrincipalReadSnapshot(
                    tx,
                    {
                      actor: { type: 'user', id: host.personId },
                      organizationId: host.organizationId,
                      workspaceId: root.workspaceId,
                      sessionId: address.loginId,
                    },
                    () => prove(tx, live),
                  ),
                sql,
                { repeatableRead: true },
              );
          assertWorkbenchLoginDeadline(deadline);
          checking.throwIfAborted();
          bindingChecked = true;
        },
        () => check(port, active),
      );
      if (!bindingChecked) throw unavailable();
    };
    if (!PostgresPersonVmStore.usesDedicatedReads()) {
      const attached = input.control.attached?.(host, jobId);
      if (attached) {
        try {
          await verifyCarrier(attached, signal);
          attached.revoked?.throwIfAborted();
        } catch (error) {
          signal.throwIfAborted();
          if (
            error instanceof PersonVmError &&
            (error.code === 'LEASE_LOST' || error.code === 'RUNTIME_NOT_READY')
          )
            await runningControl(binding, signal, address, observe);
          throw error;
        }
        return;
      }
      const routed = await routes.withRoute(
        address,
        signal,
        readRoutePreparation,
        async (active) => {
          const port = await exactControl(host, jobId, active, {
            shortRead: true,
          });
          if (!port || port.revoked?.aborted) return false;
          await verifyCarrier(port, active);
          return true;
        },
      );
      if (routed) return;
    }
    // A busy lease or an unstable Host still uses the existing live probes
    // and exact loss classification, including the idle-freeze retry path.
    await verifyCarrier(
      await runningControl(binding, signal, address, observe),
      signal,
    );
  }

  async function readRunningControl(
    binding: PersonVmBinding,
    signal: AbortSignal,
    options?: {
      expected?: { host: DEntryAccountHostKey; jobId: string };
      observe?: true;
      shortRead: true;
    },
  ) {
    const { expected, observe } = options ?? {};
    if (requireCutover)
      await assertDEntryCutoverOpen(
        'account',
        observe || !options ? signal : undefined,
      );
    const dedicated = !options && store.withDedicatedRead !== undefined;
    const readOptions =
      options || dedicated ? { shortRead: true as const } : undefined;
    const read = async (transaction?: BusinessTransaction, active = signal) => {
      let busy: AccountAuthorityLeaseBusy | undefined;
      try {
        await assertPhysical(
          binding,
          active,
          transaction ? { transaction } : readOptions,
        );
      } catch (error) {
        active.throwIfAborted();
        if (
          expected &&
          error instanceof PersonVmError &&
          error.code === 'LEASE_LOST'
        )
          throw new AccountWorkbenchHostLost();
        if (!(error instanceof AccountAuthorityLeaseBusy)) throw error;
        busy = error;
      }
      const readHost = () => store.read(binding.personId);
      const row = await (transaction
        ? store.read(binding.personId, transaction)
        : readOptions?.shortRead
          ? PostgresPersonVmStore.withProofReadSignal(
              binding.personId,
              active,
              readHost,
            )
          : readHost());
      return { row, busy };
    };
    const snapshot =
      !dedicated &&
      readOptions?.shortRead &&
      !PostgresPersonVmStore.usesDedicatedReads() &&
      store.withReadSnapshot;
    const { row, busy } =
      dedicated && store.withDedicatedRead
        ? await store.withDedicatedRead(signal, read)
        : snapshot
          ? await snapshot(signal, read)
          : await read();
    signal.throwIfAborted();
    const stopping =
      row?.phase === 'stopping' && (busy || row.stopReason === 'idle');
    if (
      expected &&
      row?.phase === 'running' &&
      row.jobId &&
      (!sameDEntryAccountHost(row.key, expected.host) ||
        row.jobId !== expected.jobId)
    )
      throw new DEntryNativeHostReplaced();
    if (
      expected &&
      (!row ||
        !sameDEntryAccountHost(row.key, expected.host) ||
        row.jobId !== expected.jobId ||
        (row.phase !== 'running' && !stopping))
    )
      throw new AccountWorkbenchHostLost();
    // Idle can commit between the physical read and this Host read.
    if (expected && (busy || stopping))
      throw busy ?? new AccountAuthorityLeaseBusy();
    if (
      !row?.jobId ||
      row.phase !== 'running' ||
      !sameDEntryAccountVm(row.key, binding)
    )
      return unavailable();
    if (busy) throw busy;
    const port =
      (snapshot && input.control.attached?.(row.key, row.jobId)) ||
      (await exactControl(row.key, row.jobId, signal, readOptions));
    signal.throwIfAborted();
    return port && !port.revoked?.aborted ? port : unavailable();
  }

  const runtime: PersonVmRuntimePort = {
    async memoryGuestPlan(binding, signal, web) {
      const plan = await input.memoryGuestPlan(binding, signal, web);
      return {
        ...plan,
        files: [...plan.files, ...(await readStageAAccountGuestFiles())],
      };
    },
    async start(binding, signal, scope, web) {
      return measurePersonVmStartupTimingExcluded(
        async () => {
          if (!web || !sameDEntryAccountVm(binding, web.receipt.binding))
            return unavailable();
          const profile = input.resolveLaunchProfile(binding.organizationId);
          const mount = await attachedMount(scope);
          if (nativeTracksAttest) {
            await input.native.attestAccountGuest(scope, profile, {
              attachedMount: mount,
              stage: 'before-layout',
            });
          } else {
            await measurePersonVmStartupTiming(
              () =>
                input.native.attestAccountGuest(scope, profile, {
                  attachedMount: mount,
                  stage: 'before-layout',
                }),
              (durationMs) => ({
                phase: 'attest',
                durationMs,
                stage: 'before-layout',
              }),
              input.onStartupTiming,
            );
          }
          const employeeIds = web.receipt.endpoints.map(
            ({ employeeInstanceId }) => employeeInstanceId,
          );
          const job = await scope.launch({
            executable: '/usr/local/bin/node',
            args: [
              '--input-type=module',
              '-e',
              provisionStageAAccountGuest,
              JSON.stringify(employeeIds),
            ],
            workdir: '/work',
          });
          const exit = await job.wait(signal).catch(async (cause: unknown) => {
            try {
              await job.cancelAndWait(AbortSignal.timeout(10_000));
            } catch (cleanup) {
              throw new PersonVmError('CLEANUP_INCOMPLETE', {
                cause: new AggregateError([cause, cleanup]),
              });
            }
            throw cause;
          });
          if (exit.exitCode !== 0 || exit.timedOut) return unavailable();
          await scope.assertCurrent();
          if (!employeeIds.length) emptyPhysical.set(binding.personId, binding);
        },
        ['attest'],
        (durationMs) => ({ phase: 'stageA', durationMs }),
        input.onStartupTiming,
      );
    },
    async afterAccountPhysicalStart(binding, _check, signal, context) {
      signal.throwIfAborted();
      lifetime.throwIfAborted();
      using activeLink = createLinkedAbortSignal([signal, lifetime], {
        timeoutMs: AFTER_PHYSICAL_START_TIMEOUT_MS,
      });
      const active = activeLink.signal;
      let settledHostDuringAcquire: DEntryAccountHostKey | undefined;
      const settlementListener: SettlementListener = {
        binding,
        notify(host) {
          if (sameDEntryAccountVm(host, binding))
            settledHostDuringAcquire = host;
        },
      };
      const listeners = registerSettlementListener(binding, settlementListener);
      let operation: Promise<void> | undefined;
      try {
        operation = measurePersonVmStartupTimingExcluded(
          async () => {
            let activeOpeningWaits = 0;
            let noSignalWaits = 0;
            let lastOpening: OpeningWaitSignal | undefined;
            let retriedImmediately = false;
            for (;;) {
              settledHostDuringAcquire = undefined;
              emitPersonVmStartupTiming(
                { phase: 'acquire' },
                input.onStartupTiming,
              );
              const result = await supervisor.acquire(binding, active, context);
              active.throwIfAborted();
              if (result.kind === 'ready') {
                clearOpeningSignal(result.host.personId, (entry) =>
                  sameDEntryAccountHost(entry.host, result.host),
                );
                return;
              }
              if (result.kind !== 'waiting') return unavailable();
              if (
                !retriedImmediately &&
                settledHostDuringAcquire &&
                sameDEntryAccountHost(settledHostDuringAcquire, result.host)
              ) {
                retriedImmediately = true;
                activeOpeningWaits = 0;
                noSignalWaits = 0;
                lastOpening = undefined;
                continue;
              }
              retriedImmediately = false;
              const opening = activeOpeningSignal(result.host);
              let delayMs: number;
              if (opening) {
                if (opening !== lastOpening) activeOpeningWaits = 0;
                lastOpening = opening;
                noSignalWaits = 0;
                delayMs = selectScheduledDelayMs(
                  ACTIVE_OPENING_HEARTBEAT_SCHEDULE_MS,
                  activeOpeningWaits++,
                );
              } else {
                lastOpening = undefined;
                activeOpeningWaits = 0;
                delayMs = selectScheduledDelayMs(
                  NO_LOCAL_OPENING_BACKOFF_SCHEDULE_MS,
                  noSignalWaits++,
                );
              }
              const outcome = await waitForNextAcquire(
                active,
                delayMs,
                opening,
              );
              active.throwIfAborted();
              if (outcome === 'settled') {
                activeOpeningWaits = 0;
                noSignalWaits = 0;
                lastOpening = undefined;
              }
            }
          },
          ['launchPrep', 'attest', 'stage', 'dispatch'],
          (durationMs) => ({ phase: 'guestReadyWait', durationMs }),
          input.onStartupTiming,
        );
        starting.add(operation);
        await operation;
      } finally {
        if (operation) starting.delete(operation);
        unregisterSettlementListener(
          binding.personId,
          listeners,
          settlementListener,
        );
        if (!hasSettlementListenerForVm(binding)) {
          clearOpeningSignal(binding.personId, (entry) =>
            sameDEntryAccountVm(entry.host, binding),
          );
        }
        // A disconnected first page must not detach the account supervisor
        // from a job already acknowledged by the provider.
        if (input.onSupervisorError && !lifetime.aborted)
          watchAccount(binding.personId, input.onSupervisorError);
      }
    },
    async retireAfterAccountStartFailure(binding) {
      // A failure can arrive before acquire sees the foreground login.
      // Take the A3 launch reservation before touching the physical VM.
      try {
        await stopEmptyPhysical(binding);
      } catch (error) {
        watchFirstCleanup(binding);
        throw error;
      }
    },
    async retireAfterNativeStop(binding, signal) {
      clearOpeningSignal(binding.personId, (entry) =>
        sameDEntryAccountVm(entry.host, binding),
      );
      await input.control.retireAfterPhysicalStop(binding, signal);
      if (ownsEmptyPhysical(binding)) emptyPhysical.delete(binding.personId);
      clearFirstCleanup(binding);
    },
    async assertScheduledReady(binding, signal, expected) {
      const port = await runningControl(binding, signal);
      await port.assertScheduledReady(signal, expected);
      signal.throwIfAborted();
    },
    async activity(binding, signal) {
      // Startup takeover can sample while the physical lease is held.
      return PostgresPersonVmStore.withDedicatedReads(async () => {
        const port = await readRunningControl(binding, signal);
        const sample = await port.activity(signal);
        signal.throwIfAborted();
        if (!sameDEntryAccountVm(binding, sample.binding)) return unavailable();
        return sample;
      });
    },
    async readiness(binding, signal, context, editor) {
      const port = await runningControl(binding, signal);
      if (!context || !editor) return unavailable();
      return { binding, ...(await port.editor(context, editor, signal)) };
    },
  };

  return {
    runtime,
    supervisor,
    store,
    runningControl,
    checkWorkbenchRoute,
    watchAccount,
    async close() {
      closing.abort();
      await Promise.allSettled([
        routes.close(),
        ...[...watches.values()].map(({ joined }) => joined),
        ...starting,
      ]);
      for (const personId of [...openingSignals.keys()])
        clearOpeningSignal(personId);
      settlementListeners.clear();
    },
    /** Build the A6 address from a Worker-authenticated business selection.
     * The account control supplies its Workspace. A1 checks the same writer
     * generation while looking up or pinning the root and its preset. */
    async openWorkbenchRoot(
      context: RequestContext,
      binding: PersonVmBinding,
      identity: DEntryIdentity,
      signal: AbortSignal,
      observe?: true,
      mode?: 'workbench',
    ) {
      const {
        organizationId,
        personId,
        workspaceId,
        employeeInstanceId,
        threadId,
      } = identity;
      if (
        context.actor.type !== 'user' ||
        context.actor.id !== personId ||
        context.organizationId !== organizationId ||
        !threadId ||
        binding.personId !== personId ||
        binding.organizationId !== organizationId
      )
        return unavailable();
      const port = await runningControl(binding, signal, undefined, observe);
      const nativeWorkspaceId = port.enrollEmployee
        ? await port.enrollEmployee(context, identity, signal)
        : await port.employeeWorkspace(employeeInstanceId, signal);
      if (!nativeWorkspaceId) return unavailable();
      if (ownsEmptyPhysical(binding)) emptyPhysical.delete(binding.personId);
      const root = await createEmployeeSessionAuthority(
        port.sessions,
        port.host,
        requireCutover,
      ).open(
        context,
        binding,
        {
          organizationId,
          personId,
          vmId: binding.vmId,
          workspaceId,
          employeeInstanceId,
          threadId,
          nativeWorkspaceId,
          cwd: '/work/employees/' + employeeInstanceId,
        },
        signal,
        undefined,
        undefined,
        mode,
      );
      const current = await runningControl(binding, signal, undefined, observe);
      if (
        !sameDEntryAccountHost(port.host, current.host) ||
        current.jobId !== port.jobId
      )
        return unavailable();
      return DEntryAccountWorkbenchRootSchema.parse({
        organizationId,
        personId,
        vmId: root.vmId,
        workspaceId,
        employeeInstanceId,
        threadId: root.threadId,
        nativeWorkspaceId: root.nativeWorkspaceId,
        nativeSessionId: root.nativeSessionId,
      });
    },
    async sessionAuthority(
      context: RequestContext,
      binding: PersonVmBinding,
      target: DEntryEmployeeSessionTarget,
      signal: AbortSignal,
    ) {
      const port = await runningControl(binding, signal);
      const workspace = await port.employeeWorkspace(
        target.employeeInstanceId,
        signal,
      );
      if (!workspace || workspace !== target.nativeWorkspaceId)
        return unavailable();
      const authority = createEmployeeSessionAuthority(
        port.sessions,
        port.host,
        requireCutover,
      );
      return {
        open: (reuseNativeSessionId?: string) =>
          authority.open(
            context,
            binding,
            target,
            signal,
            reuseNativeSessionId,
          ),
        inherit: (parentId: string, childId: string) =>
          authority.inherit(
            context,
            binding,
            target,
            parentId,
            childId,
            signal,
          ),
        dispatch: <T>(
          nativeSessionId: string,
          send: (id: string, active: AbortSignal) => Promise<T>,
        ) =>
          authority.dispatch(
            context,
            binding,
            target,
            nativeSessionId,
            signal,
            send,
          ),
      };
    },
  };
}

/** Single assembly entry for the release installer and isolated Person VM
 * tests. Keep the four generations on the same real VM store and providers. */
export function createStageAAccountPersonVm(
  vm: Omit<
    ConstructorParameters<typeof PersonVmService>[0],
    'runtime' | 'native'
  > & {
    native: Native & ConstructorParameters<typeof PersonVmService>[0]['native'];
  },
  account: Omit<
    Parameters<typeof createStageAAccountRuntime>[0],
    'native' | 'vmStore' | 'disk'
  >,
) {
  const assembly = createStageAAccountRuntime({
    ...account,
    native: vm.native,
    vmStore: vm.store,
    disk: vm.disk,
    stopUnlaunchedFirstHost: (binding): Promise<void> =>
      service.shutdownOwned(binding),
  });
  const service = new PersonVmService({ ...vm, runtime: assembly.runtime });
  return {
    ...assembly,
    service,
  };
}
