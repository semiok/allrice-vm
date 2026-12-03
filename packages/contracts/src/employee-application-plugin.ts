import { z } from 'zod';
import { UuidSchema } from './common.ts';

export const subagentPlugin = {
  id: 'subagent',
  name: '子智能体',
  description:
    '让当前员工并行处理独立子任务，并在对话中查看每个子智能体的过程。',
} as const;

const revision = z.number().int().nonnegative();
const employeeId = UuidSchema.transform((id) => id.toLowerCase());
const employeeIds = z.array(employeeId).max(100);
const employeeChanges = z
  .array(z.strictObject({ employeeId, enabled: z.boolean() }))
  .max(100)
  .refine(
    (entries) =>
      new Set(entries.map(({ employeeId }) => employeeId)).size ===
      entries.length,
  );
export const EmployeeApplicationPluginViewSchema = z.strictObject({
  revision,
  installed: z.boolean(),
  enabledEmployeeIds: z.array(employeeId),
});
export type EmployeeApplicationPluginView = z.infer<
  typeof EmployeeApplicationPluginViewSchema
>;

export const EmployeeApplicationPluginChangeSchema = z.discriminatedUnion(
  'operation',
  [
    z.strictObject({ operation: z.literal('install'), revision, employeeIds }),
    z.strictObject({
      operation: z.literal('configure'),
      revision,
      employeeChanges,
    }),
    z.strictObject({ operation: z.literal('uninstall'), revision }),
  ],
);
export type EmployeeApplicationPluginChange = z.infer<
  typeof EmployeeApplicationPluginChangeSchema
>;
