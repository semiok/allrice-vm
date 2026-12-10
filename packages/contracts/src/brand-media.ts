import { z } from 'zod';
import { TimestampSchema, UuidSchema } from './common.ts';
import {
  BrandContentBrandSchema,
  BrandContentVersionRefSchema,
  BrandContentFileRefSchema,
} from './brand-content.ts';
import { EmployeeModuleBindingSchema } from './employee-modules.ts';

// MET-224 s1.3. Business data only: no Run lifecycle or tool registration.
const id = UuidSchema.transform((value) => value.toLowerCase());
const revision = z.number().int().positive();
const text = (max: number) => z.string().trim().min(1).max(max);
export const BrandMediaScopeSchema = z
  .object({ workspaceId: id, instanceId: id })
  .strict();
export const BrandMediaFileSchema = BrandContentVersionRefSchema.extend({
  objectId: id,
  versionId: id,
});
/** A nominated exact revision, never a grant. Resolve current ACLs on each use. */
export const BrandMediaReferenceSchema = z.discriminatedUnion('origin', [
  z
    .object({ origin: z.literal('reference'), sourceId: id, revisionId: id })
    .strict(),
  z.object({ origin: z.literal('file'), file: BrandMediaFileSchema }).strict(),
  z
    .object({
      origin: z.literal('upload'),
      file: BrandContentFileRefSchema.pick({ objectId: true, checksum: true }),
    })
    .strict(),
]);
export const BrandMediaReferencesSchema = z
  .array(BrandMediaReferenceSchema)
  .superRefine((values, ctx) => {
    const keys = values.map((value) =>
      value.origin === 'reference'
        ? `reference:${value.sourceId}`
        : `file:${value.file.objectId}`,
    );
    if (new Set(keys).size !== keys.length)
      ctx.addIssue({
        code: 'custom',
        message: 'Reference sources must be distinct.',
      });
  });
export const BrandMediaCandidateSchema = z
  .object({ title: text(240), summary: text(2000) })
  .strict();
export const BrandMediaVersionedImageSchema = z
  .object({
    file: BrandMediaFileSchema,
    source: z.enum(['uploaded', 'generated']),
    operationId: id.optional(),
  })
  .strict()
  .refine((image) => (image.source === 'generated') === !!image.operationId, {
    message: 'Only generated images carry the existing image operation ID.',
  });
/** Uploads have immutable bytes, but no deliverable version. Keep the old
 * versioned shape strict instead of making its versionId optional. */
export const BrandMediaImageSchema = z.union([
  BrandMediaVersionedImageSchema,
  z
    .object({
      source: z.literal('uploaded'),
      origin: z.literal('upload'),
      file: BrandContentFileRefSchema.pick({ objectId: true, checksum: true }),
    })
    .strict(),
]);
export const BrandMediaImagesSchema = z
  .array(BrandMediaImageSchema)
  .refine(
    (images) =>
      new Set(images.map((image) => image.file.objectId)).size ===
      images.length,
    'Images must be distinct; array order is display order and the first is the cover.',
  );
const timezone = text(64).refine((value) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}, 'Choose an IANA timezone');
export const BrandMediaScheduleSchema = z
  .object({ plannedAt: TimestampSchema, timezone })
  .strict();
const publishedUrl = z.url({ protocol: /^https?$/ });
export const BrandMediaPublishedLinksSchema = z
  .object({
    wechat: publishedUrl.nullable(),
    xiaohongshu: publishedUrl.nullable(),
  })
  .strict();
function hasWhitespaceOrControlChar(value: string) {
  if (/\s/.test(value)) return true;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}
/** Strict user-input URL schema for publish commands and UI validation, kept
 * separate from BrandMediaPublishedLinksSchema so published 0.2.0/0.3.0 tool
 * output JSON schemas and digests stay byte-for-byte immutable. */
const publishedUrlInput = z
  .string()
  .max(2048)
  .refine(
    (value) => !hasWhitespaceOrControlChar(value),
    'URL must not contain whitespace or control characters',
  )
  .refine(
    (value) => !value.includes('\\') && /^https?:\/\/[^/]/i.test(value),
    'URL must specify a valid http:// or https:// host without backslashes',
  )
  .pipe(publishedUrl);
export const BrandMediaPublishedLinksInputSchema = z
  .object({
    wechat: publishedUrlInput.nullable(),
    xiaohongshu: publishedUrlInput.nullable(),
  })
  .strict();
export const BrandMediaPublicationPlatformSchema =
  BrandMediaPublishedLinksSchema.keyof();
