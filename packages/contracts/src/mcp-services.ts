import { z } from 'zod';

export const McpServiceAppKeySchema = z.enum([
  'feishu',
  'notion',
  'github',
  'linear',
  'gmail',
]);
export type McpServiceAppKey = z.infer<typeof McpServiceAppKeySchema>;

// The browser carries the selected workspace using the existing workbench headers.
export const mcpServiceScopeHeaders = {
  organization: 'x-allrice-organization-id',
  workspace: 'x-allrice-workspace-id',
  expectedOrganization: 'x-allrice-expected-organization-id',
  expectedWorkspace: 'x-allrice-expected-workspace-id',
  expectedViewer: 'x-allrice-expected-viewer-id',
  expectedSession: 'x-allrice-expected-session-id',
} as const;

export const McpServiceCategorySchema = z.enum([
  'collaboration_docs',
  'engineering_projects',
  'email',
]);
export const mcpServiceCategoryLabels = {
  collaboration_docs: '协作与文档',
  engineering_projects: '研发与项目',
  email: '邮件沟通',
} as const satisfies Record<z.infer<typeof McpServiceCategorySchema>, string>;

export const McpServiceStatusSchema = z.enum([
  'not_connected',
  'active',
  'expired',
  'revoked',
]);
export type McpServiceStatus = z.infer<typeof McpServiceStatusSchema>;

const label = z.string().trim().min(1).max(256);
const employeeId = z.uuid().transform((value) => value.toLowerCase());
const catalogMetadata = {
  appKey: McpServiceAppKeySchema,
  category: McpServiceCategorySchema,
  name: z.string().min(1),
  description: z.string().min(1),
  authorizationLabel: z.string().min(1),
  exampleTasks: z.tuple([z.string().min(1), z.string().min(1)]),
};
type CatalogMetadata = z.infer<z.ZodObject<typeof catalogMetadata>>;
export const mcpServiceCatalog = [
  {
    appKey: 'feishu',
    category: 'collaboration_docs',
    name: '飞书',
    description: '检索知识库和云文档，读取与更新多维表格中的业务记录。',
    authorizationLabel: '飞书账号授权',
    exampleTasks: [
      '在飞书知识库和云文档中查找最新的报销流程，整理所需材料并附上原文链接。',
      '查看飞书多维表格中本周到期的项目记录，按负责人列出需要跟进的事项。',
    ],
  },
  {
    appKey: 'notion',
    category: 'collaboration_docs',
    name: 'Notion',
    description: '检索工作区、读取页面，并整理或更新 Notion 内容。',
    authorizationLabel: 'Notion 工作区授权',
    exampleTasks: [
      '在 Notion 查找最近一次产品评审的纪要，汇总待办和负责人。',
      '将这份上线检查清单建成 Notion 页面，放到项目文档下。',
    ],
  },
  {
    appKey: 'github',
    category: 'engineering_projects',
    name: 'GitHub',
    description: '查看仓库代码、Issue 和 Pull Request，协助推进研发工作。',
    authorizationLabel: 'GitHub 账号授权',
    exampleTasks: [
      '查看本周待评审的 Pull Request，按影响范围概述每项改动。',
      '把这条可复现的缺陷整理成 GitHub Issue，附上环境和复现步骤。',
    ],
  },
  {
    appKey: 'linear',
    category: 'engineering_projects',
    name: 'Linear',
    description: '查询和更新项目工单、负责人、进度及迭代。',
    authorizationLabel: 'Linear 工作区授权',
    exampleTasks: [
      '列出当前迭代的阻塞工单，附上负责人和最近一条进展。',
      '把这次会议的行动项写成 Linear 工单，并关联到对应项目。',
    ],
  },
  {
    appKey: 'gmail',
    category: 'email',
    name: 'Google 邮箱',
    description: '按条件查找邮件、读取会话，并起草或发送回复。',
    authorizationLabel: 'Google 账号授权',
    exampleTasks: [
      '查找本周关于采购合同的邮件，列出各方已经确认的条款。',
      '根据这条邮件会话起草一封回信，确认会议时间和议程。',
    ],
  },
] satisfies CatalogMetadata[];

