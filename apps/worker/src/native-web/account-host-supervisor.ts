import { setTimeout as delay } from 'node:timers/promises';
import {
  sameDEntryAccountHost,
  sameDEntryAccountVm,
  type DEntryAccountExecutionFence,
  type DEntryAccountHostKey,
  type DEntryAccountHostStop,
  type DEntryAccountRecoveryDecision,
  type DEntryAccountVm,
  type RequestContext,
} from '@allrice/contracts';
import type {
  DEntryAccountHostRecord,
  DEntryAccountHostStore,
} from '@allrice/database';
import {
  createLinkedAbortSignal,
  type PersonVmManagedJob,
} from '@allrice/person-vm';

type ReadyProcess = Readonly<{
  kind: 'ready';
  host: DEntryAccountHostKey;
  jobId: string;
}>;

export type DEntryAccountProcessObservation =
  | ReadyProcess
  | { kind: 'waiting' }
  | { kind: 'stopped'; proof: DEntryAccountHostStop }
  | Readonly<{
      kind: 'idle-undispatched';
      host: DEntryAccountHostKey;
      jobId: string;
      stopId: string;
      freezeOwner: string | null;
      orphanedFreeze?: true;
      joined?: DEntryAccountHostStop & { kind: 'job-joined' };
    }>;

export type DEntryAccountNativeRecoveryProof = Readonly<{
  executionId: string;
  predecessor: string;
  sessionId: string;
  messageId: string;
  cursor: number;
  disposition: 'native-resumable' | 'finished';
}>;

export type DEntryAccountIdleEvidence = Readonly<{
  host: DEntryAccountHostKey;
  continuousIdleSince: Date;
  continuousIdleMs: number;
  nextWakeAt: Date | null;
  queued: number;
  active: number;
  activePtys: number;
  activeSchedules: number;
  cleanup: 'joined' | 'unknown';
}>;

export type DEntryAccountIdleFence = Readonly<{
  sample: DEntryAccountIdleEvidence;
  freezeOwner: string;
  /** Use the existing Person VM physical stop and versioned wake barrier.
   * Pass stopId as its requestId so the physical dispatch audit precedes
   * native I/O. A positive receipt means exact compute and cleanup joined.
   * The only alternative is proof that this stop did not dispatch. */
  stop(
    stopId: string,
    signal: AbortSignal,
  ): Promise<
    | { kind: 'undispatched' }
    | { kind: 'stopped'; proof: DEntryAccountHostStop & { kind: 'vm-stopped' } }
  >;
}>;

/** Trusted provider port. Build against the exact Person VM managed job.
 * observe must work after Worker restart. Only return stopped after the
 * predecessor cannot execute or start late (joined job or exact physical stop).
 * A socket failure, an empty PID read, or a cancelled launch is not proof.
 * An abandoned launch with no job must be permanently fenced first. */
export interface DEntryAccountHostProcessPort {
  launch(
    host: DEntryAccountHostKey,
    lifetime: AbortSignal,
    firstAccount?: RequestContext,
  ): Promise<DEntryAccountProcessObservation>;
  canRelaunch?(vm: DEntryAccountVm, signal: AbortSignal): Promise<boolean>;
  /** Return idle-undispatched only with an exact live or joined Host and
   * released native/scheduler freeze. Restart observations use the original
   * token and orphanedFreeze even when the physical row has cleared it. SQL
   * requires the physical advisory lock and its canonical no-dispatch audit. */
  observe(
    record: DEntryAccountHostRecord,
    signal: AbortSignal,
  ): Promise<DEntryAccountProcessObservation>;
  /** Trusted A1 + A5 readback from the original native inbox/journal and
   * external-effect ledger. Only a pending native item or a genuinely
   * resumable native checkpoint qualifies. This probe never sends anything. */
  recover(
    host: DEntryAccountHostKey,
    prior: DEntryAccountExecutionFence,
    signal: AbortSignal,
  ): Promise<DEntryAccountNativeRecoveryProof | null>;
  recoverPromptAcceptance?(
    host: DEntryAccountHostKey,
    prior: DEntryAccountExecutionFence,
    signal: AbortSignal,
  ): Promise<DEntryAccountExecutionFence | null>;
  /** Hold native and scheduled admission while sampling and through the stop.
   * Unknown activity, gaps in continuous coverage and missing catalogs return
   * null. Do not begin physical stop without a final wake/lease check. */
  withIdleFence<T>(
    host: DEntryAccountHostKey,
    signal: AbortSignal,
    operation: (fence: DEntryAccountIdleFence | null) => Promise<T>,
  ): Promise<T>;
}

