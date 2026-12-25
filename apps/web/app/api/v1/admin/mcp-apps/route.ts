import { deploymentProfile } from '@allrice/contracts/deployment';
import {
  getGithubMcpSettings,
  updateGithubMcpSettings,
  McpSettingsConflict,
} from '@allrice/database';
import { McpError, UpdateGithubMcpSettingsSchema } from '@allrice/contracts';
import { sameOriginBrowserWrite } from '../../../../../lib/identity/request-origin';
import { requirePlatformAdminContext } from '../../../../../lib/identity/platform-admin';
import { executionErrorResponse } from '../../../../../lib/execution/responses';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
function settingsError(error: unknown) {
  if (error instanceof McpError) {
    const denied = error.code === 'MCP_DENIED';
    return Response.json(
      {
        error: {
          code: error.code,
          message: denied ? '当前部署未启用此配置。' : 'MCP 凭据配置不可用。',
          retryable: false,
        },
      },
      { status: denied ? 403 : 503, headers },
    );
  }
  const response = executionErrorResponse(error);
  response.headers.set('Cache-Control', headers['Cache-Control']);
  return response;
}
export async function GET(request: Request) {
  try {
    return Response.json(
      {
        settings: await getGithubMcpSettings(
          await requirePlatformAdminContext(request),
        ),
      },
      { headers },
    );
  } catch (error) {
    return settingsError(error);
  }
}
export async function PUT(request: Request) {
  try {
    if (
      !sameOriginBrowserWrite(request) ||
      request.headers.get('content-type')?.split(';')[0] !== 'application/json'
    )
      return Response.json(
        { error: { message: '请求来源无效' } },
        { status: 403, headers },
      );
    const context = await requirePlatformAdminContext(request);
    const reader = request.body?.getReader();
    if (!reader) return new Response(null, { status: 400, headers });
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > 16_384) {
          await reader.cancel();
          return new Response(null, { status: 413, headers });
        }
        chunks.push(next.value);
      }
    } finally {
      reader.releaseLock();
    }
    const input = UpdateGithubMcpSettingsSchema.parse(
      JSON.parse(Buffer.concat(chunks).toString('utf8')),
    );
    // Production callbacks are validated against the signed employee origin
    // by the settings store. Preserve the same-host rule for local installs.
    if (
      deploymentProfile() === 'dev' &&
      new URL(input.callbackUrl).origin !== request.headers.get('origin')
    )
      return Response.json(
        { error: { message: '回调地址必须使用当前管理后台的域名。' } },
        { status: 400, headers },
      );
    return Response.json(
      { settings: await updateGithubMcpSettings(context, input) },
      { headers },
    );
  } catch (error) {
    if (error instanceof McpSettingsConflict)
      return Response.json(
        { error: { message: '配置已更新，请刷新后重试。' } },
        { status: 409, headers },
      );
    return settingsError(error);
  }
}
