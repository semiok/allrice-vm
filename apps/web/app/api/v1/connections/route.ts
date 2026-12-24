import { runtimeFeatureEnabled } from '@allrice/contracts';
import { deploymentProfile, installationAllows } from '@allrice/contracts/deployment';
import {
  MemberConnectionMutationSchema,
  ConnectMcpAppSchema,
  MCP_APPS,
  McpError,
  UuidSchema,
  isMcpInputValidationError,
} from '@allrice/contracts';
import {
  createMcpStore,
  DataAccessError,
  githubMcpOAuthReady,
  GithubMcpOAuthUnavailable,
  IdentityError,
  mcpConnectionPageSize,
} from '@allrice/database';
import { requireRequestContext } from '../../../../lib/identity/session';
import { sameOriginBrowserWrite } from '../../../../lib/identity/request-origin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
function failure(error: unknown) {
  if (error instanceof GithubMcpOAuthUnavailable)
    return Response.json(
      {
        error: {
          message: 'GitHub 账号登录尚未配置，请先使用个人访问令牌连接。',
        },
      },
      { status: 409, headers },
    );
  const status =
    error instanceof DataAccessError
      ? error.code === 'authentication_required'
        ? 401
        : 403
      : error instanceof IdentityError
        ? error.code === 'authentication_failed'
          ? 401
          : 403
        : error instanceof McpError && error.code === 'MCP_DENIED'
          ? 403
          : error instanceof McpError && error.code === 'MCP_LIMIT'
            ? 413
            : isMcpInputValidationError(error) || error instanceof SyntaxError
              ? 400
              : 503;
  return Response.json(
    {
      error: {
        message:
          status === 403
            ? '请登录并确认这是你的应用连接。'
            : '连接暂未完成，请稍后重试。',
      },
    },
    { status, headers },
  );
}

async function memberContext(request: Request) {
  const context = await requireRequestContext(request);
  const session = request.headers.get('x-allrice-expected-session-id');
  const viewer = request.headers.get('x-allrice-expected-viewer-id');
  if (
    (session !== null && session !== context.sessionId) ||
    (viewer !== null && viewer !== context.actor.id)
  )
    throw new DataAccessError('authentication_required');
  return context;
}

async function availableApps() {
  const dev = deploymentProfile() === 'dev';
  const installed = runtimeFeatureEnabled('ALLRICE_CLOUD_MCP_ENABLED');
  const oauthReady = (dev || installed) && await githubMcpOAuthReady();
  return {
    dev, installed, oauthReady,
    github: dev || oauthReady,
    linear: dev || (installed && installationAllows('linear') &&
      !!process.env.ALLRICE_MCP_CREDENTIAL_KEY),
  };
}

export async function GET(request: Request) {
  try {
    const context = await memberContext(request);
    const query = new URL(request.url).searchParams;
    const workspaceId = UuidSchema.parse(query.get('workspaceId'));
    const page =
      query.get('view') === 'visible'
        ? {
            afterId: UuidSchema.nullable().parse(query.get('afterId')),
            selectedId: UuidSchema.nullable().parse(query.get('connectionId')),
          }
        : undefined;
    const store = createMcpStore({
      memberManaged: true,
      browserLoginSessionId: context.sessionId,
    });
    const available = await availableApps();
    const { dev, installed, oauthReady } = available;
    const rows = page
      ? await store.list(context, workspaceId, page)
      : await store.list(context, workspaceId);
    return Response.json(
      {
        scope: {
          sessionId: context.sessionId,
          viewerId: context.actor.id,
          organizationId: context.organizationId,
          workspaceId,
        },
        connections: (page ? rows.slice(0, mcpConnectionPageSize) : rows)
          .filter((row) => dev || (installed &&
            (row.endpoint !== MCP_APPS.github.endpoint || available.github) &&
            (row.endpoint !== MCP_APPS.linear.endpoint || available.linear))),

        ...(page && {
          nextCursor:
            rows.length > mcpConnectionPageSize
              ? rows[mcpConnectionPageSize - 1]!.id
              : null,
        }),
        apps: {
          github: { oauthReady, available: available.github },
          linear: { oauthReady: available.linear, available: available.linear },
        },
      },
      { headers },
    );
  } catch (error) {
    return failure(error);
  }
}
export async function PATCH(request: Request) {
  try {
    if (
      !sameOriginBrowserWrite(request) ||
      request.headers.get('content-type')?.split(';')[0] !== 'application/json'
    )
      throw new McpError('MCP_DENIED');
    const context = await memberContext(request);
    const input = MemberConnectionMutationSchema.parse(
      await readInput(request),
    );
    if (deploymentProfile() !== 'dev' && !runtimeFeatureEnabled('ALLRICE_CLOUD_MCP_ENABLED') &&
        input.action !== 'disconnect' && input.action !== 'delete')
      throw new McpError('MCP_UNAVAILABLE');
    const store = createMcpStore({
      memberManaged: true,
      browserLoginSessionId: context.sessionId,
    });
    const connection =
      input.action === 'login'
        ? await store.beginOAuth(context, {
            ...input,
            redirectUrl: new URL(
              '/api/v1/connections/callback',
              request.headers.get('origin')!,
            ).href,
          })
        : input.action === 'credential'
          ? await store.rotate(context, input)
          : await store.setMemberConnected(context, {
              ...input,
              connected: input.action === 'reconnect',
              remove: input.action === 'delete',
            });
    return Response.json({ connection }, { headers });
  } catch (error) {
    return failure(error);
  }
}

async function readInput(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) throw new McpError('MCP_DENIED');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > 16_384) {
        await reader.cancel();
        throw new McpError('MCP_LIMIT');
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function POST(request: Request) {
  try {
    if (
      !sameOriginBrowserWrite(request) ||
      request.headers.get('content-type')?.split(';')[0] !== 'application/json'
    )
      throw new McpError('MCP_DENIED');
    const context = await memberContext(request);
    const input = ConnectMcpAppSchema.parse(await readInput(request));
    if (!(await availableApps())[input.appId])
      throw new McpError('MCP_UNAVAILABLE');
    const store = createMcpStore({
      memberManaged: true,
      browserLoginSessionId: context.sessionId,
    });
    const app = MCP_APPS[input.appId];
    let connection = await store.create(
      context,
      {
        workspaceId: input.workspaceId,
        name: app.name,
        endpoint: app.endpoint,
      },
      {
        requireGithubOAuth:
          input.method === 'oauth' && input.appId === 'github',
      },
    );
    const target = {
      workspaceId: input.workspaceId,
      connectionId: connection.id,
    };
    // Explicit user connect resurrects their removed card; background discovery never does.
    if (connection.disconnected || connection.removed)
      connection = await store.setMemberConnected(context, {
        ...target,
        connected: true,
      });
    connection =
      input.method === 'token'
        ? await store.rotate(context, {
            ...target,
            bearerToken: input.bearerToken,
          })
        : await store.beginOAuth(context, {
            ...target,
            ...(input.returnSessionId
              ? { returnSessionId: input.returnSessionId }
              : {}),
            redirectUrl: new URL(
              '/api/v1/connections/callback',
              request.headers.get('origin')!,
            ).href,
          });
    return Response.json({ connection }, { headers });
  } catch (error) {
    return failure(error);
  }
}
