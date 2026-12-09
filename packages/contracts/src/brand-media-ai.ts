import { z } from 'zod';
import { UuidSchema as id } from './common.ts';
import { DEntryIdentitySchema } from './d-entry.ts';
import {
  BrandMediaCandidateSchema,
  BrandMediaFileSchema,
  BrandMediaReferencesSchema,
} from './brand-media.ts';

const revision = z.number().int().positive();
const instruction = z.string().trim().max(8000);

export const BrandMediaAiInputSchema = z.discriminatedUnion('operation', [
  z.strictObject({
    operation: z.literal('topics'),
    requestId: id,
    direction: instruction.min(1),
    references: BrandMediaReferencesSchema.optional(),
  }),
  z.strictObject({
    operation: z.literal('draft'),
    requestId: id,
    topicId: id,
    expectedRevision: revision,
    instructions: instruction,
    references: BrandMediaReferencesSchema.optional(),
  }),
  z.strictObject({
    operation: z.literal('rewrite'),
    requestId: id,
    articleId: id,
    expectedRevision: revision,
    instructions: instruction.min(1),
  }),
  z.strictObject({
    operation: z.literal('image'),
    requestId: id,
    articleId: id,
    expectedRevision: revision,
    description: z.string().trim().min(1).max(4000),
  }),
]);
export type BrandMediaAiInput = z.infer<typeof BrandMediaAiInputSchema>;
export const brandMediaAiDraftLimit = 50_000;
const BrandMediaAiSourcesSchema = z.strictObject({
  body: BrandMediaFileSchema.nullable(),
  references: BrandMediaReferencesSchema,
  // Removed excerpts stay in the authority chain if the topic used them.
  topicReferences: BrandMediaReferencesSchema.optional(),
});
export const BrandMediaAiTicketSchema = z.strictObject({
  identity: DEntryIdentitySchema.extend({ threadId: id }),
  bindingRevision: revision,
  input: BrandMediaAiInputSchema,
  sources: BrandMediaAiSourcesSchema.optional(),
});
export type BrandMediaAiTicket = z.infer<typeof BrandMediaAiTicketSchema>;

export const BrandMediaAiDraftSchema = z.strictObject({
  title: z.string().trim().min(1).max(240),
  text: z.string().trim().min(1).max(brandMediaAiDraftLimit),
});
export const BrandMediaAiOutputSchema = z
  .strictObject({
    candidates: z
      .array(BrandMediaCandidateSchema)
      .min(1)
      .max(8)
      .optional()
      .describe('选题生成的候选列表。其他操作留空。'),
    draft: BrandMediaAiDraftSchema.optional().describe(
      '撰稿或改稿的标题和正文。其他操作留空。',
    ),
    image: z
      .literal(true)
      .optional()
      .describe('配图操作提交 true。其他操作留空。'),
  })
  .refine((value) => Object.keys(value).length === 1);
export type BrandMediaAiOutput = z.infer<typeof BrandMediaAiOutputSchema>;

// Strict Responses schemas represent unused optional slots as null. Accept
// that shape only at the tool boundary. The business receipt still has one
// nonempty result, and unknown properties still fail strict validation.
export const BrandMediaAiToolOutputSchema = z.preprocess((value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const { candidates, draft, image, ...extra } = value as Record<
    string,
    unknown
  >;
  return {
    ...extra,
    ...(candidates != null && { candidates }),
    ...(draft != null && { draft }),
    ...(image != null && { image }),
  };
}, BrandMediaAiOutputSchema);
export const brandMediaAiTool = 'mcp__allrice__brand_media_complete';

export const BrandMediaAiRunSchema = z.strictObject({
  id,
  input: BrandMediaAiInputSchema,
  state: z.enum([
    'queued',
    'running',
    'cancelling',
    'succeeded',
    'failed',
    'uncertain',
    'cancelled',
    'conflict',
  ]),
  articleId: id.optional(),
  draft: BrandMediaAiDraftSchema.optional(),
  canCancel: z.boolean().optional(),
});
export type BrandMediaAiRun = z.infer<typeof BrandMediaAiRunSchema>;

export const BrandMediaAiActionSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('start'),
    input: BrandMediaAiInputSchema,
  }),
  z.strictObject({ action: z.literal('cancel'), id }),
]);
