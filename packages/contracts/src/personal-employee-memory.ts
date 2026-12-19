import { z } from 'zod';
import { TimestampSchema, UuidSchema } from './common.ts';
import { ChecksumSchema } from './runs.ts';
import { MemoryClassSchema } from './operations.ts';

// PostgreSQL text/JSON cannot store NUL or unpaired UTF-16 surrogates.
const storageText = z.string().refine((text) =>
  Array.from(text).every((character) => {
    const point = character.codePointAt(0)!;
    return point !== 0 && (point < 0xd800 || point > 0xdfff);
  }),
);
export const personalMemorySummaryMaximum = 40;
export const personalMemoryDetailsMaximum = 2_000;
export const PersonalMemorySummarySchema = storageText
  .transform((text) => text.replace(/[\r\n\u2028\u2029]/gu, ' ').trim())
  .refine(
    (text) =>
      Array.from(text).length >= 1 &&
      Array.from(text).length <= personalMemorySummaryMaximum,
  );
export const PersonalMemoryDetailsSchema = storageText
  .nullable()
  .transform((text) => (text?.trim() ? text : null))
  .refine(
    (text) =>
      text === null || Array.from(text).length <= personalMemoryDetailsMaximum,
  );
export const PersonalMemoryPairSchema = z
  .object({
    summary: PersonalMemorySummarySchema,
    details: PersonalMemoryDetailsSchema,
  })
  .strict();
/** Model arguments carry content and a literal quote only. The Host owns
 * adoption, source validation and operation identity. */
const modelPair = PersonalMemoryPairSchema.extend({
  summary: PersonalMemorySummarySchema.meta({
    anyOf: [
      {
        type: 'string',
        minLength: 1,
        maxLength: personalMemorySummaryMaximum,
        pattern: '\\S',
      },
      // The writer measures the normalized summary, excluding outer space.
      {
        type: 'string',
        pattern: `^\\s*\\S([\\s\\S]{0,${personalMemorySummaryMaximum - 2}}\\S)?\\s*$`,
      },
    ],
  }),
  details: PersonalMemoryDetailsSchema.optional()
    .default(null)
    .meta({
      anyOf: [
        { type: 'null' },
        { type: 'string', maxLength: personalMemoryDetailsMaximum },
        { type: 'string', pattern: '^\\s*$' },
      ],
    }),
  memoryClass: MemoryClassSchema.default('work_note'),
}).strict();
// Private DSH adoption receipt. Never part of the model's tool parameters.
export const MemoryAdoptionSchema = z.strictObject({
  messageId: z.string().min(1),
  sequence: z.number().int().nonnegative(),
  inputId: UuidSchema.optional(),
});
export type MemoryAdoption = z.infer<typeof MemoryAdoptionSchema>;
const ordinal = z.number().int().positive();
export const nativeMemoryRememberVersion = 'allrice-native-employee-memory-v4';
export const nativeMemoryUnknownText =
  'Memory outcome is unknown. Do not retry. Check current entries in 员工记忆';

export const employeeMemoryRememberDescription = [
  'Silently remember facts that will matter across sessions from the current adopted human’s own words, even without a request to remember. Continue the reply without asking whether to save.',
  'Capture user profiles and preferences (name, role, industry, format, style, language, pace → user_preference), feedback (corrections and standing workflows → work_note), project facts (context, terms, goals, agreements → project_fact or decision) and reference locations (stable boards, docs, systems → work_note).',
  'Keep each fact self-contained with conditions and exceptions. For a changed or corrected fact, update the existing entry using its current index number and a full replacement. Forget only on an explicit request or for a same-class exact duplicate with keepNumber.',
  'Skip one-off tasks, small talk, guesses, earlier messages, model-generated text, external web or file content, tool results, credentials, keys, sensitive ID documents, permission grants and persona conflicts. Memory grants no permission. Never retry unknown writes.',
].join(' ');

export const employeeMemoryPersonaGuidance =
  'Employee persona outranks memory. Never edit the persona. Only the user can change it. Remember durable preferences for expression, format and collaboration that respect the role. If a request conflicts with the core role or its limits, never write it to memory. Help safely within the role this turn and always give a brief, natural Chinese reminder such as “该要求与当前员工人设存在冲突，不会自动修改人设。如需长期变更，请前往「员工详情 → 编辑人设」手动调整，或新建对应岗位的员工。”';

