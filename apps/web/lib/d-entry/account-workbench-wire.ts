import {
  DEntryEmployeeWorkspaceSchema,
  DEntryProfileAddressSchema,
  DEntryProfileGraphSchema,
  DEntryProfileInjectionSchema,
  DEntryPageUnarySchema,
  DEntrySelectionInputSchema,
  EmployeeAccentColorSchema,
  UuidSchema,
} from '@allrice/contracts';
import { z } from 'zod';

const employeeVersion = z.object({
  id: UuidSchema,
  manifest: z.object({
    name: z.string(),
    description: z.string().optional(),
    appearance: z
      .object({ accentColor: EmployeeAccentColorSchema.optional() })
      .optional(),
  }),
});

const root = DEntryEmployeeWorkspaceSchema.omit({ cwd: true }).extend({
  threadId: UuidSchema,
  nativeSessionId: z.string().min(1).max(256),
});

/** AllRice projection from the current account Host. Native IDs are outputs.
 * revision advances within one account document, including across reconnects. */
export const accountDirectorySchema = z.strictObject({
  revision: z.int().nonnegative(),
  workspace: z.strictObject({
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    viewerId: UuidSchema,
    employees: z.array(
      z.object({
        id: UuidSchema,
        instanceId: UuidSchema,
        employeeId: UuidSchema,
        isDefault: z.boolean(),
        currentVersion: employeeVersion,
        versions: z.array(employeeVersion),
      }),
    ),
    sessions: z.array(
      z.object({
        id: UuidSchema,
        ownerId: UuidSchema,
        title: z.string(),
        employeeAssignmentId: UuidSchema,
        employeeInstanceId: UuidSchema.optional(),
        employeeVersionId: UuidSchema,
        visibility: z.literal('private'),
        updatedAt: z.string(),
        archivedAt: z.null(),
        pinnedAt: z.string().nullable().optional(),
        running: z.boolean().optional(),
      }),
    ),
  }),
  roots: z.array(root),
});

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

export const accountRpcSchema = z.strictObject({
  accountId: UuidSchema,
  endpoint: DEntryPageUnarySchema,
  envelope: z.string().max(1024 * 1024),
});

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
