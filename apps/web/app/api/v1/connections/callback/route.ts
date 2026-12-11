import { UuidSchema } from '@allrice/contracts';
import { createMcpStore } from '@allrice/database';
import { requireRequestContext } from '../../../../../lib/identity/session';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  const headers = {
    'Cache-Control': 'private, no-store',
    'Referrer-Policy': 'no-referrer',
  };
  try {
    const context = await requireRequestContext(request);
    const query = new URL(request.url).searchParams;
    const result = await createMcpStore({
      browserLoginSessionId: context.sessionId,
    }).completeOAuthCallback(context, {
      state: query.get('state') ?? '',
      code: query.get('code') ?? '',
    });
    const workspaceId = UuidSchema.safeParse(result.workspaceId).data;
    return new Response(null, {
      status: 302,
      headers: {
        ...headers,
        Location: workspaceId
          ? `/chatflow/4.0?${new URLSearchParams({ workspaceId })}`
          : '/chatflow/4.0',
      },
    });
  } catch {
    return new Response('应用登录未完成或已过期，请返回已连接应用重试。', {
      status: 400,
      headers,
    });
  }
}
