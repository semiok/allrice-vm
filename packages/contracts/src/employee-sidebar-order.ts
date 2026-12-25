import { z } from 'zod';
import { UuidSchema } from './common.ts';

export const EmployeeSidebarOrderSchema = z.strictObject({
  revision: z.int().nonnegative(),
  employeeInstanceIds: z.array(UuidSchema),
});

export const EmployeeSidebarOrderInputSchema = EmployeeSidebarOrderSchema.omit({
  revision: true,
}).extend({
  workspaceId: UuidSchema,
  expectedRevision: z.int().nonnegative(),
  // Older workbenches send this field. The write is guarded by the revision.
  requestId: UuidSchema.optional(),
});

export type EmployeeSidebarOrder = z.infer<typeof EmployeeSidebarOrderSchema>;