export const McpServiceDescriptionSchema = z.discriminatedUnion('status', [
  z.strictObject({
    ...catalogMetadata,
    connectionGeneration: z.int32().nonnegative(),
    remoteCleanupPending: z.boolean(),
    status: z.enum(['active', 'expired']),
    externalAccountLabel: label,
  }),
  z.strictObject({
    ...catalogMetadata,
    connectionGeneration: z.int32().nonnegative(),
    remoteCleanupPending: z.boolean(),
    status: z.enum(['not_connected', 'revoked']),
    externalAccountLabel: z.null(),
  }),
]);

// GET /api/v1/me/mcp-services
export const McpServiceDirectoryResponseSchema = z.strictObject({
  services: z.array(McpServiceDescriptionSchema),
});
export type McpServiceDirectoryResponse = z.infer<
  typeof McpServiceDirectoryResponseSchema
>;

// GET and PUT /api/v1/me/mcp-services/:app/employees
export const McpServiceEmployeesResponseSchema = z.strictObject({
  appKey: McpServiceAppKeySchema,
  status: McpServiceStatusSchema,
  employees: z.array(
    z.strictObject({
      employeeInstanceId: employeeId,
      displayName: label,
      enabled: z.boolean(),
    }),
  ),
});
export type McpServiceEmployeesResponse = z.infer<
  typeof McpServiceEmployeesResponseSchema
>;

export const McpServiceEmployeesRequestSchema = z.discriminatedUnion('scope', [
  z.strictObject({ scope: z.literal('all'), enabled: z.boolean() }),
  z.strictObject({
    scope: z.literal('selected'),
    employeeInstanceIds: z.array(employeeId).min(1),
    enabled: z.boolean(),
  }),
]);
export type McpServiceEmployeesRequest = z.infer<
  typeof McpServiceEmployeesRequestSchema
>;

// POST /api/v1/me/mcp-services/:app/connect (the same request reauthorizes).
export const McpServiceConnectRequestSchema = z.strictObject({});
export const McpServiceConnectResponseSchema = z.strictObject({
  authorizationUrl: z.url(),
  expiresAt: z.iso.datetime(),
});
export type McpServiceConnectResponse = z.infer<
  typeof McpServiceConnectResponseSchema
>;

// DELETE /api/v1/me/mcp-services/:app. Send the generation shown in the directory.
export const McpServiceDisconnectRequestSchema = z.strictObject({
  connectionGeneration: z.int32().nonnegative(),
});
export const McpServiceDisconnectResponseSchema = z.strictObject({
  status: z.literal('revoked'),
  connectionGeneration: z.int32().nonnegative(),
  remoteCleanup: z.enum(['completed', 'pending', 'not_applicable']),
});
export type McpServiceDisconnectResponse = z.infer<
  typeof McpServiceDisconnectResponseSchema
>;

/** The popup sends a same-origin notification. Refresh the directory for the authoritative state. */
export const McpServiceOAuthPopupMessageSchema = z.strictObject({
  type: z.literal('allrice:mcp-services:oauth-completed'),
  result: z.enum(['completed', 'cancelled', 'pending', 'failed']),
});

export const McpServiceErrorCodeSchema = z.enum([
  'ACCOUNT_DISABLED',
  'MCP_INVALID_REQUEST',
  'MCP_AUTHENTICATION_REQUIRED',
  'MCP_AUTHORIZATION_DENIED',
  'MCP_PROVIDER_NOT_CONFIGURED',
  'MCP_EMPLOYEE_NOT_FOUND',
  'MCP_CONNECTION_REQUIRED',
  'MCP_OAUTH_ATTEMPT_INVALID',
  'MCP_CONNECTION_CHANGED',
  'MCP_RECEIPT_NOT_READY',
  'MCP_PROVIDER_UNAVAILABLE',
  'MCP_REAUTHORIZATION_REQUIRED',
  'MCP_REFRESH_IN_PROGRESS',
  'MCP_TEMPORARILY_UNAVAILABLE',
]);
export type McpServiceErrorCode = z.infer<typeof McpServiceErrorCodeSchema>;
export const McpServiceErrorResponseSchema = z.strictObject({
  code: McpServiceErrorCodeSchema,
});
