import { isNativeScheduleChangeNotice } from './native-inbox-facts.mjs';
import { createLinkedAbortSignal } from '@allrice/person-vm';
import type { JobListFrame } from '@deepseek-ai/dsh-api-job-controller/types';
import type { GoalView } from '@deepseek-ai/dsh-goal/types';
import type {
  SessionProjectionsValue,
  SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/types';

type SessionId = SessionSummary['sessionId'];
export type NativeWork = 'turn' | 'subagent' | 'job' | 'goal' | 'schedule';

export type NativeProfileActivity = Readonly<{
  work: ReadonlySet<NativeWork>;
  complete: boolean;
}>;

type NativeActivityReads = {
  holdsTerminal?(sessions?: ReadonlySet<SessionId>): boolean;
  reconcileTerminals?(
    signal: AbortSignal,
    sessions?: ReadonlySet<SessionId>,
  ): Promise<void>;
  sessions(signal: AbortSignal): Promise<readonly SessionSummary[]>;
  jobs(id: SessionId | undefined, signal: AbortSignal): Promise<JobListFrame>;
  projections(
    id: SessionId,
    signal: AbortSignal,
  ): Promise<SessionProjectionsValue>;
  goal(id: SessionId, signal: AbortSignal): Promise<GoalView | undefined>;
};

/** Missing or cyclic native ancestry leaves the scope unconfirmed. A fork
 * with its own ordinary root is independent of its historical parent. */
function nativeTaskSessions(
  sessions: readonly SessionSummary[],
  root: SessionId,
) {
  const children = new Map<SessionId, SessionSummary[]>();
  const branches: { session: SessionSummary; root: SessionId }[] = [];
  const ids = new Set<SessionId>();
  for (const session of sessions) {
    if (ids.has(session.sessionId)) return null;
    ids.add(session.sessionId);
    if (session.origin !== 'subagent') {
      branches.push({ session, root: session.sessionId });
      continue;
    }
    if (!session.parentSessionId) return null;
    const siblings = children.get(session.parentSessionId) ?? [];
    siblings.push(session);
    children.set(session.parentSessionId, siblings);
  }
  if (!branches.some((branch) => branch.root === root)) return null;
  for (const branch of branches) {
    for (const child of children.get(branch.session.sessionId) ?? [])
      branches.push({ session: child, root: branch.root });
  }
  if (branches.length !== sessions.length) return null;
  return branches
    .filter((branch) => branch.root === root)
    .map(({ session }) => session);
}

function pendingWork(inbox: unknown): NativeWork | undefined {
  if (!inbox || typeof inbox !== 'object' || Array.isArray(inbox))
    throw new TypeError('Invalid native inbox');
  for (const target of ['next-turn', 'next-step'] as const) {
    const messages = (inbox as Record<string, unknown>)[target];
    if (!Array.isArray(messages)) throw new TypeError('Invalid native inbox');
    for (const item of messages) {
      if (
        !item ||
        typeof item !== 'object' ||
        item.role !== 'user' ||
        typeof item.id !== 'string'
      )
        throw new TypeError('Invalid native inbox message');
      if (isNativeScheduleChangeNotice(item)) continue;
      const source = item.source;
      if (source && typeof source === 'object' && !Array.isArray(source)) {
        if (source.kind === 'schedule') return 'schedule';
        if (source.kind === 'goal') return 'goal';
      }
      return 'turn';
    }
  }
}

/** Positive observations on the existing Host-wide control stream. */
export function isNativeActivityProjection(key: string, value: unknown) {
  if (key === 'turnOutline' || key === 'subagentTiming') return true;
  if (key !== 'inbox') return false;
  try {
    return pendingWork(value) !== undefined;
  } catch {
    // Invalid activity evidence also interrupts the sampling window.
    return true;
  }
}

/** Sample current work without resuming Sessions or draining an Agent. */
export async function readNativeProfileActivity(
  read: NativeActivityReads,
  signal: AbortSignal,
  root?: SessionId,
  purpose?: 'task-settlement',
): Promise<NativeProfileActivity> {
  signal.throwIfAborted();
  const scoped = root
    ? nativeTaskSessions(await read.sessions(signal), root)
    : undefined;
  if (scoped === null) return { work: new Set(), complete: false };
  const terminalScope =
    scoped && new Set(scoped.map(({ sessionId }) => sessionId));
  // Page principals own interactive PTYs independently of native task Jobs.
  // They are physical stop/recovery guards even after a model turn ends.
  const checkPageTerminals = !root || purpose !== 'task-settlement';
  if (checkPageTerminals && read.holdsTerminal?.(terminalScope)) {
    await read.reconcileTerminals?.(signal, terminalScope);
    if (read.holdsTerminal(terminalScope))
      return { work: new Set(['job']), complete: false };
  }
  const sessions = scoped ?? (await read.sessions(signal));
  signal.throwIfAborted();
  const work = new Set<NativeWork>();
  for (const session of sessions) {
    if (session.running)
      work.add(session.origin === 'subagent' ? 'subagent' : 'turn');
  }
  if (work.size) return { work, complete: false };
  function hasActiveJob({ jobs }: JobListFrame) {
    return jobs.some(
      ({ status }) => status === 'running' || status === 'stopping',
    );
  }

  // Account-wide quiet includes Jobs without a Session, even when the
  // account has other Sessions. A root-scoped sample excludes that bucket.
  let complete = true;
  if (!root) {
    try {
      if (hasActiveJob(await read.jobs(undefined, signal)))
        return { work: new Set(['job']), complete: false };
    } catch {
      signal.throwIfAborted();
      complete = false;
    }
  }
  // Prefer loaded Agents, while still checking older Sessions for owned Jobs
  // within the existing deadline. The first positive fact settles the state.
  const ordered = [
    ...sessions.filter(({ agentAvailable }) => agentAvailable),
    ...sessions.filter(({ agentAvailable }) => !agentAvailable),
  ];
  // At most two Sessions (six native reads) per census. A positive fact
  // cancels and joins the whole batch before any further probes.
  for (let offset = 0; offset < ordered.length; offset += 2) {
    signal.throwIfAborted();
    const settled = new AbortController();
    using link = createLinkedAbortSignal([signal, settled.signal]);
    const current = link.signal;
    function found(kind: NativeWork | undefined) {
      if (!kind) return;
      work.add(kind);
      settled.abort();
    }
    const reads = await Promise.allSettled(
      ordered.slice(offset, offset + 2).flatMap((session) => [
        read.jobs(session.sessionId, current).then((frame) => {
          if (hasActiveJob(frame)) found('job');
        }),
        read.projections(session.sessionId, current).then((view) => {
          if (view?.kind !== 'sequenced')
            throw new TypeError('Native projections unavailable');
          found(pendingWork(view.values.inbox));
          if (view.values.subagentTiming?.active) found('subagent');
        }),
        session.agentAvailable
          ? read.goal(session.sessionId, current).then((goal) => {
              if (goal?.phase === 'active' && goal.activation === 'armed')
                found('goal');
            })
          : undefined,
      ]),
    );
    signal.throwIfAborted();
    if (work.size) return { work, complete: false };
    if (reads.some(({ status }) => status === 'rejected')) complete = false;
  }
  if (complete) {
    // A Session can attach, disappear or start while the per-session queries
    // run. Bound the observation to unchanged public roster facts.
    const roster = await read.sessions(signal);
    const current = root ? nativeTaskSessions(roster, root) : roster;
    signal.throwIfAborted();
    if (!current) return { work, complete: false };
    const previous = new Map(
      sessions.map((session) => [session.sessionId, session]),
    );
    for (const session of current) {
      if (session.running)
        work.add(session.origin === 'subagent' ? 'subagent' : 'turn');
      const before = previous.get(session.sessionId);
      if (
        !before ||
        before.agentAvailable !== session.agentAvailable ||
        before.updatedAt !== session.updatedAt
      )
        complete = false;
      previous.delete(session.sessionId);
    }
    complete = complete && previous.size === 0 && work.size === 0;
  }
  if (checkPageTerminals && read.holdsTerminal?.(terminalScope))
    work.add('job');
  return { work, complete: complete && work.size === 0 };
}
