import { z, type z as Zod } from 'zod';
import {
  legacyPreferenceEvidenceSchema,
  builtInDelegationEvidenceSchema,
} from './d-entry-employee-session-wire.ts';
import {
  sameDEntryEmployeeSessionTarget,
  type DEntryEmployeeSessionBinding,
} from './d-entry-employee-session.ts';
import { createDEntryDelegationToolInput } from './d-entry-delegation-tool.ts';
import { TimestampSchema, UuidSchema } from './common.ts';
import { EmployeeAccentColorSchema } from './employee-colors.ts';
import { DeliveryFormatSchema } from './operations.ts';
import {
  ModelEffortIdSchema,
  PlatformModelRouteSchema,
} from './platform-model-api.ts';

export {
  dEntryMemberCancelRecord,
  type DEntryMemberCancelRecord,
} from './d-entry-delegation-tool.ts';

export const DEntryTaskActiveLimitSchema = z
  .number()
  .int()
  .min(1)
  .max(2_147_483_647);
export const D_ENTRY_DEFAULT_ACTIVE_TASK_LIMIT = 16;
export const dEntryTaskModelSelectionKey = 'modelDispatchSelection';
export const dEntryDraftModelKey = 'draftModelExpectation';
export const DEntryDraftModelSchema = z.strictObject({
  revision: z.int().positive(),
  provider: PlatformModelRouteSchema.shape.provider,
  model: PlatformModelRouteSchema.shape.model,
  reasoningEffort: ModelEffortIdSchema,
});
export type DEntryDraftModel = z.infer<typeof DEntryDraftModelSchema>;
export const dEntryDraftSkillsKey = 'draftSkillsExpectation';
export const DEntryDraftSkillSchema = z.strictObject({
  name: z
    .string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .max(128),
  revision: z.string().min(1).max(256),
});
export const DEntryDraftSkillsSchema = z
  .array(DEntryDraftSkillSchema)
  .nonempty()
  .max(64)
  .refine(
    (skills) => new Set(skills.map(({ name }) => name)).size === skills.length,
  );
export type DEntryDraftSkill = z.infer<typeof DEntryDraftSkillSchema>;
export const accountDraftSkillRevisionsKey = 'allriceDraftSkillRevisions';
export const accountDraftSkillRevisionPrefix = 'catalog-v1:';
export const accountDraftSkillRevisionsSchema = z.array(DEntryDraftSkillSchema);
export const DraftSkillCandidateSchema = DEntryDraftSkillSchema.extend({
  description: z.string(),
  modelInvocable: z.boolean(),
});
export type DraftSkillCandidate = z.infer<typeof DraftSkillCandidateSchema>;
export const D_ENTRY_DELEGATION_RESERVE_THRESHOLD = 13;
export const D_ENTRY_DELEGATION_ACTIVE_TASK_LIMIT = 13;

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

export const DEntryTaskTerminalOutcomeSchema =
  DEntryTaskQueueStateSchema.extract(['succeeded', 'failed', 'cancelled']);
export type DEntryTaskTerminalOutcome = z.infer<
  typeof DEntryTaskTerminalOutcomeSchema
>;

export const DEntryPromptRequestIdSchema = z.string().min(1).max(256);
export const DEntryPromptReceiptSchema = z.strictObject({
  requestId: DEntryPromptRequestIdSchema,
  state: DEntryTaskQueueStateSchema,
  nativeAccepted: z.boolean(),
  nativeNotAccepted: z.literal(true).optional(),
  purgedFailure: z.literal(true).optional(),
  canDismissUnconfirmed: z.literal(true).optional(),
  dismissedUnconfirmed: z.literal(true).optional(),
  textDigest: z.hex().length(64).optional(),
});
export type DEntryPromptReceipt = z.infer<typeof DEntryPromptReceiptSchema>;
export const DEntryFirstPromptSchema = DEntryPromptReceiptSchema.extend({
  state: DEntryTaskQueueStateSchema.exclude(['succeeded', 'cancelled']),
  text: z.string().max(256 * 1024),
});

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
// Existing records retain their original opt-in and nonnegative revision.
export const dEntryAdmittedTeamIntentKey = 'admittedTeamIntent';
export const DEntryAdmittedTeamIntentSchema = legacyPreferenceEvidenceSchema(z);
export type LegacyPreferenceEvidence = z.infer<
  typeof DEntryAdmittedTeamIntentSchema
>;
export type DEntryAdmittedTeamIntent = LegacyPreferenceEvidence;

