import { performance } from 'node:perf_hooks';
import {
  accountBrowserPresenceCheckMs,
  accountBrowserPresenceMs,
  sameDEntryAccountHost,
  sameDEntryAccountVm,
  type DEntryAccountHostKey,
} from '@allrice/contracts';
import {
  createDEntryTaskQueue,
  hasUnfinishedDEntryA2Writes,
  hasUnfinishedDEntryHostToolOperations,
  runDEntryCutoverWrite,
  type DEntryAccountHostStore,
} from '@allrice/database';
import {
  createLinkedAbortSignal,
  PersonVmError,
  type PersonVmService,
  type PersonVmStore,
} from '@allrice/person-vm';
import type { DEntryAccountHostProcessPort } from '../native-web/account-host-supervisor.js';
import type { StageAAccountControlPort } from '../native-web/account-runtime.js';
import type { DEntryAccountDocument } from '../d-entry/account-workbench-http.js';

const unavailable = () => new PersonVmError('ACTIVITY_UNKNOWN');
const quietQueue = (activity: { active: number; queued: number } | null) =>
  activity !== null && !activity.active && !activity.queued;

/** The account supervisor already samples all locally owned generations.
 * Keep CPU and calendar activity authority in the authenticated Native Host,
 * and let the physical lease exclude browser writers and A4 submissions. */
