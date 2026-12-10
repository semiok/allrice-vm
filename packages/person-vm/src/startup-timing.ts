import { AsyncLocalStorage } from 'node:async_hooks';

/** Structured cold-start telemetry events without identity, keys, paths, or payloads. */
export type PersonVmStartupTimingEvent =
  | Readonly<{ phase: 'claim'; durationMs: number; poolHit: boolean }>
  | Readonly<{ phase: 'bind'; durationMs: number }>
  | Readonly<{ phase: 'diskCreate'; durationMs: number }>
  | Readonly<{ phase: 'diskReconcile'; durationMs: number }>
  | Readonly<{ phase: 'leaseWait'; durationMs: number }>
  | Readonly<{ phase: 'attach'; durationMs: number }>
  | Readonly<{ phase: 'egressAndWeb'; durationMs: number }>
  | Readonly<{ phase: 'workDiskAndArtifact'; durationMs: number }>
  | Readonly<{ phase: 'cacheVerify'; durationMs: number }>
  | Readonly<{ phase: 'cacheSeed'; durationMs: number }>
  | Readonly<{ phase: 'msbCreate'; durationMs: number }>
  | Readonly<{ phase: 'msbStart'; durationMs: number }>
  | Readonly<{ phase: 'postCreateVerify'; durationMs: number }>
  | Readonly<{ phase: 'bootstrap'; durationMs: number }>
  | Readonly<{ phase: 'stageA'; durationMs: number }>
  | Readonly<{ phase: 'startPing'; durationMs: number }>
  | Readonly<{ phase: 'check'; durationMs: number }>
  | Readonly<{
      phase: 'attest';
      durationMs: number;
      stage: 'before-layout' | 'host-start';
    }>
  | Readonly<{ phase: 'stage'; durationMs: number; fileCount: number }>
  | Readonly<{ phase: 'launchPrep'; durationMs: number }>
  | Readonly<{ phase: 'dispatch'; durationMs: number }>
  | Readonly<{ phase: 'guestAuth'; durationMs: number }>
  | Readonly<{ phase: 'guestReadyWait'; durationMs: number }>
  | Readonly<{ phase: 'acquire' }>;

export type PersonVmStartupTimingPhase = PersonVmStartupTimingEvent['phase'];

export type PersonVmStartupTimingObserver = (
  event: PersonVmStartupTimingEvent,
) => void;

/** Disjoint wall-clock phases emitted during physical VM create/start and post-start.
 * Excludes 'guestAuth' (concurrent inside 'guestReadyWait') and 'acquire' (counter). */
export const PERSON_VM_DISJOINT_START_PHASES: readonly PersonVmStartupTimingPhase[] =
  Object.freeze([
    'claim',
    'bind',
    'diskCreate',
    'diskReconcile',
    'leaseWait',
    'attach',
    'egressAndWeb',
    'workDiskAndArtifact',
    'cacheVerify',
    'cacheSeed',
    'msbCreate',
    'msbStart',
    'postCreateVerify',
    'bootstrap',
    'stageA',
    'startPing',
    'check',
    'attest',
    'launchPrep',
    'stage',
    'dispatch',
    'guestReadyWait',
  ]);

type TimingFrame = {
  observer?: PersonVmStartupTimingObserver;
  parent?: TimingFrame;
  totals: Map<PersonVmStartupTimingPhase, number>;
  closed: boolean;
};

const activeTimingFrame = new AsyncLocalStorage<TimingFrame>();
const wrappedFunctions = new WeakSet<object>();

/** Create a closable ALS scope in its own minimal closure so long-lived async
 * resources cannot retain caller closures (timing, RequestContext, etc.) or
 * emit late events after startup settles. */
export function createPersonVmStartupTimingScope(
  observer: PersonVmStartupTimingObserver,
): Readonly<{
  run<T>(work: () => T): T;
  close(): void;
}> {
  let current: PersonVmStartupTimingObserver | undefined = observer;
  let closed = false;
  const frames: TimingFrame[] = [];
  const wrapped: PersonVmStartupTimingObserver = (event) => {
    current?.(event);
  };
  return {
    run(work) {
      if (closed) return work();
      const parent = activeTimingFrame.getStore();
      const frame: TimingFrame = {
        observer: wrapped,
        parent: parent?.closed ? undefined : parent,
        totals: new Map(),
        closed: false,
      };
      frames.push(frame);
      return activeTimingFrame.run(frame, work);
    },
    close() {
      closed = true;
      current = undefined;
      for (const frame of frames.splice(0)) {
        frame.closed = true;
        frame.observer = undefined;
        frame.parent = undefined;
        frame.totals.clear();
      }
    },
  };
}

export function markPersonVmStartupTimingWrapped<T extends object>(fn: T): T {
  wrappedFunctions.add(fn);
  return fn;
}