export function readDEntryAdmittedTeamIntent(
  input: Record<string, unknown>,
  rootSessionId: string,
) {
  const raw = input[dEntryAdmittedTeamIntentKey];
  if (raw === undefined) return undefined;
  const intent = DEntryAdmittedTeamIntentSchema.parse(raw);
  if (intent.rootSessionId !== rootSessionId)
    throw Error('D_ENTRY_TEAM_INTENT_ROOT_MISMATCH');
  return intent;
}

// Written by Queue with its authenticated human admission. Neither this
// identity nor a lease epoch proves current authority on its own.
export const dEntryBuiltInDelegationKey = 'builtInDelegation';
export const BuiltInDelegationEvidenceSchema =
  builtInDelegationEvidenceSchema(z);
export type BuiltInDelegationEvidence = z.infer<
  typeof BuiltInDelegationEvidenceSchema
>;

export function readBuiltInDelegationEvidence(
  input: Record<string, unknown>,
  binding: DEntryEmployeeSessionBinding,
  task: { id: string; requestId: string; loginSessionId: string | null },
) {
  const raw = input[dEntryBuiltInDelegationKey];
  if (raw === undefined) return undefined;
  const evidence = BuiltInDelegationEvidenceSchema.parse(raw);
  if (
    input[dEntryAdmittedTeamIntentKey] !== undefined ||
    evidence.taskId !== task.id ||
    evidence.requestId !== task.requestId ||
    evidence.loginSessionId !== task.loginSessionId ||
    evidence.binding.nativeSessionId !== binding.nativeSessionId ||
    binding.parentNativeSessionId !== null ||
    !sameDEntryEmployeeSessionTarget(evidence.binding, binding) ||
    evidence.binding.preset.agentPreset !== binding.preset.agentPreset ||
    evidence.binding.preset.employeeRevision !==
      binding.preset.employeeRevision ||
    evidence.binding.preset.employeeVersionId !==
      binding.preset.employeeVersionId
  )
    throw Error('D_ENTRY_TEAM_ADMISSION_MISMATCH');
  return evidence;
}

export function teamReturnAuthorizationSchema(z: typeof Zod) {
  return z.union([
    z.strictObject({
      grantEpoch: z.uuid(),
      preferenceRevision: z.int().nonnegative(),
      kind: z.never().optional(),
    }),
    z.strictObject({
      kind: z.literal('built-in'),
      grantEpoch: z.uuid(),
      preferenceRevision: z.never().optional(),
    }),
  ]);
}
export const DEntryTeamReturnAuthorizationSchema =
  teamReturnAuthorizationSchema(z);
export type DEntryTeamReturnAuthorization = z.infer<
  typeof DEntryTeamReturnAuthorizationSchema
>;
export type DEntryDelegationOrigin = z.infer<
  typeof DEntryDelegationOriginSchema
>;

/** Native return execution uses its own occurrence and the original Team grant. */
export const DEntryTeamReturnToolAuthoritySchema = z.strictObject({
  issuer: DEntryDelegationOriginSchema,
  authorization: DEntryTeamReturnAuthorizationSchema,
  messageId: z.string().min(1).max(256),
  memberIds: z.array(UuidSchema),
});
export type DEntryTeamReturnToolAuthority = z.infer<
  typeof DEntryTeamReturnToolAuthoritySchema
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
  tokenUsage: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
});

export const DEntryDelegationTeamSchema = z.strictObject({
  lead: teamSession,
  leadRunning: z.boolean(),
  tasks: z.array(
    teamSession.extend({
      id: UuidSchema,
      state: DEntryTaskQueueStateSchema,
      description: z.string().max(1000),
      canCancel: z.literal(true).optional(),
    }),
  ),
});
export type DEntryDelegationTeam = z.infer<typeof DEntryDelegationTeamSchema>;

export { DEntryDelegationToolName } from './d-entry-delegation-tool.ts';
export const DEntryDelegationToolInputSchema =
  createDEntryDelegationToolInput(z);

/** An address for a sealed Team delivery. The address carries no file authority. */
export const DelegatedArtifactReferenceSchema = z.strictObject({
  kind: z.literal('delegated-artifact'),
  id: UuidSchema,
  fileName: z.string().min(1).max(255),
  format: DeliveryFormatSchema,
});
export type DelegatedArtifactReference = z.infer<
  typeof DelegatedArtifactReferenceSchema
>;

export function delegatedArtifactPreviewPath(
  reference: Pick<DelegatedArtifactReference, 'id' | 'format'>,
) {
  return (
    '/.allrice-delegated-artifacts/' + reference.id + '.' + reference.format
  );
}