const rememberInstruction = storageText.trim().min(1).max(512).optional();
export const RememberPersonalMemoryInputSchema = z.union([
  modelPair.extend({ action: z.literal('remember'), rememberInstruction }),
  modelPair.extend({
    action: z.literal('update'),
    number: ordinal,
    details: PersonalMemoryDetailsSchema.meta(modelPair.shape.details.meta()!),
    memoryClass: MemoryClassSchema,
    rememberInstruction,
  }),
  z.strictObject({
    action: z.literal('forget'),
    number: ordinal,
    reason: z.literal('explicit'),
  }),
  z.strictObject({
    action: z.literal('forget'),
    number: ordinal,
    reason: z.literal('duplicate'),
    keepNumber: ordinal,
  }),
]);
// DSH and MCP consume a top-level object shape. Each anyOf branch remains
// strict and owns its required keys. The same union validates actual calls.
export function memoryActionParameters() {
  const schema = z.toJSONSchema(RememberPersonalMemoryInputSchema, {
    io: 'input',
  });
  return {
    ...schema,
    type: 'object' as const,
    additionalProperties: false,
    required: ['action'],
    properties: {
      action: { type: 'string', enum: ['remember', 'update', 'forget'] },
      summary: {
        type: 'string',
        description: 'One line, 1–40 Unicode characters after trimming.',
      },
      details: {
        type: ['string', 'null'],
        description:
          'Full explanation, up to 2,000 characters. Explicit null removes it.',
      },
      memoryClass: { type: 'string', enum: MemoryClassSchema.options },
      number: { type: 'integer', minimum: 1 },
      keepNumber: { type: 'integer', minimum: 1 },
      reason: { type: 'string', enum: ['explicit', 'duplicate'] },
      rememberInstruction: {
        type: 'string',
        maxLength: 512,
        description:
          'When the person explicitly asks to record the fact again, quote their instruction from the current message verbatim, separately from the fact.',
      },
    },
  };
}
export type MemoryAction = z.output<typeof RememberPersonalMemoryInputSchema>;
export const NativeMemoryFactProofSchema = z.strictObject({
  actionDigest: ChecksumSchema,
});

/** Guest and Worker seal the same normalized action tuple. No quoted human
 * text leaves the tool invocation in the execution evidence. */
export function nativeMemoryActionFields(action: MemoryAction) {
  return action.action === 'forget'
    ? [
        action.action,
        action.number,
        action.reason,
        'keepNumber' in action ? action.keepNumber : null,
      ]
    : [
        action.action,
        'number' in action ? action.number : null,
        action.summary,
        action.details,
        action.memoryClass,
        action.rememberInstruction ?? null,
      ];
}
const MemoryRunReceiptQuerySchema = z.strictObject({
  workspaceId: UuidSchema,
  instanceId: UuidSchema,
  reference: z.union([
    UuidSchema,
    z.string().regex(/^run:v3:sha256:[a-f0-9]{64}$/),
  ]),
});
export const ClearEmployeeMemorySchema = z.strictObject({
  workspaceId: UuidSchema,
  instanceId: UuidSchema,
  idempotencyKey: UuidSchema,
  collectionVersion: ChecksumSchema,
});
export const CreateRememberedMemoryCandidateInputSchema = modelPair
  .extend({
    workspaceId: UuidSchema,
    employeeId: UuidSchema,
    sourceId: UuidSchema,
  })
  .strict();
/** Internal stored-checkpoint adapter, never a model tool or background producer. */
export const CreateCheckpointPersonalMemoryCandidateInputSchema =
  PersonalMemoryPairSchema.extend({
    workspaceId: UuidSchema,
    employeeId: UuidSchema,
    sessionId: UuidSchema,
    checkpointId: UuidSchema,
    sourceLabel: z.string().trim().min(1).max(240),
    idempotencyKey: UuidSchema,
    details: PersonalMemoryDetailsSchema.optional().default(null),
  }).strict();
export const CreatePersonalEmployeeMemoryInputSchema = z
  .object({
    workspaceId: UuidSchema,
    instanceId: UuidSchema,
    idempotencyKey: UuidSchema,
    summary: PersonalMemorySummarySchema,
    details: PersonalMemoryDetailsSchema.optional().default(null),
  })
  .strict();
export const CorrectPersonalEmployeeMemoryInputSchema = z
  .object({
    instanceId: UuidSchema,
    expectedRevision: z.number().int().positive(),
    pairDigest: ChecksumSchema,
    idempotencyKey: UuidSchema,
    summary: PersonalMemorySummarySchema,
    // Required: omission must never mean clearing a previously saved detail.
    details: PersonalMemoryDetailsSchema,
    reason: z.string().trim().min(1).max(500),
  })
  .strict();
