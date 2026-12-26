import type { PersonVmStartupTimingEvent } from '@allrice/person-vm';

export type DEntryStartupTimingOperation =
  | 'page-open'
  | 'editor-proof'
  | 'principal-wire'
  | 'account-first-entry'
  | 'account-prepare'
  | 'scheduled-wake';

export type DEntryStartupTimingReport = Readonly<{
  operation: DEntryStartupTimingOperation;
  outcome: 'ready' | 'failed';
  elapsedMs: number;
  phases: Readonly<Record<string, number>>;
  failedPhase?: string;
  failureCode?: string;
  phasesSumMs?: number;
  poolHit?: boolean;
  checkCount?: number;
  checkDurationsMs?: readonly number[];
  attestCount?: number;
  attestDurationsMs?: readonly number[];
  stageFileCount?: number;
  acquireCount?: number;
  workDiskAndArtifactDetails?: readonly unknown[];
}>;

/** Report phase durations without identity, session, artifact or RPC payloads. */
export function dEntryStartupTiming(
  operation: DEntryStartupTimingOperation,
  onReport?: (report: DEntryStartupTimingReport) => void,
) {
  const startedAt = performance.now();
  const phases: Record<string, number> = {};
  const rawPhases: Record<string, number> = {};
  const isAccountOperation =
    operation === 'account-first-entry' ||
    operation === 'account-prepare' ||
    operation === 'scheduled-wake';
  let hasAccountMetrics = isAccountOperation;
  let poolHit: boolean | undefined;
  let checkCount = 0;
  const checkDurationsMs: number[] = [];
  let attestCount = 0;
  const attestDurationsMs: number[] = [];
  let stageFileCount = 0;
  let acquireCount = 0;
  const artifactDetails: unknown[] = [];
  let rawGuestAuthMs = 0;
  let hasGuestAuth = false;
  let rawGuestReadyWaitMs = 0;
  let hasGuestReadyWait = false;
  let emitted = false;

  function addRawPhase(phase: string, durationMs: number) {
    if (emitted || !Number.isFinite(durationMs)) return;
    rawPhases[phase] = (rawPhases[phase] ?? 0) + Math.max(0, durationMs);
  }

  function buildPhases(): Record<string, number> {
    const merged: Record<string, number> = { ...phases };
    for (const [phase, durationMs] of Object.entries(rawPhases)) {
      merged[phase] = (merged[phase] ?? 0) + Math.round(durationMs);
    }
    if (hasGuestReadyWait) {
      const totalWaitMs = Math.round(rawGuestReadyWaitMs);
      if (hasGuestAuth) {
        const guestAuthMs = Math.min(Math.round(rawGuestAuthMs), totalWaitMs);
        merged.guestAuth = guestAuthMs;
        merged.guestReadyTail = Math.max(0, totalWaitMs - guestAuthMs);
      } else {
        merged.guestReadyTail = totalWaitMs;
      }
    } else if (hasGuestAuth) {
      merged.guestAuth = Math.round(rawGuestAuthMs);
    }
    return merged;
  }

  function emit(
    outcome: 'ready' | 'failed',
    failedPhase?: string,
    failure?: unknown,
  ) {
    if (emitted) return;
    emitted = true;
    const elapsedMs = Math.round(Math.max(0, performance.now() - startedAt));
    const finalPhases = buildPhases();
    const payload: DEntryStartupTimingReport = hasAccountMetrics
      ? {
          operation,
          outcome,
          elapsedMs,
          phases: finalPhases,
          phasesSumMs: Object.values(finalPhases).reduce(
            (sum, duration) => sum + duration,
            0,
          ),
          ...(poolHit !== undefined && { poolHit }),
          checkCount,
          checkDurationsMs: [...checkDurationsMs],
          attestCount,
          attestDurationsMs: [...attestDurationsMs],
          stageFileCount,
          acquireCount,
          ...(artifactDetails.length > 0 && {
            workDiskAndArtifactDetails: [...artifactDetails],
          }),
          failedPhase,
        }
      : {
          operation,
          outcome,
          elapsedMs,
          phases: finalPhases,
          failedPhase,
        };
    try {
      console.info(
        '[d-entry-startup-timing]',
        payload.workDiskAndArtifactDetails
          ? {
              ...payload,
              workDiskAndArtifactDetails: JSON.stringify(
                payload.workDiskAndArtifactDetails,
              ),
            }
          : payload,
      );
    } catch {
      // Telemetry cannot prevent cleanup or grant readiness.
    }
    if (onReport) {
      try {
        const code =
          failure instanceof Error &&
          'code' in failure &&
          typeof failure.code === 'string'
            ? failure.code
            : undefined;
        onReport(code ? { ...payload, failureCode: code } : payload);
      } catch {
        // Telemetry callbacks cannot prevent cleanup or grant readiness.
      }
    }
  }

  return {
    begin(phase: string) {
      const start = performance.now();
      return () => {
        phases[phase] = Math.round(Math.max(0, performance.now() - start));
      };
    },
    addPhase(phase: string, durationMs: number) {
      addRawPhase(phase, durationMs);
    },
    observePersonVm(event: PersonVmStartupTimingEvent) {
      if (emitted) return;
      try {
        hasAccountMetrics = true;
        if (event.phase === 'acquire') {
          acquireCount += 1;
          return;
        }
        const durationMs = Number.isFinite(event.durationMs)
          ? Math.max(0, event.durationMs)
          : 0;
        switch (event.phase) {
          case 'claim':
            poolHit = event.poolHit;
            addRawPhase('claim', durationMs);
            return;
          case 'check':
            checkCount += 1;
            checkDurationsMs.push(Math.round(durationMs));
            addRawPhase('check', durationMs);
            return;
          case 'attest':
            attestCount += 1;
            attestDurationsMs.push(Math.round(durationMs));
            addRawPhase('attest', durationMs);
            return;
          case 'stage':
            stageFileCount +=
              Number.isFinite(event.fileCount) && event.fileCount > 0
                ? event.fileCount
                : 0;
            addRawPhase('stage', durationMs);
            return;
          case 'guestAuth':
            hasGuestAuth = true;
            rawGuestAuthMs += durationMs;
            return;
          case 'guestReadyWait':
            hasGuestReadyWait = true;
            rawGuestReadyWaitMs += durationMs;
            return;
          case 'workDiskAndArtifact':
            if ('artifact' in event) artifactDetails.push(event.artifact);
            addRawPhase(event.phase, durationMs);
            return;
          default:
            addRawPhase(event.phase, durationMs);
        }
      } catch {
        // Telemetry cannot disrupt cold-start execution.
      }
    },
    async run<T>(phase: string, read: () => Promise<T>): Promise<T> {
      const start = performance.now();
      try {
        const value = await read();
        phases[phase] = Math.round(Math.max(0, performance.now() - start));
        return value;
      } catch (error) {
        phases[phase] = Math.round(Math.max(0, performance.now() - start));
        emit('failed', phase, error);
        throw error;
      }
    },
    ready: () => emit('ready'),
    fail: (failedPhase?: string, error?: unknown) =>
      emit('failed', failedPhase, error),
  };
}