type Admission =
  | { kind: 'ready'; host: DEntryAccountHostKey }
  | { kind: 'waiting'; host: DEntryAccountHostKey }
  | { kind: 'wake-required' };

function observing(
  record: DEntryAccountHostRecord,
  vm: DEntryAccountVm,
  live: Pick<ReadyProcess, 'host' | 'jobId'>,
) {
  return (
    sameDEntryAccountVm(vm, record.key) &&
    sameDEntryAccountHost(record.key, live.host) &&
    (record.jobId === null || record.jobId === live.jobId)
  );
}

async function recoveryDecision(
  port: DEntryAccountHostProcessPort,
  key: DEntryAccountHostKey,
  prior: DEntryAccountExecutionFence,
  signal: AbortSignal,
): Promise<DEntryAccountRecoveryDecision> {
  if (prior.vmId !== key.vmId) return { state: 'needs-reconciliation' };
  if (prior.stage === 'claimed') return { state: 'requeue' };
  if (prior.stage === 'dispatching' || prior.stage === 'effect-unknown')
    return { state: 'needs-reconciliation' };

  const proof = await port.recover(key, prior, signal);
  signal.throwIfAborted();
  if (
    !proof ||
    proof.executionId !== prior.executionId ||
    proof.predecessor !== prior.generation ||
    proof.sessionId !== prior.nativeSessionId ||
    proof.messageId !== prior.messageId ||
    !Number.isSafeInteger(proof.cursor) ||
    prior.cursor === null ||
    proof.cursor < prior.cursor
  )
    return { state: 'needs-reconciliation' };
  if (proof.disposition === 'finished') return { state: 'finished' };
  if (proof.disposition === 'native-resumable')
    return { state: 'resume-native', cursor: proof.cursor };
  return { state: 'needs-reconciliation' };
}

/** Convert only an actual managed job join into a recoverable stop receipt.
 * The retained job must have been associated with this generation at launch. */
export async function joinAccountHostJob(
  host: DEntryAccountHostKey,
  job: PersonVmManagedJob,
  signal: AbortSignal,
): Promise<DEntryAccountHostStop> {
  if (!sameDEntryAccountVm(host, job.binding) || !job.jobId)
    throw Error('ACCOUNT_HOST_JOB_MISMATCH');
  await job.wait(signal);
  signal.throwIfAborted();
  return { kind: 'job-joined', host, jobId: job.jobId, receiptId: job.jobId };
}

export type AccountHostReconciliationStage =
  'physical-vm' | 'host-record' | 'native-job' | 'host-receipt' | 'idle-sample';

