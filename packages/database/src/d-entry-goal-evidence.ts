import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  DEntryGoalCloseReceiptSchema,
  DEntryGoalModelReceiptSchema,
  DEntryGoalMutationSchema,
  DEntryGoalMutationReceiptSchema,
  DEntryGoalRoundReceiptSchema,
  DEntryGoalScopeSchema,
  D_ENTRY_GOAL_MAX_ROUNDS,
  UuidSchema,
  sameDEntryAccountHost,
  type DEntryGoalCloseReceipt,
  type DEntryGoalModelReceipt,
  type DEntryGoalMutation,
  type DEntryGoalMutationReceipt,
  type DEntryGoalRoundReceipt,
  type DEntryGoalScope,
} from '@allrice/contracts';
import { z } from 'zod';

const modelAttempt = DEntryGoalModelReceiptSchema.pick({
  round: true,
  nativeAttemptId: true,
  nativeAttemptCursor: true,
  nativeInstanceId: true,
});

export const goalPauseIntent = z.strictObject({
  scope: DEntryGoalScopeSchema,
  expected: z.strictObject({
    id: z.string().min(1).max(256),
    revision: z.int().positive(),
  }),
  line: z.string().min(1).optional(),
});
export type DEntryGoalPauseIntent = Readonly<z.infer<typeof goalPauseIntent>>;

export const goalEvidence = z.strictObject({
  request: DEntryGoalMutationSchema,
  mutation: DEntryGoalMutationReceiptSchema.nullable(),
  rounds: z.array(DEntryGoalRoundReceiptSchema).max(D_ENTRY_GOAL_MAX_ROUNDS),
  modelAttempts: z.array(modelAttempt),
  close: DEntryGoalCloseReceiptSchema.nullable(),
  pause: goalPauseIntent.nullable().default(null),
});
export type GoalEvidence = z.infer<typeof goalEvidence>;

export const goalRetirement = z.strictObject({
  generation: UuidSchema,
  vmId: UuidSchema,
  instanceId: UuidSchema,
  leaseEpoch: z.number().int().positive(),
  receiptId: z.string().min(1).max(256),
  kind: z.enum(['job-joined', 'vm-stopped']).optional(),
  jobId: z.string().min(1).max(256).nullable().optional(),
});

export function newGoalEvidence(mutation: DEntryGoalMutation): GoalEvidence {
  return {
    request: mutation,
    mutation: null,
    rounds: [],
    modelAttempts: [],
    close: null,
    pause: null,
  };
}

export function sameGoalScope(
  actual: DEntryGoalScope,
  expected: DEntryGoalScope,
) {
  return (
    sameDEntryAccountHost(actual.host, expected.host) &&
    actual.executionId === expected.executionId &&
    actual.attemptId === expected.attemptId &&
    actual.loginSessionId === expected.loginSessionId &&
    actual.nativeSessionId === expected.nativeSessionId &&
    actual.employeeInstanceId === expected.employeeInstanceId
  );
}

/** All model attempts of one adopted native Goal round share this Run ID. */
export function dEntryGoalRunId(
  scope: DEntryGoalScope,
  round: Pick<DEntryGoalRoundReceipt, 'goalId' | 'revision' | 'round'>,
) {
  const bytes = createHash('sha256')
    .update(
      JSON.stringify([
        'd-entry-goal',
        scope.executionId,
        scope.nativeSessionId,
        round.goalId,
        round.revision,
        round.round,
      ]),
    )
    .digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

export function matchesGoalMutation(
  scope: DEntryGoalScope,
  request: GoalEvidence['request'],
  mutation: DEntryGoalMutationReceipt,
) {
  if (
    !sameGoalScope(scope, mutation.scope) ||
    request.operation !== mutation.operation ||
    mutation.nextRound > mutation.maxRounds
  )
    return false;
  if (request.operation === 'create') {
    return (
      mutation.revision === 1 &&
      mutation.nextRound === 1 &&
      (request.maxGoalRounds === undefined ||
        mutation.maxRounds === request.maxGoalRounds)
    );
  }
  return (
    mutation.goalId === request.goalId &&
    mutation.revision === request.revision + 1
  );
}

export function appendsGoalRound(
  mutation: DEntryGoalMutationReceipt,
  rounds: readonly DEntryGoalRoundReceipt[],
  receipt: DEntryGoalRoundReceipt,
) {
  const previous = rounds.at(-1);
  return (
    sameGoalScope(mutation.scope, receipt.scope) &&
    receipt.goalId === mutation.goalId &&
    receipt.revision === mutation.revision &&
    receipt.round === (previous ? previous.round + 1 : mutation.nextRound) &&
    receipt.round <= mutation.maxRounds &&
    receipt.nativeTurn > (previous?.nativeTurn ?? 0) &&
    receipt.nativeTurnStartSequence >
      (previous?.cursor ?? mutation.mutationCursor) &&
    receipt.cursor > receipt.nativeTurnStartSequence &&
    receipt.runId === dEntryGoalRunId(receipt.scope, receipt) &&
    !rounds.some(
      (round) =>
        round.messageId === receipt.messageId ||
        round.receiptId === receipt.receiptId,
    )
  );
}

export function splitGoalAttempt(receipt: DEntryGoalModelReceipt) {
  const { nativeInstanceId, nativeAttemptId, nativeAttemptCursor, ...round } =
    receipt;
  return {
    round,
    attempt: {
      nativeInstanceId,
      nativeAttemptId,
      nativeAttemptCursor,
      round: round.round,
    },
  };
}

export function dEntryGoalRoundFromModelReceipt(
  receipt: DEntryGoalModelReceipt,
): DEntryGoalRoundReceipt {
  return splitGoalAttempt(receipt).round;
}

/** A close may supply durable inputs that raced with the admission fence.
 * Every receipt already recorded by the live writer must be an identical prefix. */
export function closedGoalEvidence(
  scope: DEntryGoalScope,
  evidence: GoalEvidence,
  proof: DEntryGoalCloseReceipt,
): GoalEvidence | null {
  const { mutation, acceptance, completion } = proof;
  if (
    !sameGoalScope(scope, proof.scope) ||
    (evidence.close && !isDeepStrictEqual(evidence.close, proof)) ||
    (evidence.mutation && !isDeepStrictEqual(evidence.mutation, mutation)) ||
    (mutation && !matchesGoalMutation(scope, evidence.request, mutation))
  )
    return null;
  const receipts = acceptance.kind === 'accepted' ? acceptance.receipts : [];
  if (receipts.length < evidence.rounds.length) return null;
  if (
    completion &&
    (!mutation ||
      completion.goalId !== mutation.goalId ||
      completion.revision !== mutation.revision + 1 ||
      completion.nativeTurn !== receipts.at(-1)?.nativeTurn)
  )
    return null;
  const rounds: DEntryGoalRoundReceipt[] = [];
  for (const receipt of receipts) {
    const prior = evidence.rounds[rounds.length];
    if (
      !mutation ||
      (prior && !isDeepStrictEqual(prior, receipt)) ||
      !appendsGoalRound(mutation, rounds, receipt)
    )
      return null;
    rounds.push(receipt);
  }
  return { ...evidence, mutation, rounds, close: proof };
}
