import { z } from 'zod';
import { TimestampSchema, UuidSchema } from './common.ts';

export const DEntryTaskActiveLimitSchema = z
  .number()
  .int()
  .min(1)
  .max(2_147_483_647);
export const D_ENTRY_DEFAULT_ACTIVE_TASK_LIMIT = 4;

export const DEntryTaskQueueCursorSchema = z
  .string()
  .regex(/^[1-9]\d{0,18}$/)
  .refine((value) => value.length < 19 || value <= '9223372036854775807');

export const DEntryTaskQueueStateSchema = z.enum([
  'queued',
  'reserved',
  'dispatching',
  'running',
  'recovering',
  'uncertain',
  'succeeded',
  'failed',
  'cancelled',
]);
export type DEntryTaskQueueState = z.infer<typeof DEntryTaskQueueStateSchema>;

export const DEntryTaskSourceSchema = z.enum(['prompt', 'schedule', 'goal']);
export type DEntryTaskSource = z.infer<typeof DEntryTaskSourceSchema>;

export const D_ENTRY_GOAL_MAX_ROUNDS = 16;

export const DEntryGoalRefSchema = z.strictObject({
  goalId: z.string().min(1).max(256),
  revision: z.int().positive(),
});
export const DEntryGoalMessageSchema = DEntryGoalRefSchema.extend({
  round: z.int().min(1).max(D_ENTRY_GOAL_MAX_ROUNDS),
  messageId: z.string().min(1).max(256),
  cursor: z.int().nonnegative(),
});
export type DEntryGoalMessage = z.infer<typeof DEntryGoalMessageSchema>;

export const DEntryGoalRunSourceSchema = z.strictObject({
  kind: z.literal('goal'),
  activationId: UuidSchema,
  generation: UuidSchema,
  attemptId: UuidSchema,
  loginSessionId: UuidSchema,
  message: DEntryGoalMessageSchema,
});
export type DEntryGoalRunSource = z.infer<typeof DEntryGoalRunSourceSchema>;
export const DEntryTaskQueueViewSchema = z.strictObject({
  activeLimit: DEntryTaskActiveLimitSchema,
  tasks: z.array(
    z.strictObject({
      id: UuidSchema,
      workspaceId: UuidSchema,
      employeeInstanceId: UuidSchema,
      threadId: UuidSchema,
      source: DEntryTaskSourceSchema,
      state: DEntryTaskQueueStateSchema,
      enqueuedAt: TimestampSchema,
    }),
  ),
  nextCursor: DEntryTaskQueueCursorSchema.nullable(),
});
export type DEntryTaskQueueView = z.infer<typeof DEntryTaskQueueViewSchema>;

export const DEntryTaskCancellationSchema = z.strictObject({
  outcome: z.enum(['cancelled', 'already_started']),
});

export const DEntryTaskEnqueueSchema = z.strictObject({
  requestId: z.string().min(1).max(256),
  input: z.record(z.string(), z.json()),
});
export type DEntryTaskEnqueue = z.infer<typeof DEntryTaskEnqueueSchema>;
