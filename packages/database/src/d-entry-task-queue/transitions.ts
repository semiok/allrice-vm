import type { DEntryTaskQueueState } from '@allrice/contracts';

export const active = [
  'reserved',
  'dispatching',
  'running',
  'recovering',
  'uncertain',
] as const;
export type Active = (typeof active)[number];

export type QueueTransition = Readonly<{
  from: readonly DEntryTaskQueueState[];
  to: DEntryTaskQueueState;
}>;

const armed = ['dispatching', 'running', 'recovering', 'uncertain'] as const;
const delegationAcceptance = [
  'uncertain',
  'dispatching',
  'recovering',
] as const;
const unsent = ['reserved', 'dispatching', 'recovering', 'uncertain'] as const;

/** An empty source set denotes insertion. The table describes state edges.
 * Source-specific evidence, locking and CAS predicates live with the writer. */
export const queueTransitions = {
  enqueue: { from: [], to: 'queued' },
  reserve: { from: ['queued'], to: 'reserved' },
  // The same-generation claim can change before an attempt is armed.
  refreshReservation: { from: ['reserved'], to: 'reserved' },
  // Quota shrink and an exact predecessor fence both release unarmed work.
  releaseReservation: { from: ['reserved'], to: 'queued' },
  retireReplacedVm: { from: ['queued', 'reserved'], to: 'failed' },
  cancel: { from: ['queued'], to: 'cancelled' },
  edit: { from: ['queued'], to: 'queued' },
  steerCommit: { from: ['queued'], to: 'succeeded' },
  skipUncertain: { from: ['uncertain'], to: 'failed' },
  adoptPredecessor: { from: armed, to: 'recovering' },
  // Same-generation join or positive no-intake evidence.
  reconcile: { from: armed, to: 'recovering' },
  dispatch: { from: ['reserved'], to: 'dispatching' },
  resume: { from: ['recovering'], to: 'dispatching' },
  resumeDelegation: { from: ['recovering', 'uncertain'], to: 'dispatching' },
  accept: { from: ['dispatching', 'recovering', 'uncertain'], to: 'running' },
  acceptDelegation: { from: delegationAcceptance, to: 'running' },
  observeDelegation: { from: delegationAcceptance, to: 'uncertain' },
  uncertain: { from: ['dispatching', 'recovering'], to: 'uncertain' },
  retryUnsent: { from: unsent, to: 'queued' },
  failUnsent: { from: unsent, to: 'failed' },
  succeeded: { from: armed, to: 'succeeded' },
  failed: { from: armed, to: 'failed' },
  cancelled: { from: armed, to: 'cancelled' },
  // DSH already adopted the scheduled inbox message. No second dispatch.
  adoptSchedule: { from: [], to: 'running' },
  reserveGoal: { from: [], to: 'dispatching' },
  firstGoalRound: { from: ['dispatching'], to: 'running' },
  fenceGoal: {
    from: ['dispatching', 'running', 'recovering'],
    to: 'uncertain',
  },
  deferGoalSettlement: { from: armed, to: 'uncertain' },
  completeGoal: { from: armed, to: 'succeeded' },
  failGoal: { from: armed, to: 'failed' },
} as const satisfies Record<string, QueueTransition>;
