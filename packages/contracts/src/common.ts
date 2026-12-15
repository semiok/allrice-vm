import { z } from 'zod';

export const UuidSchema = z.string().uuid();
export const nilObjectId = '00000000-0000-0000-0000-000000000000';
// Exact tool references cannot use reserved placeholder identities.
export const ToolObjectIdSchema = UuidSchema.refine(
  (id) => id !== nilObjectId,
  'An existing object ID is required',
);
export const ToolChecksumSchema = z
  .string()
  .regex(/^sha256:[a-f0-9]{64}$/)
  .refine(
    (checksum) => checksum !== `sha256:${'0'.repeat(64)}`,
    'A nonzero SHA-256 checksum is required',
  );
// Only a create contract can accept the former NIL-as-omitted spelling.
export const NewExportParentSchema = UuidSchema.optional().transform((id) =>
  id === nilObjectId ? undefined : id,
);
export const TimestampSchema = z.string().datetime({ offset: true });
export const SchemaVersionSchema = z.literal(1);

export const ActorSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('user'), id: UuidSchema }).strict(),
  z.object({ type: z.literal('service'), id: UuidSchema }).strict(),
  z.object({ type: z.literal('worker'), id: UuidSchema }).strict(),
  z.object({ type: z.literal('system'), id: z.literal('allrice') }).strict(),
]);
export type Actor = z.infer<typeof ActorSchema>;

export const VisibilitySchema = z.enum([
  'private',
  'workspace',
  'organization',
]);
export type Visibility = z.infer<typeof VisibilitySchema>;

export const ResourceRefSchema = z
  .object({
    type: z.string().min(1).max(64),
    id: UuidSchema,
    organizationId: UuidSchema,
    workspaceId: UuidSchema.nullable(),
    ownerId: UuidSchema.nullable(),
    visibility: VisibilitySchema,
    archivedAt: TimestampSchema.nullable().default(null),
  })
  .strict();
export type ResourceRef = z.infer<typeof ResourceRefSchema>;

export const TenantOwnedRecordSchema = z
  .object({
    id: UuidSchema,
    organizationId: UuidSchema,
    workspaceId: UuidSchema.nullable(),
    projectId: UuidSchema.nullable(),
    ownerId: UuidSchema.nullable(),
    visibility: VisibilitySchema,
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
    archivedAt: TimestampSchema.nullable(),
    version: z.number().int().positive(),
  })
  .strict();
export type TenantOwnedRecord = z.infer<typeof TenantOwnedRecordSchema>;
