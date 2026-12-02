import { z } from 'zod';

export const D_ENTRY_GOAL_MAX_ROUNDS = 16;
const nativeId = z.string().min(1).max(256);
const cursor = z.int().nonnegative();
const round = z.int().min(1).max(D_ENTRY_GOAL_MAX_ROUNDS);

export const DEntryGoalScopeSchema = z.strictObject({
  host: z.strictObject({
    personId: z.uuid(),
    organizationId: z.uuid(),
    vmId: z.uuid(),
    instanceId: z.uuid(),
    leaseEpoch: z.int().nonnegative(),
    generation: z.uuid(),
  }),
  nativeSessionId: nativeId,
  employeeInstanceId: z.uuid(),
  loginSessionId: z.uuid(),
  executionId: z.uuid(),
  attemptId: z.uuid(),
});

export const DEntryGoalMutationSchema = z.discriminatedUnion('operation', [
  z.strictObject({
    operation: z.literal('create'),
    objective: z.string().trim().min(1),
    maxGoalRounds: round.optional(),
  }),
  z.strictObject({
    operation: z.literal('resume'),
    goalId: nativeId,
    revision: z.int().positive(),
  }),
]);

const goalRef = z.strictObject({
  goalId: nativeId,
  revision: z.int().positive(),
});
export const DEntryGoalMutationReceiptSchema = goalRef.extend({
  scope: DEntryGoalScopeSchema,
  operation: z.enum(['create', 'resume']),
  maxRounds: round,
  nextRound: round,
  receiptId: nativeId,
  mutationCursor: cursor,
});

export const DEntryGoalRoundReceiptSchema = goalRef.extend({
  scope: DEntryGoalScopeSchema,
  round,
  receiptId: nativeId,
  messageId: nativeId,
  cursor,
  nativeTurn: z.int().positive(),
  nativeTurnStartSequence: cursor,
  runId: z.uuid(),
});

export const DEntryGoalModelReceiptSchema = DEntryGoalRoundReceiptSchema.extend(
  {
    nativeAttemptId: nativeId,
    nativeAttemptCursor: cursor,
    nativeInstanceId: nativeId,
  },
);

export const DEntryGoalCloseReceiptSchema = z.strictObject({
  scope: DEntryGoalScopeSchema,
  mutation: DEntryGoalMutationReceiptSchema.nullable(),
  acceptance: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('none') }),
    z.strictObject({
      kind: z.literal('accepted'),
      receipts: z
        .array(DEntryGoalRoundReceiptSchema)
        .min(1)
        .max(D_ENTRY_GOAL_MAX_ROUNDS),
    }),
  ]),
  join: z.strictObject({ receiptId: nativeId, joined: z.literal(true) }),
  completion: goalRef.extend({ nativeTurn: z.int().positive() }).optional(),
});

export type DEntryGoalScope = z.infer<typeof DEntryGoalScopeSchema>;
export type DEntryGoalMutation = z.infer<typeof DEntryGoalMutationSchema>;
export type DEntryGoalMutationReceipt = z.infer<
  typeof DEntryGoalMutationReceiptSchema
>;
export type DEntryGoalRoundReceipt = z.infer<
  typeof DEntryGoalRoundReceiptSchema
>;
export type DEntryGoalModelReceipt = z.infer<
  typeof DEntryGoalModelReceiptSchema
>;
export type DEntryGoalCloseReceipt = z.infer<
  typeof DEntryGoalCloseReceiptSchema
>;
