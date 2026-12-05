import { z } from 'zod';
import {
  BrandMediaCalendarInputSchema,
  BrandMediaCalendarReadSchema,
  BrandMediaWorkspaceContextSchema,
} from './brand-media.ts';
import { UuidSchema } from './common.ts';
import { DEntryIdentitySchema } from './d-entry.ts';
import { accountNavigationSchema } from './d-entry-account-workbench.ts';
import { DEntryAccountWorkbenchRootSchema } from './d-entry-employee-session.ts';

export const BrandMediaWorkspaceBootstrapInputSchema = z.strictObject({
  accountId: UuidSchema,
  navigation: accountNavigationSchema,
  calendar: BrandMediaCalendarInputSchema.pick({ month: true, timezone: true }),
});
export const BrandMediaWorkspaceBootstrapResultSchema = z.strictObject({
  identity: DEntryIdentitySchema.extend({ threadId: UuidSchema }),
  bindingRevision: z.number().int().positive(),
  context: BrandMediaWorkspaceContextSchema,
  // A full first page leaves completeness unspecified. The existing calendar
  // read can fetch the rest without inspecting any extra item in bootstrap.
  calendar: BrandMediaCalendarReadSchema.extend({
    complete: z.boolean(),
    // The module observer does not carry source ACLs. A populated older
    // receipt without this fact also requires the authorized calendar read.
    requiresSourceRecheck: z.boolean().optional(),
  }),
  // Always return the exact root, including after a lost response and retry.
  root: DEntryAccountWorkbenchRootSchema,
});
export type BrandMediaWorkspaceBootstrapInput = z.infer<
  typeof BrandMediaWorkspaceBootstrapInputSchema
>;
export type BrandMediaWorkspaceBootstrapResult = z.infer<
  typeof BrandMediaWorkspaceBootstrapResultSchema
>;
