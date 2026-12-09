import { z } from 'zod';
import { createDEntryDelegationToolInput } from './d-entry-delegation-tool.ts';
import { TimestampSchema, UuidSchema } from './common.ts';
import { EmployeeAccentColorSchema } from './employee-colors.ts';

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

export const DEntryTaskSourceSchema = z.enum([
  'prompt',
  'schedule',
  'goal',
  'delegation',
]);
export type DEntryTaskSource = z.infer<typeof DEntryTaskSourceSchema>;

export const DEntryDelegationOriginSchema = z.strictObject({
  runId: UuidSchema,
  nativeSessionId: z.string().min(1).max(256),
  callId: z.string().min(1).max(256),
});
export const DEntryTeamReturnAuthorizationSchema = z.strictObject({
  grantEpoch: UuidSchema,
  preferenceRevision: z.number().int().nonnegative(),
});
export type DEntryTeamReturnAuthorization = z.infer<
  typeof DEntryTeamReturnAuthorizationSchema
>;
export type DEntryDelegationOrigin = z.infer<
  typeof DEntryDelegationOriginSchema
>;

const delegationReadId = UuidSchema.transform((id) => id.toLowerCase());

export const DEntryDelegationStatusRequestSchema = z.strictObject({
  accountId: delegationReadId,
  workspaceId: delegationReadId,
  id: delegationReadId,
});

export const dEntryDelegationStatusBatchLimit = 20;

export const DEntryDelegationTeamRequestSchema = z.strictObject({
  accountId: delegationReadId,
  workspaceId: delegationReadId,
  threadId: delegationReadId,
  statusIds: z
    .array(delegationReadId)
    .min(1)
    .max(dEntryDelegationStatusBatchLimit)
    .transform((ids) => [...new Set(ids)])
    .optional(),
});

const teamSession = z.strictObject({
  workspaceId: UuidSchema,
  employeeInstanceId: UuidSchema,
  threadId: UuidSchema,
  nativeSessionId: z.string().min(1),
  employeeName: z.string().min(1),
  accentColor: EmployeeAccentColorSchema.optional(),
});

export const DEntryDelegationTeamSchema = z.strictObject({
  lead: teamSession,
  leadRunning: z.boolean(),
  tasks: z.array(
    teamSession.extend({
      id: UuidSchema,
      state: DEntryTaskQueueStateSchema,
      description: z.string().max(1000),
    }),
  ),
});
export type DEntryDelegationTeam = z.infer<typeof DEntryDelegationTeamSchema>;

export { DEntryDelegationToolName } from './d-entry-delegation-tool.ts';
export const DEntryDelegationToolInputSchema =
  createDEntryDelegationToolInput(z);

export const DEntryDelegationStatusSchema = z.strictObject({
  id: UuidSchema,
  state: DEntryTaskQueueStateSchema,
  workspaceId: UuidSchema,
  employeeInstanceId: UuidSchema,
  threadId: UuidSchema,
  result: z.string().max(2048).optional(),
});
export type DEntryDelegationStatus = z.infer<
  typeof DEntryDelegationStatusSchema
>;

export const DEntryDelegationStatusesSchema = z.strictObject({
  statuses: z
    .array(DEntryDelegationStatusSchema)
    .max(dEntryDelegationStatusBatchLimit),
  retryableIds: z
    .array(UuidSchema)
    .min(1)
    .max(dEntryDelegationStatusBatchLimit)
    .optional(),
});

export const DEntryTaskQueueViewSchema = z.strictObject({
  activeLimit: DEntryTaskActiveLimitSchema,
  tasks: z.array(
    z.strictObject({
      id: UuidSchema,
      workspaceId: UuidSchema,
      employeeInstanceId: UuidSchema,
      threadId: UuidSchema,
      source: DEntryTaskSourceSchema.exclude(['goal']),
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
