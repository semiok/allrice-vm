import { z } from 'zod';
import { UuidSchema } from './common.ts';

export const teamTaskPlugin = {
  id: 'agent-team',
  name: '团队任务',
  description: '让员工把一项任务拆开并行处理，并在智能体团队里查看分工和进度。',
} as const;

const revision = z.number().int().nonnegative();
const employeeIds = z.array(UuidSchema).max(100);
export const TeamTaskPluginViewSchema = z.strictObject({
  revision,
  installed: z.boolean(),
  enabledEmployeeIds: employeeIds,
});
export type TeamTaskPluginView = z.infer<typeof TeamTaskPluginViewSchema>;

export const TeamTaskPluginChangeSchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('install'), revision, employeeIds }),
  z.strictObject({ operation: z.literal('configure'), revision, employeeIds }),
  z.strictObject({ operation: z.literal('uninstall'), revision }),
]);
export type TeamTaskPluginChange = z.infer<typeof TeamTaskPluginChangeSchema>;