export function isPersonVmStartupTimingWrapped(fn: unknown): boolean {
  return (
    (typeof fn === 'function' || (typeof fn === 'object' && fn !== null)) &&
    wrappedFunctions.has(fn)
  );
}

export function hasActivePersonVmStartupTiming(
  explicit?: PersonVmStartupTimingObserver,
): boolean {
  const current = activeTimingFrame.getStore();
  if (current?.closed) return false;
  if (explicit) return true;
  for (let frame = current; frame; frame = frame.parent) {
    if (frame.closed) return false;
    if (frame.observer) return true;
  }
  return false;
}

/** Synchronously sum recorded durations for the given phases in the active frame. */
export function readActivePersonVmStartupTimingTotal(
  phases: readonly PersonVmStartupTimingPhase[],
): number {
  const frame = activeTimingFrame.getStore();
  if (!frame || frame.closed) return 0;
  let total = 0;
  for (const phase of phases) {
    total += frame.totals.get(phase) ?? 0;
  }
  return total;
}

/** Scope a cold-start timing observer to the current async execution tree.
 * Isolates concurrent account starts and never throws from observer failures. */
export function withPersonVmStartupTiming<T>(
  observer: PersonVmStartupTimingObserver | undefined,
  work: () => T,
): T {
  if (!observer) return work();
  const parent = activeTimingFrame.getStore();
  return activeTimingFrame.run(
    {
      observer,
      parent: parent?.closed ? undefined : parent,
      totals: new Map(),
      closed: false,
    },
    work,
  );
}

/** Detach background loops (such as long-lived supervisors) from startup timing. */
export function withoutPersonVmStartupTiming<T>(work: () => T): T {
  return activeTimingFrame.exit(work);
}

/** Emit a startup timing event to any explicit and ambient observers (deduped).
 * Observer exceptions are swallowed so telemetry never affects control flow. */
export function emitPersonVmStartupTiming(
  event: PersonVmStartupTimingEvent,
  explicit?: PersonVmStartupTimingObserver,
): void {
  const current = activeTimingFrame.getStore();
  if (current?.closed) return;
  const durationMs =
    'durationMs' in event && Number.isFinite(event.durationMs)
      ? Math.max(0, event.durationMs)
      : undefined;
  let notified: Set<PersonVmStartupTimingObserver> | undefined;
  const notify = (observer: PersonVmStartupTimingObserver) => {
    if (notified?.has(observer)) return;
    notified ??= new Set();
    notified.add(observer);
    try {
      observer(event);
    } catch {
      // Telemetry callbacks must never affect cold-start execution.
    }
  };
  if (explicit) notify(explicit);
  for (let frame = current; frame; frame = frame.parent) {
    if (frame.closed) break;
    if (durationMs !== undefined) {
      frame.totals.set(
        event.phase,
        (frame.totals.get(event.phase) ?? 0) + durationMs,
      );
    }
    if (frame.observer) notify(frame.observer);
  }
}

/** Measure an async operation and emit timing even if it rejects. */
export async function measurePersonVmStartupTiming<T>(
  work: () => Promise<T>,
  buildEvent: (durationMs: number) => PersonVmStartupTimingEvent,
  explicit?: PersonVmStartupTimingObserver,
): Promise<T> {
  if (!hasActivePersonVmStartupTiming(explicit)) return work();
  const startedAt = performance.now();
  try {
    return await work();
  } finally {
    emitPersonVmStartupTiming(
      buildEvent(Math.max(0, performance.now() - startedAt)),
      explicit,
    );
  }
}

/** Measure an async operation, subtracting disjoint nested phases emitted inside it. */
export async function measurePersonVmStartupTimingExcluded<T>(
  work: () => Promise<T>,
  excludePhases: readonly PersonVmStartupTimingPhase[],
  buildEvent: (durationMs: number) => PersonVmStartupTimingEvent,
  explicit?: PersonVmStartupTimingObserver,
): Promise<T> {
  if (!hasActivePersonVmStartupTiming(explicit)) return work();
  const parent = activeTimingFrame.getStore();
  const frame: TimingFrame = {
    ...(explicit && { observer: explicit }),
    parent,
    totals: new Map(),
    closed: false,
  };
  const startedAt = performance.now();
  try {
    return await activeTimingFrame.run(frame, work);
  } finally {
    const totalMs = Math.max(0, performance.now() - startedAt);
    let excludedMs = 0;
    for (const phase of excludePhases) {
      excludedMs += frame.totals.get(phase) ?? 0;
    }
    // Sever the closed frame so any long-lived async resources spawned inside
    // work cannot retain ancestor frames/observers or emit late events.
    frame.closed = true;
    frame.observer = undefined;
    frame.parent = undefined;
    frame.totals.clear();
    emitPersonVmStartupTiming(
      buildEvent(Math.max(0, totalMs - excludedMs)),
      explicit,
    );
  }
}
