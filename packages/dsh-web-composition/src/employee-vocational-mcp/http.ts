import {
  McpServiceConnectResponseSchema,
  McpServiceDirectoryResponseSchema,
  McpServiceDisconnectResponseSchema,
  McpServiceEmployeesResponseSchema,
  McpServiceErrorResponseSchema,
  mcpServiceScopeHeaders,
  type McpServiceAppKey,
  type McpServiceEmployeesRequest,
  type McpServiceErrorCode,
} from '@allrice/contracts/mcp-services';
import {
  vocationalSkillHeaders,
  type VocationalSkillScope,
} from '../employee-vocational-skills-http';
import type { McpService } from './presentation';

const directory = '/api/v1/me/mcp-services';
const employeePath = (app: McpServiceAppKey) => `${directory}/${app}/employees`;

export class McpServiceRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code?: McpServiceErrorCode,
  ) {
    super('MCP service request failed');
  }
}

async function request(
  scope: VocationalSkillScope,
  path: string,
  signal: AbortSignal,
  method = 'GET',
  input?: object,
): Promise<unknown> {
  signal.throwIfAborted();
  if (!scope.loginSessionId)
    throw new McpServiceRequestError(401, 'MCP_AUTHENTICATION_REQUIRED');
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'manual',
    headers: {
      ...vocationalSkillHeaders(scope),
      [mcpServiceScopeHeaders.expectedOrganization]: scope.organizationId,
      [mcpServiceScopeHeaders.expectedWorkspace]: scope.workspaceId,
      ...(input && { 'Content-Type': 'application/json' }),
    },
    ...(input && { body: JSON.stringify(input) }),
    signal,
  });
  if (!response.ok) {
    const problem = McpServiceErrorResponseSchema.safeParse(
      await response.json().catch(() => undefined),
    );
    signal.throwIfAborted();
    throw new McpServiceRequestError(response.status, problem.data?.code);
  }
  const value: unknown = await response.json();
  signal.throwIfAborted();
  return value;
}

async function employees(
  scope: VocationalSkillScope,
  app: McpServiceAppKey,
  signal: AbortSignal,
  input?: McpServiceEmployeesRequest,
) {
  const value = McpServiceEmployeesResponseSchema.parse(
    await request(
      scope,
      employeePath(app),
      signal,
      input ? 'PUT' : 'GET',
      input,
    ),
  );
  if (value.appKey !== app)
    throw new McpServiceRequestError(403, 'MCP_AUTHORIZATION_DENIED');
  return value;
}

export const mcpServicesClient = {
  async read(scope: VocationalSkillScope, signal: AbortSignal) {
    return McpServiceDirectoryResponseSchema.parse(
      await request(scope, directory, signal),
    );
  },
  readEmployees: employees,
  async setEmployees(
    scope: VocationalSkillScope,
    app: McpServiceAppKey,
    input: McpServiceEmployeesRequest,
    signal: AbortSignal,
  ) {
    return employees(scope, app, signal, input);
  },
  async connect(
    scope: VocationalSkillScope,
    app: McpServiceAppKey,
    signal: AbortSignal,
  ) {
    return McpServiceConnectResponseSchema.parse(
      await request(scope, `${directory}/${app}/connect`, signal, 'POST', {}),
    );
  },
  async disconnect(
    scope: VocationalSkillScope,
    service: McpService,
    signal: AbortSignal,
  ) {
    return McpServiceDisconnectResponseSchema.parse(
      await request(scope, `${directory}/${service.appKey}`, signal, 'DELETE', {
        connectionGeneration: service.connectionGeneration,
      }),
    );
  },
};