export function createProductionAccountIdle(input: {
  native: Pick<
    StageAAccountControlPort,
    'readIdleSample' | 'idleSampleCurrent'
  >;
  store: PersonVmStore;
  account: DEntryAccountHostStore;
  service(): Pick<PersonVmService, 'stopIdleAccount'>;
  enabled(host: DEntryAccountHostKey): boolean;
  upgradeInProgress?: (() => boolean) | undefined;
  idleMs: number;
  sampleIntervalMs: number;
  leaseTtlMs: number;
  now?: () => Date;
  monotonic?: () => number;
}) {
  const { native } = input;
  const readNative = native.readIdleSample;
  const now = input.now ?? (() => new Date());
  const monotonic = input.monotonic ?? (() => performance.now());
  const clock = new Map<
    string,
    {
      host: DEntryAccountHostKey;
      revision: number;
      physicalActivity: string;
      since: Date;
      sinceMono: number;
      sampled: number;
    }
  >();
  const transitions = new Set<string>();
  type BrowserPresence = {
    host: DEntryAccountHostKey;
    expires: number;
    timer: ReturnType<typeof setTimeout>;
    forget(): void;
  };
  const browsers = new Map<string, Map<AbortSignal, BrowserPresence>>();
  type PendingBrowserCheck = {
    host: DEntryAccountHostKey;
    checking: AbortSignal;
    settled: Promise<void>;
  };
  const pending = new Set<PendingBrowserCheck>();
  type BrowserBinding = Pick<DEntryAccountHostKey, 'personId' | 'vmId'>;
  type BrowserCarrier = {
    vmId: string;
    connected: boolean;
    close(): void;
  };
  const browserCarriers = new Map<string, Set<BrowserCarrier>>();
  const upgradeBrowserFences = new Map<string, string>();
  const presentationWrites = new Map<string, number>();
  const boundDocuments = new WeakMap<
    DEntryAccountDocument,
    DEntryAccountDocument
  >();
  let taskQueue: ReturnType<typeof createDEntryTaskQueue> | undefined;

  function observeBrowserPresence(
    host: DEntryAccountHostKey,
    connection: AbortSignal,
  ) {
    if (connection.aborted) return;
    const { personId } = host;
    const pages =
      browsers.get(personId) ?? new Map<AbortSignal, BrowserPresence>();
    const expires = monotonic() + accountBrowserPresenceMs;
    const existing = pages.get(connection);
    if (existing) {
      if (!sameDEntryAccountHost(existing.host, host)) return;
      existing.expires = expires;
      existing.timer.refresh();
    } else {
      const forget = () => {
        clearTimeout(timer);
        connection.removeEventListener('abort', forget);
        pages.delete(connection);
        if (!pages.size) browsers.delete(personId);
      };
      const timer = setTimeout(forget, accountBrowserPresenceMs).unref();
      pages.set(connection, { host, expires, timer, forget });
      browsers.set(personId, pages);
      connection.addEventListener('abort', forget, { once: true });
    }
    // A page that opens and closes between samples also interrupts idle.
    const candidate = clock.get(personId);
    if (candidate && sameDEntryAccountHost(candidate.host, host))
      clock.delete(personId);
  }

  function hasBrowserPresence(host: DEntryAccountHostKey) {
    const pages = browsers.get(host.personId);
    if (!pages) return false;
    const sampled = monotonic();
    let present = false;
    for (const entry of pages.values()) {
      if (entry.expires <= sampled) entry.forget();
      else if (sameDEntryAccountHost(entry.host, host)) present = true;
    }
    return present;
  }

  function assertUpgradeAdmissionOpen(binding?: BrowserBinding) {
    if (input.upgradeInProgress?.())
      throw new PersonVmError('RUNTIME_NOT_READY');
    if (binding && upgradeBrowserFences.get(binding.personId) === binding.vmId)
      throw new PersonVmError('LEASE_CONFLICT');
  }

  async function withPresentationWrite<T>(
    binding: BrowserBinding,
    work: () => Promise<T>,
  ) {
    assertUpgradeAdmissionOpen(binding);
    const { vmId } = binding;
    presentationWrites.set(vmId, (presentationWrites.get(vmId) ?? 0) + 1);
    try {
      return await work();
    } finally {
      const remaining = presentationWrites.get(vmId)! - 1;
      if (remaining) presentationWrites.set(vmId, remaining);
      else presentationWrites.delete(vmId);
    }
  }

  function bindBrowserCarrier(document: DEntryAccountDocument) {
    const existing = boundDocuments.get(document);
    if (existing) return existing;
    const carrier: DEntryAccountDocument = {
      ...document,
      registerBrowserCarrier(close) {
        const { personId, vmId } = document;
        assertUpgradeAdmissionOpen(document);
        const peers =
          browserCarriers.get(personId) ?? new Set<BrowserCarrier>();
        const peer = { vmId, connected: false, close };
        peers.add(peer);
        browserCarriers.set(personId, peers);
        return {
          connect() {
            assertUpgradeAdmissionOpen(document);
            peer.connected = true;
          },
          [Symbol.dispose]() {
            peers.delete(peer);
            if (!peers.size) browserCarriers.delete(personId);
          },
        };
      },
    };
    // The HTTP authority compares object identity when renewing a socket.
    boundDocuments.set(document, carrier);
    return carrier;
  }

  async function withUpgradeBrowserFence<T>(
    { personId, vmId }: BrowserBinding,
    work: (closeBrowsers: () => void) => Promise<T>,
  ) {
    if (upgradeBrowserFences.has(personId))
      throw new PersonVmError('LEASE_CONFLICT');
    if (presentationWrites.has(vmId)) throw new PersonVmError('VM_ACTIVE');
    upgradeBrowserFences.set(personId, vmId);
    const peers = browserCarriers.get(personId) ?? [];
    try {
      // Cancel handshakes that started before the fence. Established peers
      // stay connected until the physical stop passes its final activity check.
      for (const peer of peers)
        if (peer.vmId === vmId && !peer.connected) peer.close();
      return await work(() => {
        for (const peer of peers)
          if (peer.vmId === vmId && peer.connected) peer.close();
      });
    } finally {
      upgradeBrowserFences.delete(personId);
    }
  }

  function trackBrowserPresence(
    host: DEntryAccountHostKey,
    connection: AbortSignal,
    checking: AbortSignal,
    proof: Promise<unknown>,
  ) {
    const settled = new Promise<void>((resolve, reject) => {
      const expire = () => resolve();
      if (checking.aborted) expire();
      else checking.addEventListener('abort', expire, { once: true });
      void proof
        .then(() => {
          if (!checking.aborted) observeBrowserPresence(host, connection);
        })
        .then(resolve, reject)
        .finally(() => checking.removeEventListener('abort', expire));
    });
    const entry = { host, checking, settled };
    pending.add(entry);
    const remove = () => pending.delete(entry);
    void settled.then(remove, remove);
    return settled;
  }

  async function joinBrowserPresenceChecks(
    host: DEntryAccountHostKey,
    checking: AbortSignal,
  ) {
    const live = (proof: PendingBrowserCheck) =>
      !proof.checking.aborted && sameDEntryAccountHost(proof.host, host);
    using deadlineLink = createLinkedAbortSignal([checking], {
      timeoutMs: accountBrowserPresenceCheckMs,
    });
    const deadline = deadlineLink.signal;
    let expire!: () => void;
    const expired = new Promise<void>((resolve) => {
      expire = resolve;
    });
    deadline.addEventListener('abort', expire, { once: true });
    let waited = false;
    try {
      while (!deadline.aborted && !hasBrowserPresence(host)) {
        const checks = [...pending].filter(live).map((proof) => proof.settled);
        if (!checks.length) return { waited, pending: false };
        waited = true;
        await Promise.race([Promise.allSettled(checks), expired]);
      }
      return { waited, pending: [...pending].some(live) };
    } finally {
      deadline.removeEventListener('abort', expire);
    }
  }

  const withIdleFence: DEntryAccountHostProcessPort['withIdleFence'] = async (
    host,
    signal,
    operation,
  ) => {
    const { personId } = host;
    if (transitions.has(personId)) return operation(null);
    if (!readNative || !input.enabled(host) || hasBrowserPresence(host)) {
      clock.delete(personId);
      return operation(null);
    }

    let offered = false;
    let retainIdleWindow = false;
    try {
      const queue = (taskQueue ??= createDEntryTaskQueue(
        undefined,
        input.account,
        {
          requireCutover: true,
        },
      ));
      const started = monotonic();
      const [scope, physical] = await Promise.all([
        input.account.read(personId),
        input.store.read(personId, signal),
      ]);
      if (
        !scope ||
        scope.phase !== 'running' ||
        !sameDEntryAccountHost(scope.key, host) ||
        !physical?.instanceId ||
        physical.phase !== 'running' ||
        physical.leaseOwner ||
        physical.holds.length ||
        !sameDEntryAccountVm(host, {
          ...physical,
          instanceId: physical.instanceId,
        })
      )
        throw unavailable();
      // An open A2 operation already disproves idle. Don't request native
      // terminal or session inventories while a live page PTY owns a permit.
      if (await hasUnfinishedDEntryA2Writes(host)) {
        clock.delete(personId);
        return operation(null);
      }
      const sample = await readNative(host, signal);
      const quiet =
        sample.quiet &&
        quietQueue(await queue.readHostActivitySnapshot(host, signal)) &&
        !(await hasUnfinishedDEntryA2Writes(host)) &&
        !(await hasUnfinishedDEntryHostToolOperations(host));
      if (transitions.has(personId)) return operation(null);
      if (!quiet || hasBrowserPresence(host)) {
        clock.delete(personId);
        return operation(null);
      }
      signal.throwIfAborted();
      const sampled = monotonic();
      if (sampled - started > input.sampleIntervalMs) {
        clock.delete(personId);
        return operation(null);
      }
      const before = clock.get(personId);
      const continuous =
        before &&
        sameDEntryAccountHost(before.host, host) &&
        before.revision === sample.revision &&
        before.physicalActivity === physical.lastActivityAt &&
        sampled - before.sampled <= input.sampleIntervalMs * 2 &&
        scope.lastActivityAt.getTime() <= before.since.getTime();
      const window = continuous
        ? { ...before, sampled }
        : {
            host,
            revision: sample.revision,
            physicalActivity: physical.lastActivityAt,
            since: now(),
            sinceMono: sampled,
            sampled,
          };
      clock.set(personId, window);
      if (sampled - window.sinceMono < input.idleMs) return operation(null);

      transitions.add(personId);
      try {
        return await runDEntryCutoverWrite('account', signal, (assertRelease) =>
          input.store.withLease(
            personId,
            { now, ttlMs: input.leaseTtlMs },
            async (lease) => {
              const owner = lease.ownerToken;
              const row = lease.row;
              if (
                !owner ||
                !row?.instanceId ||
                row.holds.length ||
                row.lastActivityAt !== window.physicalActivity ||
                !sameDEntryAccountVm(host, {
                  ...row,
                  instanceId: row.instanceId,
                })
              )
                return operation(null);
              using activeLink = createLinkedAbortSignal([
                signal,
                lease.signal,
              ]);
              const active = activeLink.signal;
              if (await lease.hasUnjoinedIdleStop?.(host)) throw unavailable();
              const sampleStillCurrent = () =>
                input.enabled(host) &&
                native.idleSampleCurrent?.(host, window.revision) &&
                !hasBrowserPresence(host) &&
                clock.get(personId) === window;
              const keepWindow = () => {
                clock.set(personId, { ...window, sampled: monotonic() });
                retainIdleWindow = true;
              };
              const verify = async (probe: AbortSignal, stopId?: string) => {
                using checkingLink = createLinkedAbortSignal([probe, active]);
                const checking = checkingLink.signal;
                if (
                  !input.enabled(host) ||
                  hasBrowserPresence(host) ||
                  clock.get(personId) !== window
                )
                  throw unavailable();
                await assertRelease(checking);
                await lease.guard();
                const sample = await readNative(host, checking, {
                  owner,
                  stopId,
                });
                if (
                  !sample.quiet ||
                  sample.revision !== window.revision ||
                  !quietQueue(await queue.readHostActivity(host, owner)) ||
                  (await hasUnfinishedDEntryA2Writes(host)) ||
                  (await hasUnfinishedDEntryHostToolOperations(host))
                )
                  throw unavailable();
                // A newly echoed Pong may be reading login and rollout. These
                // checks do not acquire this lease. Only a confirmed proof can
                // interrupt the idle window.
                const browser = await joinBrowserPresenceChecks(host, checking);
                if (!sampleStillCurrent()) throw unavailable();
                if (
                  !active.aborted &&
                  (browser.pending || (browser.waited && probe.aborted))
                ) {
                  // Retry the stop after the overlapping proof settles. This
                  // native sample remained current under the physical lease.
                  keepWindow();
                  throw unavailable();
                }
                checking.throwIfAborted();
              };
              await verify(active);
              offered = true;
              return await operation({
                sample: {
                  host,
                  continuousIdleSince: window.since,
                  continuousIdleMs: monotonic() - window.sinceMono,
                  nextWakeAt: null,
                  queued: 0,
                  active: 0,
                  activePtys: 0,
                  activeSchedules: 0,
                  cleanup: 'joined',
                },
                freezeOwner: owner,
                async stop(stopId, lifetime) {
                  let finalSampleStarted = false;
                  const result = await input
                    .service()
                    .stopIdleAccount(
                      host,
                      lease,
                      stopId,
                      lifetime,
                      (checking) => {
                        finalSampleStarted = true;
                        return verify(checking, stopId);
                      },
                    );
                  if (result === 'undispatched') {
                    // An early provider failure supplies no new activity.
                    // Keep the verified window for the next full recheck.
                    if (
                      !finalSampleStarted &&
                      !active.aborted &&
                      sampleStillCurrent()
                    )
                      keepWindow();
                    return { kind: 'undispatched' };
                  }
                  return {
                    kind: 'stopped',
                    proof: { kind: 'vm-stopped', host, receiptId: stopId },
                  };
                },
              });
            },
          ),
        );
      } finally {
        transitions.delete(personId);
        if (!retainIdleWindow) clock.delete(personId);
      }
    } catch (error) {
      if (!retainIdleWindow) clock.delete(personId);
      if (
        !offered &&
        error instanceof PersonVmError &&
        error.code === 'ACTIVITY_UNKNOWN'
      )
        return operation(null);
      throw error;
    }
  };
  return {
    withIdleFence,
    observeBrowserPresence,
    trackBrowserPresence,
    assertUpgradeAdmissionOpen,
    withPresentationWrite,
    bindBrowserCarrier,
    withUpgradeBrowserFence,
    stopping: () => transitions.size > 0,
    forget: (personId: string) => clock.delete(personId),
  };
}