export const BrandMediaWorkspaceContextSchema = z
  .object({
    brands: z.array(BrandContentBrandSchema.pick({ id: true, name: true })),
    truncated: z.boolean(),
    publicationPlatforms: z.array(BrandMediaPublicationPlatformSchema),
  })
  .strict();
export const BrandMediaStateSchema = z.enum([
  'draft',
  'scheduled',
  'published',
]);
export const BrandMediaPublicationSchema = z.discriminatedUnion('state', [
  z
    .object({ state: z.literal('draft'), schedule: z.null(), links: z.null() })
    .strict(),
  z
    .object({
      state: z.literal('scheduled'),
      schedule: BrandMediaScheduleSchema,
      links: z.null(),
    })
    .strict(),
  z
    .object({
      state: z.literal('published'),
      schedule: BrandMediaScheduleSchema,
      links: BrandMediaPublishedLinksSchema,
    })
    .strict(),
]);
const record = {
  ...BrandMediaScopeSchema.shape,
  id,
  revision,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
};
const topic = {
  ...record,
  candidate: BrandMediaCandidateSchema,
  direction: text(8000),
  references: BrandMediaReferencesSchema,
};
/** Generated candidates stay in Run results until selected by a user. */
export const BrandMediaTopicSchema = z
  .object({ ...topic, sourceRunId: id })
  .strict();
/** The account workspace also lists topics written directly by the user. */
export const BrandMediaWorkspaceTopicSchema = z.union([
  BrandMediaTopicSchema,
  z
    .object({
      ...topic,
      sourceRunId: z.null(),
      publicationPlatform: BrandMediaPublicationPlatformSchema,
    })
    .strict(),
]);
export const BrandMediaArticleSchema = z
  .object({
    ...record,
    topicId: id,
    title: text(240),
    requirements: z.string().trim().max(8000),
    body: BrandMediaFileSchema.nullable(),
    references: BrandMediaReferencesSchema,
    images: BrandMediaImagesSchema,
    publication: BrandMediaPublicationSchema,
  })
  .strict();

// Public commands nominate objects. Actor, organization, module binding, message,
// Run lease and permissions must come from the trusted entrypoint in P3.
const command = { ...BrandMediaScopeSchema.shape, requestId: id };
const topicCommand = { ...command, topicId: id, expectedRevision: revision };
const articleCommand = {
  ...command,
  articleId: id,
  expectedRevision: revision,
};
export const BrandMediaPublicationChangeSchema = z.discriminatedUnion(
  'action',
  [
    z
      .object({
        action: z.literal('schedule'),
        schedule: BrandMediaScheduleSchema,
      })
      .strict(),
    z.object({ action: z.literal('unschedule') }).strict(),
    z
      .object({
        action: z.literal('publish'),
        links: BrandMediaPublishedLinksInputSchema,
      })
      .strict(),
    z.object({ action: z.literal('unpublish') }).strict(),
  ],
);
const versionedCommands = z.discriminatedUnion('operation', [
  z
    .object({
      ...command,
      operation: z.literal('topic.add'),
      candidate: BrandMediaCandidateSchema,
      direction: text(8000),
      references: BrandMediaReferencesSchema,
      sourceRunId: id,
    })
    .strict(),
  z.object({ ...topicCommand, operation: z.literal('topic.delete') }).strict(),
  z
    .object({
      ...topicCommand,
      operation: z.literal('article.start'),
      requirements: z.string().trim().max(8000),
      references: BrandMediaReferencesSchema,
    })
    .strict(),
  z
    .object({
      ...articleCommand,
      operation: z.literal('article.publication'),
      change: BrandMediaPublicationChangeSchema,
    })
    .strict(),
  z
    .object({
      ...articleCommand,
      operation: z.literal('article.references'),
      references: BrandMediaReferencesSchema,
    })
    .strict(),
  z
    .object({
      ...articleCommand,
      operation: z.literal('article.image.add'),
      image: BrandMediaImageSchema,
    })
    .strict(),
  z
    .object({
      ...articleCommand,
      operation: z.literal('article.image.remove'),
      versionId: id,
    })
    .strict(),
  z
    .object({ ...articleCommand, operation: z.literal('article.delete') })
    .strict(),
]);
export const BrandMediaUserCommandSchema = z.union([
  versionedCommands,
  z
    .object({
      ...articleCommand,
      operation: z.literal('article.image.remove'),
      upload: BrandContentFileRefSchema.pick({
        objectId: true,
        checksum: true,
      }),
    })
    .strict(),
]);
/** The authenticated native workspace also accepts ideas written by the user. */
export const BrandMediaWorkspaceCommandSchema = z.union([
  BrandMediaUserCommandSchema,
  z
    .object({
      ...command,
      operation: z.literal('topic.add'),
      candidate: BrandMediaCandidateSchema,
      sourceRunId: z.null(),
      publicationPlatform: BrandMediaPublicationPlatformSchema,
    })
    .strict(),
]);
/** Worker result shape, not a browser command or an implemented tool. */
export const BrandMediaArticleSubmissionSchema = z
  .object({ ...articleCommand, title: text(240), body: BrandMediaFileSchema })
  .strict();
