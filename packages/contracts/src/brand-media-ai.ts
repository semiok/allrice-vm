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
    candidates: z.array(BrandMediaCandidateSchema).min(1).max(8).optional(),
    draft: BrandMediaAiDraftSchema.optional(),
    image: z.literal(true).optional(),
  })
  .refine((value) => Object.keys(value).length === 1);
export type BrandMediaAiOutput = z.infer<typeof BrandMediaAiOutputSchema>;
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