export const DEntryDelegationStatusSchema = z.strictObject({
  id: UuidSchema,
  state: DEntryTaskQueueStateSchema,
  workspaceId: UuidSchema,
  employeeInstanceId: UuidSchema,
  threadId: UuidSchema,
  result: z.string().max(2048).optional(),
  delegatedArtifacts: z.array(DelegatedArtifactReferenceSchema).optional(),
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

export const D_ENTRY_TASK_EDIT_MAX_BYTES = 512 * 1024;
const isWellFormedUnicode = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return false;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
};

const utf8ByteLengthWithin = (value: string, maxBytes: number): boolean => {
  if (value.length > maxBytes) return false;
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > maxBytes) return false;
  }
  return true;
};

export const DEntryTaskEditTextSchema = z
  .string()
  .refine((value) => utf8ByteLengthWithin(value, D_ENTRY_TASK_EDIT_MAX_BYTES), {
    message: 'Queued text exceeds maximum allowed size',
  })
  .refine((value) => !value.includes('\u0000'), {
    message: 'Queued text must not contain NUL bytes',
  })
  .refine(isWellFormedUnicode, {
    message: 'Queued text must be valid Unicode',
  })
  .refine((value) => value.trim().length > 0, {
    message: 'Queued text must include non-whitespace content',
  });

export const DEntryTaskEditRequestSchema = z.strictObject({
  text: DEntryTaskEditTextSchema,
});
export type DEntryTaskEditRequest = z.infer<typeof DEntryTaskEditRequestSchema>;

export const DEntryTaskEditOutcomeSchema = z.enum([
  'edited',
  'already_started',
  'not_editable',
]);
export type DEntryTaskEditOutcome = z.infer<typeof DEntryTaskEditOutcomeSchema>;

export const DEntryTaskEditSchema = z.strictObject({
  outcome: DEntryTaskEditOutcomeSchema,
});

export const DEntryTaskSteerRequestSchema = z.strictObject({
  accountId: UuidSchema,
  taskId: UuidSchema,
  threadId: UuidSchema,
});
export type DEntryTaskSteerRequest = z.infer<
  typeof DEntryTaskSteerRequestSchema
>;

export const DEntryTaskSteerOutcomeSchema = z.enum([
  'steered',
  'already_started',
  'steer_unavailable',
  'attachment_invalid',
]);
export type DEntryTaskSteerOutcome = z.infer<
  typeof DEntryTaskSteerOutcomeSchema
>;

export const DEntryTaskSteerSchema = z.strictObject({
  outcome: DEntryTaskSteerOutcomeSchema,
});
export type DEntryTaskSteer = z.infer<typeof DEntryTaskSteerSchema>;

export const DEntryTaskQueueAttachmentSummarySchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('image'),
      name: z.string().min(1).max(255).optional(),
    }),
    z.strictObject({
      kind: z.literal('file'),
      name: z.string().min(1).max(255).optional(),
      bytes: z.number().int().nonnegative().optional(),
    }),
  ],
);
export type DEntryTaskQueueAttachmentSummary = z.infer<
  typeof DEntryTaskQueueAttachmentSummarySchema
>;

export const DEntryTaskQueueViewSchema = z.strictObject({
  activeLimit: DEntryTaskActiveLimitSchema,
  continuationIdle: z.boolean().optional(),
  firstPrompt: DEntryFirstPromptSchema.optional(),
  tasks: z.array(
    z.strictObject({
      id: UuidSchema,
      workspaceId: UuidSchema,
      employeeInstanceId: UuidSchema,
      threadId: UuidSchema,
      source: DEntryTaskSourceSchema.exclude(['goal']),
      state: DEntryTaskQueueStateSchema,
      enqueuedAt: TimestampSchema,
      requestId: z.string().min(1).max(256).optional(),
      editableText: z.string().min(1).optional(),
      previewText: z.string().min(1).optional(),
      attachments: z.array(DEntryTaskQueueAttachmentSummarySchema).optional(),
      steering: z.boolean().optional(),
    }),
  ),
  nextCursor: DEntryTaskQueueCursorSchema.nullable(),
});
export type DEntryTaskQueueView = z.infer<typeof DEntryTaskQueueViewSchema>;

export const DEntryTaskCancellationSchema = z.strictObject({
  outcome: z.enum(['cancelled', 'already_started']),
});

export const DEntryTaskEnqueueSchema = z.strictObject({
  requestId: DEntryPromptRequestIdSchema,
  input: z.record(z.string(), z.json()),
});
export type DEntryTaskEnqueue = z.infer<typeof DEntryTaskEnqueueSchema>;