/** Publishing is manual business progress, unrelated to native scheduling. */
export function transitionBrandMediaPublication(
  current: BrandMediaPublication,
  change: BrandMediaPublicationChange,
): BrandMediaPublication {
  current = BrandMediaPublicationSchema.parse(current);
  change = BrandMediaPublicationChangeSchema.parse(change);
  switch (change.action) {
    case 'schedule':
      if (current.state !== 'published')
        return { state: 'scheduled', schedule: change.schedule, links: null };
      break;
    case 'unschedule':
      if (current.state === 'scheduled')
        return { state: 'draft', schedule: null, links: null };
      break;
    case 'publish':
      if (current.state === 'scheduled')
        return {
          state: 'published',
          schedule: current.schedule,
          links: change.links,
        };
      break;
    case 'unpublish':
      if (current.state === 'published')
        return { state: 'scheduled', schedule: current.schedule, links: null };
  }
  throw new Error('brand_media_invalid_transition');
}

const cursor = z.object({ createdAt: TimestampSchema, id }).strict();
export const BrandMediaCalendarInputSchema = z.strictObject({
  ...BrandMediaScopeSchema.shape,
  view: z.literal('calendar'),
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  timezone,
});
export const BrandMediaReadInputSchema = z.discriminatedUnion('view', [
  z
    .object({
      ...BrandMediaScopeSchema.shape,
      view: z.literal('topics'),
      cursor: cursor.optional(),
    })
    .strict(),
  z
    .object({
      ...BrandMediaScopeSchema.shape,
      view: z.literal('articles'),
      state: BrandMediaStateSchema.optional(),
      cursor: cursor.optional(),
    })
    .strict(),
  z
    .object({
      ...BrandMediaScopeSchema.shape,
      view: z.literal('article'),
      articleId: id,
    })
    .strict(),
  BrandMediaCalendarInputSchema,
]);
const topicReadResult = z
  .object({
    view: z.literal('topics'),
    items: z.array(BrandMediaTopicSchema),
    nextCursor: cursor.nullable(),
  })
  .strict();
// A complete local calendar month, never the first page of the articles list.
export const BrandMediaCalendarReadSchema = z.strictObject({
  view: z.literal('calendar'),
  items: z
    .array(BrandMediaArticleSchema)
    .refine((items) =>
      items.every((item) => item.publication.state !== 'draft'),
    ),
});
const articleReadResults = [
  z
    .object({
      view: z.literal('articles'),
      items: z.array(BrandMediaArticleSchema),
      nextCursor: cursor.nullable(),
    })
    .strict(),
  z
    .object({ view: z.literal('article'), article: BrandMediaArticleSchema })
    .strict(),
  BrandMediaCalendarReadSchema,
] as const;
export const BrandMediaReadResultSchema = z.discriminatedUnion('view', [
  topicReadResult,
  ...articleReadResults,
]);
export const BrandMediaWorkspaceReadResultSchema = z.discriminatedUnion(
  'view',
  [
    topicReadResult.extend({ items: z.array(BrandMediaWorkspaceTopicSchema) }),
    articleReadResults[0].extend({
      counts: z
        .object({
          draft: z.number().int().nonnegative(),
          scheduled: z.number().int().nonnegative(),
          published: z.number().int().nonnegative(),
        })
        .strict()
        .optional(),
    }),
    articleReadResults[1],
    articleReadResults[2],
  ],
);

const topicMutationResult = z
  .object({ kind: z.literal('topic'), topic: BrandMediaTopicSchema })
  .strict();
const articleMutationResults = [
  z
    .object({ kind: z.literal('article'), article: BrandMediaArticleSchema })
    .strict(),
  z.object({ kind: z.literal('deleted'), id }).strict(),
] as const;
export const BrandMediaMutationResultSchema = z.discriminatedUnion('kind', [
  topicMutationResult,
  ...articleMutationResults,
]);
export const BrandMediaWorkspaceMutationResultSchema = z.discriminatedUnion(
  'kind',
  [
    topicMutationResult.extend({ topic: BrandMediaWorkspaceTopicSchema }),
    ...articleMutationResults,
  ],
);
export const BrandMediaExportInputSchema = z
  .object({
    ...articleCommand,
  })
  .strict();
