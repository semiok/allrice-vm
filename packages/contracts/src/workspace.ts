import { ModelFailureCategorySchema } from './model-failure.ts';
import { McpFailureKindSchema } from './mcp-failure.ts';
import {
  CompanyRunSnapshotSchema,
  CompanyTemplateSelectionSchema,
} from './company-assets.ts';
import { SessionReferenceSchema } from './session-reference.ts';
import { ReferenceSelectionsSchema } from './reference-library.ts';
import { z } from 'zod';
import { WorkMethodSchema } from './work-methods.ts';
import { brandMediaModule } from './brand-media-module.ts';

import { TimestampSchema, UuidSchema, VisibilitySchema } from './common.ts';
import { officeMediaTypes } from './office-quality.ts';
import { KnowledgeCitationSchema } from './knowledge.ts';
import { ReferenceArchiveCitationSchema } from './reference-archive.ts';
import { ReferenceImageCitationSchema } from './reference-image.ts';
import { UserQuestionAnswerSubmissionSchema } from './user-questions.ts';
import { ChangesetActionInputSchema } from './runtime-v2/changeset-execution.ts';

export const EmployeeVersionSchema = z
  .object({
    id: UuidSchema,
    employeeId: UuidSchema,
    version: z.number().int().positive(),
    name: z.string().min(1).max(120),
    model: z.string().min(1).max(120),
    systemPrompt: z.string().min(1).max(10_000),
    capabilities: z.array(z.string().min(1).max(64)),
    publishedAt: TimestampSchema,
  })
  .strict();

export const EmployeeAssignmentSchema = z
  .object({
    id: UuidSchema,
    employeeId: UuidSchema,
    employeeVersionId: UuidSchema,
    userId: UuidSchema,
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    isDefault: z.boolean(),
    version: EmployeeVersionSchema,
  })
  .strict();

export const ChatCitationSchema = z.union([
  z
    .object({
      type: z.enum(['memory', 'file']),
      id: UuidSchema,
      label: z.string().min(1).max(200),
    })
    .strict(),
  KnowledgeCitationSchema,
  ReferenceImageCitationSchema,
  ReferenceArchiveCitationSchema,
]);
export type ChatCitation = z.infer<typeof ChatCitationSchema>;

export const ReviewContinuationInputSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('plan_review'),
      artifactId: UuidSchema,
      checksum: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    })
    .strict(),
  z
    .object({
      kind: z.literal('version_feedback'),
      artifactId: UuidSchema,
      checksum: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      feedbackId: UuidSchema,
    })
    .strict(),
]);
export type ReviewContinuationInput = z.infer<
  typeof ReviewContinuationInputSchema
>;

export const ChatMessageContentSchema = z
  .object({
    modelFailureCategory: ModelFailureCategorySchema.optional(),
    sourceModuleId: z.literal(brandMediaModule.id).optional(),
    text: z.string().max(100_000),
    companyAssets: CompanyRunSnapshotSchema.optional(),
    referenceSelections: ReferenceSelectionsSchema.optional(),
    budgetWarning: z
      .enum([
        'MODEL_OUTPUT_BUDGET_EXCEEDED',
        'MODEL_TOTAL_TOKEN_BUDGET_EXCEEDED',
      ])
      .optional(),
    citations: z.array(ChatCitationSchema).default([]),
    sessionReferences: z.array(SessionReferenceSchema).max(3).optional(),
    interaction: z
      .union([
        z
          .object({
            type: z.literal('changeset_request'),
            action: ChangesetActionInputSchema,
          })
          .strict(),
        z
          .object({
            type: z.literal('user_question_answer'),
            answer: UserQuestionAnswerSubmissionSchema,
          })
          .strict(),
        z
          .object({
            type: z.literal('review_response'),
            review: ReviewContinuationInputSchema,
          })
          .strict(),
      ])
      .optional(),
  })
  .strict();

/** Server-projected attribution, never accepted from a chat submission. */
export const ChatMessageSourceSchema = z
  .object({
    kind: z.literal('schedule'),
    taskId: UuidSchema,
    scheduledAt: TimestampSchema,
    occurrenceId: z.string().min(1).max(160),
  })
  .strict();
export type ChatMessageSource = z.infer<typeof ChatMessageSourceSchema>;

export const ChatMessageSchema = z
  .object({
    source: ChatMessageSourceSchema.optional(),
    automationTaskIds: z.array(UuidSchema).optional(),
    steering: z
      .object({
        runId: UuidSchema.nullable(),
        turnId: z.string(),
        generation: z.number().int().nonnegative(),
        status: z.enum(['pending', 'adopted', 'rejected', 'unknown']),
        sequence: z.number().int().nonnegative().nullable(),
      })
      .strict()
      .optional(),
    // Durable receipt of a typed question answer, from its command (MET-210).
    answerStatus: z
      .enum(['pending', 'adopted', 'rejected', 'unknown'])
      .optional(),
    workMethods: z.array(WorkMethodSchema).max(11).optional(),
    applicationFailure: McpFailureKindSchema.optional(),
    id: UuidSchema,
    sessionId: UuidSchema,
    ownerId: UuidSchema,
    role: z.enum(['user', 'assistant', 'system', 'tool']),
    content: ChatMessageContentSchema,
    status: z.enum(['pending', 'completed', 'failed']),
    errorCode: z.string().max(160).nullable().optional(),
    clientMessageId: UuidSchema.nullable(),
    replyToId: UuidSchema.nullable(),
    runId: UuidSchema.nullable(),
    attachments: z.array(
      z
        .object({
          id: UuidSchema,
          fileName: z.string().min(1).max(255),
          mediaType: z.string().min(1).max(255),
          sizeBytes: z.number().int().nonnegative(),
          restricted: z.boolean(),
        })
        .strict(),
    ),
    createdAt: TimestampSchema,
    completedAt: TimestampSchema.nullable(),
  })
  .strict();

