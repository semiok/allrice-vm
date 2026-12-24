import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  McpServiceAppKeySchema,
  McpServiceConnectRequestSchema,
  McpServiceConnectResponseSchema,
  McpServiceDisconnectResponseSchema,
  McpServiceEmployeesRequestSchema,
  McpServiceOAuthPopupMessageSchema,
  mcpServiceScopeHeaders,
  type McpServiceAppKey,
  type McpServiceErrorCode,
} from '@allrice/contracts/mcp-services';
import { withQueuedDatabaseRead } from '@allrice/database';
import {
  McpServiceError,
  mcpServiceProblem,
  mcpServiceScope,
  projectMcpServiceDirectory,
  readMcpServiceDirectory,
  readMcpServiceEmployees,
  setMcpServiceEmployees,
  mcpOAuthCallbackPath,
  mcpOAuthStateHash,
  readMcpOAuthReturn,
} from '@allrice/database/mcp-services';
import { sameOriginBrowserWrite } from '../identity/request-origin';
import { getRequestContext } from '../identity/session';
import { isEmployeePortalHost, resolvePortal } from '../portal/config';
import {
  feishuBindingResponse,
  requestMcpServicesWorker,
} from './mcp-services-worker';

const privateHeaders = {
  'Cache-Control': 'private, no-store',
  'Referrer-Policy': 'no-referrer',
};

type AppRoute = { params: Promise<{ app: string }> };
type OAuthRoute = { params: Promise<{ provider: string }> };

async function bodyJson(request: Request, emptyAllowed = false) {
  if (!request.body && emptyAllowed) return {};
  if (
    request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !==
    'application/json'
  )
    throw new McpServiceError('MCP_INVALID_REQUEST');
  const reader = request.body?.getReader();
  if (!reader) throw new McpServiceError('MCP_INVALID_REQUEST');
  const chunks: Uint8Array[] = [];
  let count = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      count += next.value.byteLength;
      if (count > 65_536) {
        await reader.cancel().catch(() => {});
        throw new McpServiceError('MCP_INVALID_REQUEST');
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(
        Buffer.concat(chunks, count),
      ),
    ) as unknown;
  } catch {
    throw new McpServiceError('MCP_INVALID_REQUEST');
  }
}

function problem(error: unknown) {
  const { status, code } = mcpServiceProblem(error);
  return Response.json({ code }, { status, headers: privateHeaders });
}
function json(value: unknown) {
  return Response.json(value, { headers: privateHeaders });
}

async function authority(
  request: Request,
  target?: Parameters<typeof getRequestContext>[1],
) {
  const context = await getRequestContext(request, target, request.signal);
  if (!context) throw new McpServiceError('MCP_AUTHENTICATION_REQUIRED');
  const scope = mcpServiceScope(context);
  for (const [header, actual] of [
    [mcpServiceScopeHeaders.expectedSession, scope.loginSessionId],
    [mcpServiceScopeHeaders.expectedViewer, scope.personId],
    [mcpServiceScopeHeaders.expectedOrganization, scope.organizationId],
    [mcpServiceScopeHeaders.expectedWorkspace, scope.workspaceId],
  ] as const) {
    const expected = request.headers.get(header);
    if (expected !== null && expected.toLowerCase() !== actual.toLowerCase())
      throw new McpServiceError('MCP_AUTHORIZATION_DENIED');
  }
  return context;
}

function writeOrigin(request: Request) {
  if (!sameOriginBrowserWrite(request))
    throw new McpServiceError('MCP_AUTHORIZATION_DENIED');
  return request.headers.get('origin')!;
}

async function feishuBinding(
  request: Request,
  context: Awaited<ReturnType<typeof authority>>,
) {
  const { binding } = await requestMcpServicesWorker(
    request,
    context,
    { operation: 'feishu-binding' },
    feishuBindingResponse,
  );
  return binding;
}
async function parseApp(route: AppRoute) {
  return McpServiceAppKeySchema.parse((await route.params).app);
}

export async function getMcpServices(request: Request) {
  try {
    const context = await authority(request);
    const directory = await withQueuedDatabaseRead(request.signal, () =>
      readMcpServiceDirectory(context),
    );
    const binding = directory.probeFeishu
      ? await feishuBinding(request, context)
      : null;
    return json(projectMcpServiceDirectory(directory, binding));
  } catch (error) {
    return problem(error);
  }
}

async function employeeMatrix(
  request: Request,
  route: AppRoute,
  write: boolean,
) {
  try {
    if (write) writeOrigin(request);
    const context = await authority(request);
    const app = await parseApp(route);
    const binding =
      app === 'feishu' ? await feishuBinding(request, context) : null;
    if (app === 'feishu' && !binding)
      throw new McpServiceError('MCP_PROVIDER_NOT_CONFIGURED');
    return json(
      write
        ? await setMcpServiceEmployees(
            context,
            app,
            McpServiceEmployeesRequestSchema.parse(await bodyJson(request)),
            binding,
          )
        : await withQueuedDatabaseRead(request.signal, () =>
            readMcpServiceEmployees(context, app, binding),
          ),
    );
  } catch (error) {
    return problem(error);
  }
}