export const BrandMediaExportedDeliverableSchema = z
  .object({
    objectId: id,
    versionId: id,
    seriesId: id,
    fileName: z.string().trim().min(1).max(255),
    format: z.enum(['markdown', 'png', 'jpeg', 'webp']),
    mediaType: z.enum([
      'text/markdown',
      'image/png',
      'image/jpeg',
      'image/webp',
    ]),
    sizeBytes: z.number().int().positive(),
    checksum: BrandContentFileRefSchema.shape.checksum,
    role: z.enum(['article', 'cover', 'image']),
  })
  .strict();
export const BrandMediaExportReceiptSchema = z
  .object({
    articleId: id,
    articleRevision: revision,
    sessionId: id,
    deliverable: BrandMediaExportedDeliverableSchema,
    images: z.array(BrandMediaExportedDeliverableSchema),
  })
  .strict();
export const BrandMediaExportResultSchema =
  BrandMediaExportReceiptSchema.extend({
    replayed: z.boolean(),
  }).strict();
export type BrandMediaExportInput = z.infer<typeof BrandMediaExportInputSchema>;
export type BrandMediaExportedDeliverable = z.infer<
  typeof BrandMediaExportedDeliverableSchema
>;
export type BrandMediaExportReceipt = z.infer<
  typeof BrandMediaExportReceiptSchema
>;
export type BrandMediaExportResult = z.infer<
  typeof BrandMediaExportResultSchema
>;

export type BrandMediaPublication = z.infer<typeof BrandMediaPublicationSchema>;
export type BrandMediaPublicationChange = z.infer<
  typeof BrandMediaPublicationChangeSchema
>;
export type BrandMediaUserCommand = z.infer<typeof BrandMediaUserCommandSchema>;
export type BrandMediaWorkspaceCommand = z.infer<
  typeof BrandMediaWorkspaceCommandSchema
>;
export type BrandMediaArticleSubmission = z.infer<
  typeof BrandMediaArticleSubmissionSchema
>;
export type BrandMediaTopic = z.infer<typeof BrandMediaTopicSchema>;
export type BrandMediaWorkspaceTopic = z.infer<
  typeof BrandMediaWorkspaceTopicSchema
>;
export type BrandMediaArticle = z.infer<typeof BrandMediaArticleSchema>;
export type BrandMediaReadInput = z.infer<typeof BrandMediaReadInputSchema>;
export type BrandMediaReadResult = z.infer<typeof BrandMediaReadResultSchema>;
export type BrandMediaWorkspaceReadResult = z.infer<
  typeof BrandMediaWorkspaceReadResultSchema
>;
export type BrandMediaMutationResult = z.infer<
  typeof BrandMediaMutationResultSchema
>;
export type BrandMediaWorkspaceMutationResult = z.infer<
  typeof BrandMediaWorkspaceMutationResultSchema
>;

/** Browser intent only. Identity, exact module and binding revision are rebuilt
 * by the authenticated module endpoint, never read from a chat message. */
const generate = {
  ...command,
  sessionId: id.optional(),
  references: BrandMediaReferencesSchema,
};
export const BrandMediaGenerateInputSchema = z.discriminatedUnion('operation', [
  z
    .object({
      ...generate,
      operation: z.literal('candidates'),
      direction: text(8000),
    })
    .strict(),
  z
    .object({
      ...generate,
      operation: z.literal('article'),
      articleId: id,
      expectedRevision: revision,
      instructions: text(8000),
    })
    .strict(),
  z
    .object({
      ...command,
      operation: z.literal('image'),
      sessionId: id.optional(),
      articleId: id,
      expectedRevision: revision,
      description: text(4000),
      retryOfRunId: id.optional(),
    })
    .strict(),
]);
export const BrandMediaInvocationSchema = z
  .object({
    module: EmployeeModuleBindingSchema,
    intent: BrandMediaGenerateInputSchema,
  })
  .strict();
export type BrandMediaInvocation = z.infer<typeof BrandMediaInvocationSchema>;
export type BrandMediaGenerateInput = z.infer<
  typeof BrandMediaGenerateInputSchema
>;
export const brandMediaIntentReferences = (intent: BrandMediaGenerateInput) =>
  intent.operation === 'image' ? [] : intent.references;