export const ChatSessionSchema = z
  .object({
    id: UuidSchema,
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    ownerId: UuidSchema,
    employeeAssignmentId: UuidSchema,
    employeeVersionId: UuidSchema,
    title: z.string().min(1).max(160),
    employeeInstanceId: UuidSchema.optional(),
    visibility: VisibilitySchema,
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
    archivedAt: TimestampSchema.nullable(),
    pinnedAt: TimestampSchema.nullable().optional(),
  })
  .strict();

export const CreateChatSessionInputSchema = z
  .object({
    workspaceId: UuidSchema,
    employeeAssignmentId: UuidSchema.optional(),
    employeeVersionId: UuidSchema.optional(),
    employeeInstanceId: UuidSchema.optional(),
    title: z.string().trim().min(1).max(160).default('New session'),
  })
  .strict();

export const UpdateChatSessionInputSchema = z
  .object({
    title: z.string().trim().min(1).max(160).optional(),
    archived: z.boolean().optional(),
    pinned: z.boolean().optional(),
    stopActivity: z.boolean().optional(),
    visibility: VisibilitySchema.optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.title !== undefined ||
      value.archived !== undefined ||
      value.pinned !== undefined ||
      value.visibility !== undefined,
    'at least one update is required',
  )
  .refine(
    (value) => !value.stopActivity || value.archived === true,
    'stopActivity requires archiving',
  );

export const SendChatMessageInputSchema = z
  .object({
    clientMessageId: UuidSchema,
    text: z.string().trim().min(1).max(40_000),
    attachmentIds: z.array(UuidSchema).max(20).default([]),
    companyTemplates: z.array(CompanyTemplateSelectionSchema).max(3).optional(),
    sessionReferenceIds: z.array(UuidSchema).max(3).optional(),
    referenceRevisionIds: z
      .array(UuidSchema.transform((id) => id.toLowerCase()))
      .max(3)
      .optional(),
    deliveryMode: z.enum(['auto', 'steer', 'follow_up']).default('auto'),
    expectedTurnId: z.string().trim().min(1).max(255).optional(),
    expectedGeneration: z.number().int().nonnegative().optional(),
    userQuestionAnswer: UserQuestionAnswerSubmissionSchema.optional(),
    reviewContinuation: ReviewContinuationInputSchema.optional(),
    changesetAction: ChangesetActionInputSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.referenceRevisionIds?.length &&
      (value.deliveryMode !== 'follow_up' ||
        value.userQuestionAnswer ||
        value.reviewContinuation ||
        value.changesetAction ||
        new Set(value.referenceRevisionIds).size !==
          value.referenceRevisionIds.length)
    )
      context.addIssue({
        code: 'custom',
        message:
          'reference files require a distinct ordinary task and unique fixed revisions',
      });
    if (
      value.companyTemplates?.length &&
      (value.deliveryMode !== 'follow_up' ||
        value.userQuestionAnswer ||
        value.reviewContinuation ||
        value.changesetAction ||
        new Set(value.companyTemplates.map((t) => t.assetId)).size !==
          value.companyTemplates.length)
    )
      context.addIssue({
        code: 'custom',
        message:
          'Company templates require a distinct ordinary task and unique references',
      });
    if (
      value.sessionReferenceIds?.length &&
      (value.deliveryMode !== 'follow_up' ||
        value.userQuestionAnswer ||
        value.reviewContinuation ||
        value.changesetAction ||
        new Set(value.sessionReferenceIds).size !==
          value.sessionReferenceIds.length)
    )
      context.addIssue({
        code: 'custom',
        message:
          'session references require an ordinary queued task and unique sources',
      });
    if (
      value.changesetAction &&
      (value.reviewContinuation ||
        value.userQuestionAnswer ||
        value.deliveryMode !== 'follow_up' ||
        value.attachmentIds.length)
    )
      context.addIssue({
        code: 'custom',
        message: 'changeset requests are distinct queued Runs',
      });
    if (
      value.reviewContinuation &&
      (value.userQuestionAnswer ||
        value.deliveryMode !== 'follow_up' ||
        value.attachmentIds.length)
    ) {
      context.addIssue({
        code: 'custom',
        message:
          'review continuation is a distinct queued Run, never an answer or action approval',
      });
    }
    if (
      value.deliveryMode === 'steer' &&
      (!value.expectedTurnId ||
        value.expectedGeneration === undefined ||
        value.attachmentIds.length)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'steer requires the exact active turn and no attachments',
      });
    }
    if (!value.userQuestionAnswer) return;
    if (
      value.deliveryMode !== 'steer' ||
      !value.expectedTurnId ||
      value.expectedGeneration === undefined ||
      value.attachmentIds.length > 0
    ) {
      context.addIssue({
        code: 'custom',
        message:
          'user question answers require an exact active turn and no attachments',
      });
    }
  });

export const CreateSessionAttachmentInputSchema = z
  .object({
    fileName: z.string().trim().min(1).max(255),
    mediaType: z.enum([
      'text/csv',
      'text/plain',
      'text/markdown',
      'application/json',
      'application/zip',
      'application/pdf',
      ...Object.values(officeMediaTypes),
      'image/png',
      'image/jpeg',
      'image/webp',
      'image/gif',
    ]),
    contentBase64: z.string().min(1).max(28_000_000),
    visibility: VisibilitySchema.default('private'),
  })
  .strict();

export const LinkSessionAttachmentInputSchema = z
  .object({ objectId: UuidSchema })
  .strict();