export function createAccountHostSupervisor(input: {
  store: DEntryAccountHostStore;
  process: DEntryAccountHostProcessPort;
  /** Worker lifecycle, independent of page requests. */
  lifetime: AbortSignal;
  onReady?(
    host: DEntryAccountHostKey,
    jobId: string,
    signal: AbortSignal,
  ): Promise<void>;
}) {
  const { store, process: port, lifetime } = input;

  async function publish(
    record: DEntryAccountHostRecord,
    live: ReadyProcess,
    signal: AbortSignal,
  ) {
    const key = record.key;
    signal.throwIfAborted();
    const alreadyPublished =
      record.phase === 'running' && record.jobId === live.jobId;
    if (!alreadyPublished) await store.registerJob(key, live.jobId);
    if (
      !alreadyPublished ||
      (await store.readyHostHasRecovery(key, live.jobId, signal))
    ) {
      for (const recorded of await store.readRecoveryCandidates(key)) {
        const prior =
          (await port.recoverPromptAcceptance?.(key, recorded, signal)) ??
          recorded;
        const decision = await recoveryDecision(port, key, prior, signal);
        signal.throwIfAborted();
        await store.recordRecovery(key, prior, decision);
      }
      signal.throwIfAborted();
      await store.publishReady(key);
    }
    signal.throwIfAborted();
    await input.onReady?.(key, live.jobId, signal);
    return { kind: 'ready', host: key } as const;
  }

  async function observe(
    record: DEntryAccountHostRecord,
    vm: DEntryAccountVm,
    native: DEntryAccountProcessObservation,
    signal: AbortSignal,
  ): Promise<Admission | null> {
    signal.throwIfAborted();
    if (native.kind === 'stopped') {
      if (
        sameDEntryAccountHost(record.key, native.proof.host) &&
        (await store.confirmStopped(native.proof))
      )
        return null;
    } else if (
      native.kind === 'idle-undispatched' &&
      record.phase === 'stopping' &&
      record.stopReason === 'idle' &&
      record.stopId === native.stopId &&
      record.stopFreezeOwner !== null &&
      (native.freezeOwner === null ||
        native.freezeOwner === record.stopFreezeOwner) &&
      observing(record, vm, native)
    ) {
      await store.withdrawIdleStop(
        record.key,
        native.stopId,
        record.stopFreezeOwner,
        {
          kind: 'observed',
          orphaned:
            native.orphanedFreeze === true || native.freezeOwner === null,
          joined: native.joined,
        },
      );
      if (native.joined) return null;
      // Process presence proves custody, not that this Worker still owns an
      // authenticated carrier. Observe again after the physical freeze lifts.
      const current = await store.read(record.key.personId);
      if (
        current?.phase === 'running' &&
        sameDEntryAccountHost(current.key, record.key)
      )
        return observe(
          current,
          vm,
          await port.observe(current, signal),
          signal,
        );
    } else if (
      native.kind === 'ready' &&
      record.phase !== 'stopping' &&
      observing(record, vm, native)
    )
      return publish(record, native, signal);
    return { kind: 'waiting', host: record.key };
  }

  async function acquire(
    vm: DEntryAccountVm,
    signal: AbortSignal,
    retryAfterStop = true,
    firstAccount?: RequestContext,
  ): Promise<Admission> {
    using acquisition = createLinkedAbortSignal([lifetime, signal]);
    const checking = acquisition.signal;
    checking.throwIfAborted();
    const reservation = await store.reserve(vm);
    const { record } = reservation;
    if (reservation.kind === 'launch') {
      // Only the PG winner can invoke launch. A page disconnect cannot drop
      // the exact job receipt and must not create a second launch.
      if (lifetime.aborted) {
        await store.confirmStopped({
          kind: 'launch-fenced',
          host: record.key,
          receiptId: record.key.generation,
        });
        lifetime.throwIfAborted();
      }
      const native = firstAccount
        ? await port.launch(record.key, lifetime, firstAccount)
        : await port.launch(record.key, lifetime);
      return (
        (await observe(record, vm, native, lifetime)) ?? {
          kind: 'waiting',
          host: record.key,
        }
      );
    }
    const observed = await port.observe(record, checking);
    const status = await observe(record, vm, observed, checking);
    if (status) return status;
    // This foreground/schedule demand is still outstanding. Consume the
    // confirmed predecessor and retry once under the current physical VM.
    if (retryAfterStop) return await acquire(vm, checking, false, firstAccount);
    return { kind: 'waiting', host: record.key };
  }

  async function stopIdle(
    record: DEntryAccountHostRecord,
    signal: AbortSignal,
  ): Promise<Admission> {
    return port.withIdleFence(record.key, signal, async (fence) => {
      const ready = { kind: 'ready', host: record.key } as const;
      if (!fence) return ready;
      const { sample } = fence;
      if (
        !sameDEntryAccountHost(sample.host, record.key) ||
        sample.cleanup !== 'joined' ||
        ![
          sample.queued,
          sample.active,
          sample.activePtys,
          sample.activeSchedules,
        ].every((count) => count === 0)
      )
        return ready;
      signal.throwIfAborted();
      const stop = await store.beginIdleStop(record.key, {
        freezeOwner: fence.freezeOwner,
        continuousSince: sample.continuousIdleSince,
        nextWakeAt: sample.nextWakeAt,
        continuousMs: sample.continuousIdleMs,
      });
      if (!stop) return ready;
      // Once committed, the actual stop and its ACK belong to the Worker,
      // not to the inspection caller. A failed ACK remains in 'stopping'.
      await store.markIdleStopDispatch(record.key, stop, fence.freezeOwner);
      const result = await fence.stop(stop, lifetime);
      if (result.kind === 'undispatched') {
        await store.withdrawIdleStop(
          record.key,
          stop,
          fence.freezeOwner,
          result,
        );
        return ready;
      }
      if (
        sameDEntryAccountHost(record.key, result.proof.host) &&
        result.proof.kind === 'vm-stopped' &&
        (await store.confirmStopped(result.proof))
      )
        return { kind: 'wake-required' };
      return { kind: 'waiting', host: record.key };
    });
  }

  async function reconcile(
    vm: DEntryAccountVm,
    signal: AbortSignal,
    stage?: (stage: AccountHostReconciliationStage) => void,
  ): Promise<Admission> {
    using reconciliation = createLinkedAbortSignal([lifetime, signal]);
    const checking = reconciliation.signal;
    checking.throwIfAborted();
    async function afterCrash() {
      if (port.canRelaunch && !(await port.canRelaunch(vm, checking)))
        return { kind: 'wake-required' } as const;
      return acquire(vm, checking);
    }
    stage?.('host-record');
    const row = await store.read(vm.personId);
    if (!row || row.phase === 'stopped') {
      if (row?.stopReason === 'crash') return await afterCrash();
      return { kind: 'wake-required' };
    }
    stage?.('native-job');
    const native = await port.observe(row, checking);
    stage?.('host-receipt');
    const status = await observe(row, vm, native, checking);
    if (!status) {
      const after = await store.read(vm.personId);
      // An idle Host stays asleep until explicit foreground/scheduler demand.
      if (after && after.phase !== 'stopped')
        return { kind: 'waiting', host: after.key };
      if (after?.stopReason === 'crash') return await afterCrash();
      return { kind: 'wake-required' };
    }
    if (row.phase === 'running' && status.kind === 'ready') {
      stage?.('idle-sample');
      return await stopIdle(row, checking);
    }
    return status;
  }

  return {
    acquire(
      vm: DEntryAccountVm,
      signal: AbortSignal,
      firstAccount?: RequestContext,
    ) {
      return acquire(vm, signal, true, firstAccount);
    },
    reconcile,
    /** A8 supplies the currently attested physical VM and owns closing this
     * loop. Each iteration joins before the next; an unknown stop is retried
     * by observation only. There is no expiry-based writer takeover. */
    async supervise(options: {
      currentVm(): Promise<DEntryAccountVm | null | 'retired'>;
      intervalMs: number;
      onError(
        error: unknown,
        diagnostic: {
          stage: AccountHostReconciliationStage;
          elapsedMs: number;
        },
      ): void;
    }) {
      while (!lifetime.aborted) {
        const started = performance.now();
        let phase: AccountHostReconciliationStage = 'physical-vm';
        try {
          const vm = await options.currentVm();
          if (vm === 'retired') return;
          if (vm)
            await reconcile(vm, lifetime, (stage) => {
              phase = stage;
            });
        } catch (error) {
          if (!lifetime.aborted)
            options.onError(error, {
              stage: phase,
              elapsedMs: Math.round(performance.now() - started),
            });
        }
        if (!lifetime.aborted)
          await delay(options.intervalMs, undefined, {
            signal: lifetime,
          }).catch((error: unknown) => {
            if (!lifetime.aborted) throw error;
          });
      }
    },
  };
}
