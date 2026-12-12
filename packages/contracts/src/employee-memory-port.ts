import { z } from 'zod';
import { TimestampSchema, UuidSchema } from './common.ts';
import {
  CorrectPersonalEmployeeMemoryInputSchema,
  EmployeeMemoryPendingPageQuerySchema,
  EmployeeMemoryListQuerySchema,
  EmployeeMemoryMutationInputSchema,
} from './personal-employee-memory.ts';

/** Business selectors only. Authentication and module qualification are host-only. */
export const MemoryDetailQueryProjectionSchema =
  EmployeeMemoryListQuerySchema.extend({ memoryId: UuidSchema }).strict();

const MemoryCommandTargetSchema = z
  .object({ workspaceId: UuidSchema, memoryId: UuidSchema })
  .strict();

export const MemoryCorrectCommandProjectionSchema = z
  .object({
    target: MemoryCommandTargetSchema,
    body: CorrectPersonalEmployeeMemoryInputSchema,
  })
  .strict();

export const MemoryMutationCommandProjectionSchema = z
  .object({
    target: MemoryCommandTargetSchema,
    body: EmployeeMemoryMutationInputSchema,
  })
  .strict();

/** A real administrator keeps their own context; these fields select a target. */
export const MemoryAdminListQueryProjectionSchema = z
  .object({
    ...EmployeeMemoryPendingPageQuerySchema.shape,
    organizationId: UuidSchema,
    ownerId: UuidSchema,
    instanceId: UuidSchema,
  })
  .strict();
export const MemoryAdminDetailQueryProjectionSchema =
  MemoryAdminListQueryProjectionSchema.pick({
    organizationId: true,
    ownerId: true,
    instanceId: true,
  })
    .extend({
      memoryId: UuidSchema,
    })
    .strict();
export const MemoryAdminQueryProjectionSchema = z.union([
  MemoryAdminListQueryProjectionSchema,
  MemoryAdminDetailQueryProjectionSchema,
]);

/** Selectors never establish the personal or administrator audience's rights. */
export const MemorySourceQueryProjectionSchema = z.union([
  MemoryDetailQueryProjectionSchema,
  MemoryAdminDetailQueryProjectionSchema,
]);

/** Current stored label and memory-record capture time, not an immutable source
 * title, original message timestamp or proof of access to that source. */
export const MemorySourceViewProjectionSchema = z
  .object({
    sourceType: z.enum([
      'user',
      'message',
      'checkpoint',
      'file',
      'tool',
      'connector',
    ]),
    sourceLabel: z.string(),
    capturedAt: TimestampSchema,
  })
  .strict();

export type MemorySourceQueryProjection = z.input<
  typeof MemorySourceQueryProjectionSchema
>;
export type MemorySourceViewProjection = z.output<
  typeof MemorySourceViewProjectionSchema
>;

export type MemoryDetailQueryProjection = z.input<
  typeof MemoryDetailQueryProjectionSchema
>;
export type MemoryCorrectCommandProjection = z.input<
  typeof MemoryCorrectCommandProjectionSchema
>;
export type MemoryMutationCommandProjection = z.input<
  typeof MemoryMutationCommandProjectionSchema
>;
export type MemoryAdminListQueryProjection = z.input<
  typeof MemoryAdminListQueryProjectionSchema
>;
export type MemoryAdminDetailQueryProjection = z.input<
  typeof MemoryAdminDetailQueryProjectionSchema
>;
