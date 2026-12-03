export {
  EmployeeApplicationPluginChangeSchema as TeamTaskPluginChangeSchema,
  EmployeeApplicationPluginViewSchema as TeamTaskPluginViewSchema,
  type EmployeeApplicationPluginChange as TeamTaskPluginChange,
  type EmployeeApplicationPluginView as TeamTaskPluginView,
} from './employee-application-plugin.ts';

export const teamTaskPlugin = {
  id: 'agent-team',
  name: '团队任务',
  description: '让当前员工把任务交给账号内的同事。对话里可以查看进度和结果。',
} as const;