export const getMcpEmployees = (request: Request, route: AppRoute) =>
  employeeMatrix(request, route, false);
export const putMcpEmployees = (request: Request, route: AppRoute) =>
  employeeMatrix(request, route, true);

export async function connectMcpService(request: Request, route: AppRoute) {
  try {
    const origin = writeOrigin(request);
    const context = await authority(request);
    const appKey = await parseApp(route);
    McpServiceConnectRequestSchema.parse(await bodyJson(request, true));
    return json(
      await requestMcpServicesWorker(
        request,
        context,
        {
          operation: 'connect',
          appKey,
          origin,
        },
        McpServiceConnectResponseSchema,
      ),
    );
  } catch (error) {
    return problem(error);
  }
}

export async function disconnectMcpService(request: Request, route: AppRoute) {
  try {
    writeOrigin(request);
    const context = await authority(request);
    const appKey = await parseApp(route);
    return json(
      await requestMcpServicesWorker(
        request,
        context,
        {
          operation: 'disconnect',
          appKey,
        },
        McpServiceDisconnectResponseSchema,
      ),
    );
  } catch (error) {
    return problem(error);
  }
}

type PopupResult = z.infer<typeof McpServiceOAuthPopupMessageSchema>['result'];
const callbackReply = z.strictObject({
  result: z.enum(['completed', 'cancelled']),
});

function popup(
  result: PopupResult,
  origin: string | undefined,
  failure?: { status: number; code: McpServiceErrorCode },
) {
  const message = McpServiceOAuthPopupMessageSchema.parse({
    type: 'allrice:mcp-services:oauth-completed',
    result,
  });
  const nonce = randomBytes(18).toString('base64url');
  const script = origin
    ? `if (window.opener) { window.opener.postMessage(${JSON.stringify(message)}, ${JSON.stringify(origin).replaceAll('<', '\\u003c')}); window.close(); }`
    : '';
  const completion =
    result === 'completed'
      ? '授权已完成'
      : result === 'cancelled'
        ? '授权已取消'
        : '授权未完成，请返回 MCP 服务重试';
  return new Response(
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>MCP 服务</title><p>${completion}</p><script nonce="${nonce}">history.replaceState(null, '', location.pathname);${script}</script></html>`,
    {
      status: failure?.status ?? 200,
      headers: {
        ...privateHeaders,
        ...(failure && { 'X-AllRice-MCP-Error-Code': failure.code }),
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'`,
      },
    },
  );
}

function callbackFields(query: URLSearchParams, app: McpServiceAppKey) {
  function field(name: string, max: number) {
    const values = query.getAll(name);
    if (values.length > 1 || (values[0]?.length ?? 0) > max)
      throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');
    return values[0];
  }
  const state = field('state', 43) ?? '';
  const code = app === 'feishu' ? field('code', 4096) : undefined;
  const accountId =
    app === 'feishu' ? undefined : field('connected_account_id', 128);
  const cancelled = !!field('error', 256) || field('status', 32) === 'failed';
  if (query.has('session_uri'))
    throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');
  return {
    state,
    cancelled,
    ...(code && { code }),
    ...(accountId && { accountId }),
  };
}

export async function getMcpOAuthCallback(request: Request, route: OAuthRoute) {
  let notificationOrigin: string | undefined;
  try {
    const provider = z
      .enum(['feishu', 'composio'])
      .parse((await route.params).provider);
    const url = new URL(request.url);
    const stateHash = mcpOAuthStateHash(url.searchParams.get('state') ?? '');
    const saved = await withQueuedDatabaseRead(request.signal, () =>
      readMcpOAuthReturn(provider, stateHash),
    );
    const fields = callbackFields(url.searchParams, saved.app_key);
    const browser = new URL(saved.redirect_origin);
    const callback = new URL(saved.callback_origin);
    const host = request.headers.get('host') ?? url.host;
    if (host === callback.host && callback.origin !== browser.origin) {
      if (
        browser.protocol !== 'https:' ||
        !(
          isEmployeePortalHost(browser.host) ||
          resolvePortal(browser.host)?.kind === 'tenant'
        )
      )
        throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');
      const destination = new URL(
        mcpOAuthCallbackPath(provider),
        browser.origin,
      );
      destination.searchParams.set('state', fields.state);
      if (fields.code) destination.searchParams.set('code', fields.code);
      if (fields.accountId)
        destination.searchParams.set('connected_account_id', fields.accountId);
      if (fields.cancelled) destination.searchParams.set('status', 'failed');
      return new Response(null, {
        status: 302,
        headers: { ...privateHeaders, Location: destination.href },
      });
    }
    if (host !== browser.host)
      throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');
    notificationOrigin = browser.origin;
    const context = await authority(request, {
      organizationId: saved.organization_id,
      workspaceId: saved.workspace_id,
    });
    const { result } = await requestMcpServicesWorker(
      request,
      context,
      {
        operation: 'callback',
        appKey: saved.app_key,
        origin: browser.origin,
        ...fields,
      },
      callbackReply,
    );
    return popup(result, notificationOrigin);
  } catch (error) {
    return popup('failed', notificationOrigin, mcpServiceProblem(error));
  }
}
