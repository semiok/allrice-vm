import { z } from 'zod';
import { UuidSchema } from './common.ts';
import { EmployeeAccentColorSchema } from './employee-colors.ts';

export const EmployeeMarketSelectionSchema = z.strictObject({
  kind: z.enum(['team', 'role']),
  templateId: z.string().min(1).max(40),
});

export const EmployeeMarketHireInputSchema =
  EmployeeMarketSelectionSchema.extend({
    workspaceId: UuidSchema,
    requestId: UuidSchema,
    restoreSkillIds: z.array(UuidSchema).max(20),
  });

const skill = z.strictObject({
  id: UuidSchema,
  title: z.string(),
  needsReinstall: z.boolean(),
});

const role = z.strictObject({
  id: z.string(),
  name: z.string(),
  badge: z.string(),
  coordination: z.string(),
  mission: z.string(),
  workflow: z.array(z.string()),
  accentColor: EmployeeAccentColorSchema,
  hired: z.int().nonnegative(),
  skills: z.array(skill),
});

export const EmployeeMarketCatalogSchema = z.strictObject({
  materialsScienceEnabled: z.boolean(),
  canHire: z.boolean(),
  teams: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string(),
      category: z.string(),
      tagline: z.string(),
      relay: z.string(),
      leadRoleId: z.string(),
      requiresMaterialsScience: z.boolean(),
      workflow: z.array(
        z.strictObject({ title: z.string(), description: z.string() }),
      ),
      hired: z.int().nonnegative(),
      roles: z.array(role).length(2),
    }),
  ),
});

export const EmployeeMarketReceiptSchema = z.strictObject({
  status: z.literal('hired'),
  requestId: UuidSchema,
  employees: z
    .array(
      z.strictObject({
        id: UuidSchema,
        roleId: z.string(),
        name: z.string(),
      }),
    )
    .min(1)
    .max(2),
});

export const EmployeeMarketHireReplySchema = z.discriminatedUnion('status', [
  EmployeeMarketReceiptSchema,
  z.strictObject({
    status: z.literal('confirm_skills'),
    skills: z.array(skill),
  }),
]);

export type EmployeeMarketCatalog = z.infer<typeof EmployeeMarketCatalogSchema>;
export type EmployeeMarketSelection = z.infer<
  typeof EmployeeMarketSelectionSchema
>;
export type EmployeeMarketHireReply = z.infer<
  typeof EmployeeMarketHireReplySchema
>;
