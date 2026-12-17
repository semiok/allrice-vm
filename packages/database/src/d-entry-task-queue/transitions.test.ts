import { DEntryTaskQueueStateSchema } from '@allrice/contracts';
import { expect, it } from 'vitest';
import { queueTransitions } from './transitions.ts';

it('declares insertions and transitions across all nine durable states', () => {
  const edges = Object.fromEntries(
    Object.entries(queueTransitions).map(([operation, { from, to }]) => [
      operation,
      [from.join(' '), to],
    ]),
  );
  expect(edges).toEqual({
    enqueue: ['', 'queued'],
    reserve: ['queued', 'reserved'],
    refreshReservation: ['reserved', 'reserved'],
    releaseReservation: ['reserved', 'queued'],
    retireReplacedVm: ['queued reserved', 'failed'],
    cancel: ['queued', 'cancelled'],
    edit: ['queued', 'queued'],
    steerCommit: ['queued', 'succeeded'],
    skipUncertain: ['uncertain', 'failed'],
    adoptPredecessor: [
      'dispatching running recovering uncertain',
      'recovering',
    ],
    reconcile: ['dispatching running recovering uncertain', 'recovering'],
    dispatch: ['reserved', 'dispatching'],
    resume: ['recovering', 'dispatching'],
    resumeDelegation: ['recovering uncertain', 'dispatching'],
    accept: ['dispatching recovering uncertain', 'running'],
    acceptDelegation: ['uncertain dispatching recovering', 'running'],
    observeDelegation: ['uncertain dispatching recovering', 'uncertain'],
    uncertain: ['dispatching recovering', 'uncertain'],
    retryUnsent: ['reserved dispatching recovering uncertain', 'queued'],
    failUnsent: ['reserved dispatching recovering uncertain', 'failed'],
    succeeded: ['dispatching running recovering uncertain', 'succeeded'],
    failed: ['dispatching running recovering uncertain', 'failed'],
    cancelled: ['dispatching running recovering uncertain', 'cancelled'],
    adoptSchedule: ['', 'running'],
    reserveGoal: ['', 'dispatching'],
    firstGoalRound: ['dispatching', 'running'],
    fenceGoal: ['dispatching running recovering', 'uncertain'],
    deferGoalSettlement: [
      'dispatching running recovering uncertain',
      'uncertain',
    ],
    completeGoal: ['dispatching running recovering uncertain', 'succeeded'],
    failGoal: ['dispatching running recovering uncertain', 'failed'],
  });
  expect(new Set(Object.values(queueTransitions).map(({ to }) => to))).toEqual(
    new Set(DEntryTaskQueueStateSchema.options),
  );
});
