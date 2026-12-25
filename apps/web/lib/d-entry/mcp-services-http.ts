import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { accountDisabledCode } from '@allrice/contracts';
import {
  McpServiceAppKeySchema,
  McpServiceConnectRequestSchema,
  McpServiceConnectResponseSchema,
  McpServiceDisconnectRequestSchema,
  McpServiceDisconnectResponseSchema,
  McpServiceEmployeesRequestSchema,
  McpServiceOAuthPopupMessageSchema,
  mcpServiceScopeHeaders,
  type McpServiceAppKey,
} from '@allrice/contracts/mcp-services';
import { isPlatformAdmin, withQueuedDatabaseRead } from '@allrice/database';
import {
  acknowledgeMcpRuntimeReceipt,
  readMcpRuntimeReceipt,
  McpServiceError,
  configuredMcpServiceApps,
  mcpServiceProblem,
  mcpServiceScope,
  projectMcpServiceDirectory,
  readMcpServiceDirectory,
  readMcpServiceDirectoryForPublication,
  readMcpServiceEmployeesForPublication,
  setMcpServiceEmployees,
  mcpOAuthCallbackPath,
  mcpOAuthStateHash,
  readMcpOAuthReturn,
  readMcpOAuthPublication,
  requireMcpOAuthLinkForPublication,
  deferMcpServicesHttpReply,
  publishMcpServicesReply,
  type McpServiceReadTransaction,
} from '@allrice/database/mcp-services';
import { sameOriginBrowserWrite } from '../identity/request-origin';
import { accountDisabledReply } from '../api-problem';
import { bindRequestContext } from '../identity/session';
import {
  isEmployeePortalHost,
  portalAccountKind,
  resolvePortal,
} from '../portal/config';
import {
  feishuBindingResponse,
  mcpBrowserSessionToken,
  requestMcpServicesWorker,
} from './mcp-services-worker';
import { brandMediaPortalDeadline } from './brand-media-portal';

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
  const { status, body, headers } = problemReply(error);
  return Response.json(body, {
    status,
    headers: { ...privateHeaders, ...headers },
  });
}
function problemReply(error: unknown): {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
} {
  const { status, code, loginSessionId } = mcpServiceProblem(error);
  if (code === accountDisabledCode) {
    const reply = accountDisabledReply(loginSessionId);
    return { ...reply, headers: { ...privateHeaders, ...reply.headers } };
  }
  return { status, body: { code } };
}
async function authority(
  request: Request,
  target?: Parameters<ReturnType<typeof bindRequestContext>>[0],
) {
  const authenticate = bindRequestContext(request, true);
  const context = await withQueuedDatabaseRead(request.signal, () =>
    authenticate(target),
  );
  if (!context) throw new McpServiceError('MCP_AUTHENTICATION_REQUIRED');
  const scope = mcpServiceScope(context);
  const portal = portalAccountKind(request.headers.get('host'));
  if (
    portal === 'platform_admin' ||
    (!portal &&
      (await withQueuedDatabaseRead(request.signal, () =>
        isPlatformAdmin(context),
      )))
  )
    throw new McpServiceError('MCP_AUTHORIZATION_DENIED');
  for (const [header, actual] of [
    [mcpServiceScopeHeaders.expectedSession, scope.loginSessionId],
    [mcpServiceScopeHeaders.expectedViewer, scope.personId],
    [mcpServiceScopeHeaders.expectedOrganization, scope.organizationId],
    [mcpServiceScopeHeaders.organization, scope.organizationId],
    [mcpServiceScopeHeaders.expectedWorkspace, scope.workspaceId],
    [mcpServiceScopeHeaders.workspace, scope.workspaceId],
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

type PublishJson = (
  context: Awaited<ReturnType<typeof authority>>,
  read: (tx: McpServiceReadTransaction) => Promise<unknown>,
  validateHandoff?: () => void,
) => Promise<void>;

type PrepareMcpHttpReply = Parameters<typeof deferMcpServicesHttpReply>[0];

function finalizeHttpReply(write: PrepareMcpHttpReply) {
  if (deferMcpServicesHttpReply(write))
    return new Response(null, { headers: privateHeaders });
  return new Promise<Response>((resolve, reject) => {
    void write(({ status, body, headers }) => {
      const outgoing = new Headers({
        ...privateHeaders,
        'content-type': 'application/json; charset=utf-8',
      });
      for (const [name, value] of Object.entries(headers ?? {}))
        outgoing.set(name, value);
      resolve(new Response(body, { status, headers: outgoing }));
    }).catch(reject);
  });
}

function publishResource(
  request: Request,
  prepare: (publish: PublishJson) => Promise<void>,
) {
  const write: Parameters<typeof deferMcpServicesHttpReply>[0] = async (
    send,
  ) => {
    let sent = false;
    try {
      await prepare((context, read, validateHandoff) =>
        publishMcpServicesReply(
          context,
          mcpBrowserSessionToken(request),
          request.signal,
          async (tx) => JSON.stringify(await read(tx)),
          (reply) => {
            validateHandoff?.();
            sent = true;
            send(reply);
          },
          {
            requireWritableMembership: request.method !== 'GET',
            portalExpiresAt: brandMediaPortalDeadline(
              request,
              context,
              context.workspaceId,
            ),
          },
        ),
      );
    } catch (error) {
      if (sent) return;
      const { status, body, headers } = problemReply(error);
      send({ status, body: JSON.stringify(body), ...(headers && { headers }) });
    }
  };
  return finalizeHttpReply(write);
}

export function getMcpServices(request: Request) {
  return publishResource(request, async (publish) => {
    const context = await authority(request);
    const available = configuredMcpServiceApps();
    if (!available.size) {
      await publish(context, async () => ({ services: [] }));
      return;
    }
    const directory = available.has('feishu')
      ? await withQueuedDatabaseRead(request.signal, () =>
          readMcpServiceDirectory(context),
        )
      : null;
    const binding = directory?.probeFeishu
      ? await feishuBinding(request, context)
      : null;
    await publish(context, async (tx) => {
      const { services } = projectMcpServiceDirectory(
        await readMcpServiceDirectoryForPublication(context, tx),
        binding,
      );
      return {
        services: services.filter(({ appKey }) => available.has(appKey)),
      };
    });
  });
}

async function employeeMatrix(
  request: Request,
  route: AppRoute,
  write: boolean,
) {
  try {
    if (write) writeOrigin(request);
    const app = await parseApp(route);
    const input = write
      ? McpServiceEmployeesRequestSchema.parse(await bodyJson(request))
      : null;
    return publishResource(request, async (publish) => {
      const context = await authority(request);
      if (!configuredMcpServiceApps().has(app))
        throw new McpServiceError('MCP_PROVIDER_NOT_CONFIGURED');
      const binding =
        app === 'feishu' ? await feishuBinding(request, context) : null;
      if (app === 'feishu' && !binding)
        throw new McpServiceError('MCP_PROVIDER_NOT_CONFIGURED');
      if (input) await setMcpServiceEmployees(context, app, input, binding);
      await publish(context, (tx) =>
        readMcpServiceEmployeesForPublication(context, app, binding, tx),
      );
    });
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
    const appKey = await parseApp(route);
    McpServiceConnectRequestSchema.parse(await bodyJson(request, true));
    return publishResource(request, async (publish) => {
      const context = await authority(request);
      if (!configuredMcpServiceApps().has(appKey))
        throw new McpServiceError('MCP_PROVIDER_NOT_CONFIGURED');
      const { attemptStateHash, ...result } = await requestMcpServicesWorker(
        request,
        context,
        { operation: 'connect', appKey, origin },
        McpServiceConnectResponseSchema.extend({
          attemptStateHash: z.string().regex(/^[a-f0-9]{64}$/),
        }),
      );
      let assertFresh: (() => void) | undefined;
      await publish(
        context,
        async (tx) => {
          assertFresh = await requireMcpOAuthLinkForPublication(
            tx,
            context,
            appKey,
            attemptStateHash,
            origin,
          );
          return result;
        },
        () => assertFresh?.(),
      );
    });
  } catch (error) {
    return problem(error);
  }
}

export async function disconnectMcpService(request: Request, route: AppRoute) {
  try {
    writeOrigin(request);
    const appKey = await parseApp(route);
    const input = McpServiceDisconnectRequestSchema.parse(
      await bodyJson(request),
    );
    return publishResource(request, async (publish) => {
      const context = await authority(request);
      const result = await requestMcpServicesWorker(
        request,
        context,
        { operation: 'disconnect', appKey, ...input },
        McpServiceDisconnectResponseSchema,
      );
      await publish(context, async () => result);
    });
  } catch (error) {
    return problem(error);
  }
}

type PopupResult = z.infer<typeof McpServiceOAuthPopupMessageSchema>['result'];
const callbackReply = z.strictObject({
  result: z.enum(['completed', 'cancelled', 'pending', 'failed']),
});

function popup(
  result: PopupResult,
  origin: string | undefined,
  failure?: ReturnType<typeof mcpServiceProblem>,
) {
  if (failure?.code === accountDisabledCode) result = 'failed';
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
        : result === 'pending'
          ? '授权结果待确认，请返回 MCP 服务查看连接状态'
          : '授权未完成，请返回 MCP 服务查看连接状态';
  return new Response(
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>MCP 服务</title><p>${completion}</p><script nonce="${nonce}">history.replaceState(null, '', location.pathname);${script}</script></html>`,
    {
      status: failure?.status ?? 200,
      headers: {
        ...privateHeaders,
        ...(failure?.code === accountDisabledCode &&
          accountDisabledReply(failure.loginSessionId).headers),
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
    const started = performance.now();
    const saved = await withQueuedDatabaseRead(request.signal, () =>
      readMcpOAuthReturn(provider, stateHash),
    );
    const attemptDeadline = started + saved.remaining_ms;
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
    return finalizeHttpReply(async (send) => {
      const target = {
        organizationId: saved.organization_id,
        workspaceId: saved.workspace_id,
      };
      let sent = false;
      let completed = false;
      let outcomeUnconfirmed = false;
      try {
        const context = await authority(request, target);
        const scope = mcpServiceScope(context);
        if (
          scope.personId !== saved.person_id ||
          scope.loginSessionId !== saved.login_session_id
        )
          throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');
        const portalExpiresAt = brandMediaPortalDeadline(
          request,
          context,
          context.workspaceId,
        );
        let output: Response;
        try {
          const { result } = await requestMcpServicesWorker(
            request,
            context,
            {
              operation: 'callback',
              appKey: saved.app_key,
              origin: browser.origin,
              ...fields,
              ...(portalExpiresAt !== undefined && { portalExpiresAt }),
            },
            callbackReply,
          );
          completed = result === 'completed';
          outcomeUnconfirmed = result === 'pending';
          output = popup(result, browser.origin);
        } catch (error) {
          if (
            !(error instanceof McpServiceError) ||
            ![
              'MCP_TEMPORARILY_UNAVAILABLE',
              'MCP_PROVIDER_UNAVAILABLE',
            ].includes(error.code)
          )
            throw error;
          outcomeUnconfirmed = true;
          const receipt = await withQueuedDatabaseRead(request.signal, () =>
            readMcpOAuthPublication(
              context,
              saved.app_key,
              stateHash,
              browser.origin,
            ),
          );
          completed = receipt === 'completed';
          outcomeUnconfirmed = !receipt || receipt === 'pending';
          if (!receipt && performance.now() < attemptDeadline) {
            try {
              await withQueuedDatabaseRead(request.signal, () =>
                readMcpOAuthReturn(provider, stateHash),
              );
            } catch (readError) {
              if (performance.now() < attemptDeadline) throw readError;
            }
          }
          output =
            receipt === 'completed' || receipt === 'cancelled'
              ? popup(receipt, browser.origin)
              : popup(
                  receipt === 'failed' ? 'failed' : 'pending',
                  browser.origin,
                  mcpServiceProblem(error),
                );
        }
        const body = await output.text();
        const headers = Object.fromEntries(output.headers);
        await publishMcpServicesReply(
          context,
          mcpBrowserSessionToken(request),
          request.signal,
          async () => body,
          (reply) => {
            if (completed && performance.now() >= attemptDeadline)
              throw new McpServiceError('MCP_TEMPORARILY_UNAVAILABLE');
            sent = true;
            send({ ...reply, status: output.status, headers });
          },
          {
            requireWritableMembership: true,
            portalExpiresAt,
            attemptExpiresAt: completed
              ? saved.expires_at.getTime()
              : undefined,
          },
        );
      } catch (error) {
        if (sent) return;
        const classified = mcpServiceProblem(error);
        const issue =
          classified.code === accountDisabledCode &&
          classified.loginSessionId !== saved.login_session_id
            ? mcpServiceProblem(
                new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID'),
              )
            : classified;
        const failed = popup(
          (completed || outcomeUnconfirmed) && issue.status === 503
            ? 'pending'
            : 'failed',
          browser.origin,
          issue,
        );
        send({
          status: failed.status,
          body: await failed.text(),
          headers: Object.fromEntries(failed.headers),
        });
      }
    });
  } catch (error) {
    return popup('failed', notificationOrigin, mcpServiceProblem(error));
  }
}

type ReceiptRoute = { params: Promise<{ app: string; receiptId: string }> };

async function projectMcpReceipt(
  context: Awaited<ReturnType<typeof authority>>,
  app: McpServiceAppKey,
  id: string | null,
  tx: McpServiceReadTransaction,
  requireAcknowledged = false,
) {
  const row = await readMcpRuntimeReceipt(context, app, id, tx);
  if (requireAcknowledged && row && !row.acknowledged_at)
    throw new McpServiceError('MCP_RECEIPT_NOT_READY');
  return {
    receipt: row && {
      id: row.id,
      tool: row.tool,
      outcome: row.outcome,
      providerReference: row.provider_reference,
    },
  };
}

export function getPendingMcpServiceReceipt(request: Request, route: AppRoute) {
  return publishResource(request, async (publish) => {
    const app = await parseApp(route);
    const context = await authority(request);
    await publish(context, (tx) => projectMcpReceipt(context, app, null, tx));
  });
}

async function parseReceipt(route: ReceiptRoute) {
  const { app, receiptId } = await route.params;
  return {
    app: McpServiceAppKeySchema.parse(app),
    id: z.uuid().parse(receiptId),
  };
}

export function getMcpServiceReceipt(request: Request, route: ReceiptRoute) {
  return publishResource(request, async (publish) => {
    const { app, id } = await parseReceipt(route);
    const context = await authority(request);
    await publish(context, (tx) => projectMcpReceipt(context, app, id, tx));
  });
}

export function acknowledgeMcpServiceReceipt(
  request: Request,
  route: ReceiptRoute,
) {
  return publishResource(request, async (publish) => {
    const { app, id } = await parseReceipt(route);
    writeOrigin(request);
    z.strictObject({ checkedProvider: z.literal(true) }).parse(
      await bodyJson(request),
    );
    const context = await authority(request);
    await acknowledgeMcpRuntimeReceipt(context, app, id, undefined, {
      portalExpiresAt: brandMediaPortalDeadline(
        request,
        context,
        context.workspaceId,
      ),
      signal: request.signal,
    });
    await publish(context, (tx) =>
      projectMcpReceipt(context, app, id, tx, true),
    );
  });
}
