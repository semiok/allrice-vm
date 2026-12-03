import { z } from 'zod';
import { UuidSchema } from './common.ts';

export const teamTaskPlugin = {
  id: 'agent-team',
  name: '团队任务',
  description: '让当前员工把任务交给账号内的同事。对话里可以查看进度和结果。',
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
export const TeamTaskPluginViewSchema = z.strictObject({
  revision,
  installed: z.boolean(),
  enabledEmployeeIds: z.array(employeeId),
});
export type TeamTaskPluginView = z.infer<typeof TeamTaskPluginViewSchema>;

export const TeamTaskPluginChangeSchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('install'), revision, employeeIds }),
  z.strictObject({
    operation: z.literal('configure'),
    revision,
    employeeChanges,
  }),
  z.strictObject({ operation: z.literal('uninstall'), revision }),
]);
export type TeamTaskPluginChange = z.infer<typeof TeamTaskPluginChangeSchema>;
