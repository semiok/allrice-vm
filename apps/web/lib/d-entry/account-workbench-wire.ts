import {
  accountDirectorySchema,
  DEntryProfileAddressSchema,
  DEntryProfileGraphSchema,
  DEntryProfileInjectionSchema,
  DEntrySelectionInputSchema,
  UuidSchema,
} from '@allrice/contracts';
import { z } from 'zod';

export { accountDirectorySchema } from '@allrice/contracts';

export const accountBootstrapSchema = z.strictObject({
  accountId: UuidSchema,
  vmId: UuidSchema,
  initial: DEntrySelectionInputSchema.extend({ threadId: UuidSchema }),
  profile: DEntryProfileAddressSchema.pick({ manifestSha256: true }).extend({
    graph: DEntryProfileGraphSchema,
    injections: z.array(DEntryProfileInjectionSchema).min(1),
  }),
  directory: accountDirectorySchema,
});

export const accountSelectSchema = z.strictObject({
  accountId: UuidSchema,
  selection: DEntrySelectionInputSchema,
  operationId: UuidSchema.optional(),
});

export const accountSelectReceiptSchema = z.strictObject({
  threadId: UuidSchema,
  directory: accountDirectorySchema,
});

export const accountSocketQuerySchema = z.strictObject({
  accountId: UuidSchema,
  organizationId: UuidSchema,
  workspaceId: UuidSchema,
});

export { accountRpcSchema } from '@allrice/contracts';

export const accountStatusSchema = accountSocketQuerySchema.omit({
  organizationId: true,
});

export const accountBundleSchema = z.strictObject({
  accountId: UuidSchema,
  reference: z.string().startsWith('plugins/').max(16384),
  revision: z.string().min(1).max(160),
});

/** In-band account projection on the single authenticated native WS. The
 * browser consumes these frames before passing rc.2 frames to DSH. */
export const accountFramePrefix = 'allrice-account-v1 ';
export const accountFrameSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('directory'),
    directory: accountDirectorySchema,
  }),
  z.strictObject({ type: z.literal('revoked') }),
]);

export type AccountBootstrap = z.infer<typeof accountBootstrapSchema>;
export type AccountDirectory = z.infer<typeof accountDirectorySchema>;