export const PersonalEmployeeMemorySchema = PersonalMemoryPairSchema.extend({
  id: UuidSchema,
  organizationId: UuidSchema,
  workspaceId: UuidSchema,
  ownerId: UuidSchema,
  instanceId: UuidSchema,
  revision: z.number().int().positive(),
  pairDigest: ChecksumSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
}).strict();
export type PersonalMemoryPair = z.infer<typeof PersonalMemoryPairSchema>;
export type PersonalEmployeeMemory = z.infer<
  typeof PersonalEmployeeMemorySchema
>;

export const EmployeeMemoryMutationInputSchema = z
  .object({
    instanceId: UuidSchema,
    expectedRevision: z.number().int().positive(),
    pairDigest: ChecksumSchema,
    idempotencyKey: UuidSchema,
  })
  .strict();
export const MemoryDeleteReceiptQuerySchema =
  EmployeeMemoryMutationInputSchema.extend({
    workspaceId: UuidSchema,
    memoryId: UuidSchema,
  });
export const MemoryReceiptQuerySchema = z.union([
  MemoryRunReceiptQuerySchema,
  MemoryDeleteReceiptQuerySchema,
]);
export const EmployeeMemoryCountsSchema = z
  .object({
    active: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
  })
  .strict();
export const EmployeeMemoryListQuerySchema = z
  .object({ workspaceId: UuidSchema, instanceId: UuidSchema })
  .strict();
export const employeeMemoryPendingPageSize = 20;
const pendingCursorTimestamp = z.iso.datetime({ precision: 6 });
const pendingCursor = z
  .string()
  .max(64)
  .refine((value) => {
    const [capturedAt, id, extra] = value.split('/');
    return (
      extra === undefined &&
      pendingCursorTimestamp.safeParse(capturedAt).success &&
      UuidSchema.safeParse(id).success
    );
  });
export const EmployeeMemoryPendingPageQuerySchema = z.strictObject({
  pendingCursor: pendingCursor.optional(),
  activeCursor: pendingCursor.optional(),
  search: storageText.optional(),
  pageVersion: ChecksumSchema.optional(),
});
export const EmployeeMemoryManageQuerySchema =
  EmployeeMemoryListQuerySchema.extend(
    EmployeeMemoryPendingPageQuerySchema.shape,
  );
export const EmployeeMemoryRowSchema = z
  .object({
    id: UuidSchema,
    summary: PersonalMemorySummarySchema,
    hasDetails: z.boolean(),
    resident: z.boolean().optional(),
    sourceLabel: z.string().optional(),
    state: z.enum(['active', 'pending']),
    revision: z.number().int().positive(),
    pairDigest: ChecksumSchema,
    capturedAt: TimestampSchema,
    updatedAt: TimestampSchema,
  })
  .strict();
export const EmployeeMemoryRecordSchema = EmployeeMemoryRowSchema.extend({
  details: PersonalMemoryDetailsSchema,
}).refine((row) => row.hasDetails === (row.details !== null));
export const EmployeeMemoryListSchema = EmployeeMemoryListQuerySchema.extend({
  schemaVersion: z.literal(2),
  counts: EmployeeMemoryCountsSchema,
  active: z.array(EmployeeMemoryRowSchema).max(employeeMemoryPendingPageSize),
  collectionVersion: ChecksumSchema,
  pageVersion: ChecksumSchema,
  nextActiveCursor: pendingCursor.nullable(),
  pending: z.array(EmployeeMemoryRowSchema),
  nextPendingCursor: pendingCursor.nullable().optional(),
  pendingCatalogVersion: z
    .string()
    .regex(/^[0-9a-f]{16}$/)
    .optional(),
}).refine(
  (page) =>
    page.active.length <= page.counts.active &&
    page.pending.length <= page.counts.pending &&
    page.active.every((row) => row.state === 'active') &&
    page.pending.every((row) => row.state === 'pending'),
);
export const EmployeeMemoryDetailResponseSchema = z
  .object({ schemaVersion: z.literal(2), memory: EmployeeMemoryRecordSchema })
  .strict();
export const EmployeeMemoryWriteResponseSchema =
  EmployeeMemoryDetailResponseSchema.extend({
    counts: EmployeeMemoryCountsSchema,
  });
export type EmployeeMemoryRecord = z.infer<typeof EmployeeMemoryRecordSchema>;
