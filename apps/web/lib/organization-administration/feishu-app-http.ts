import { DataAccessError } from '@allrice/database';
import {
  OrganizationFeishuAdministrationError,
  readOrganizationFeishuApp,
  updateOrganizationFeishuApp,
} from '@allrice/database/mcp-services';
import { isRequestValidationError } from '../api-error-response';
import { requirePlatformAdminContext } from '../identity/platform-admin';
import { sameOriginBrowserWrite } from '../identity/request-origin';
import { readAdminJson } from '../tenant-administration/http';

const headers = {
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
};
const feishuCredentialCheckUrl =
  'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal';
const feishuErrorStatus = {
  FEISHU_CREDENTIALS_INVALID: 400,
  FEISHU_VALIDATION_UNAVAILABLE: 503,
  FEISHU_CREDENTIALS_UNAVAILABLE: 503,
  FEISHU_APP_CHANGED: 409,
  FEISHU_APP_NOT_CONFIGURED: 409,
} as const;

async function verifyCredentials(
  credentials: { appId: string; appSecret: string },
  signal: AbortSignal,
  fetchProvider: typeof fetch,
) {
  let result: { code?: unknown; tenant_access_token?: unknown } | null;
  try {
    const response = await fetchProvider(feishuCredentialCheckUrl, {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        app_id: credentials.appId,
        app_secret: credentials.appSecret,
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Error();
    }
    result = await response.json();
  } catch {
    throw new OrganizationFeishuAdministrationError(
      'FEISHU_VALIDATION_UNAVAILABLE',
    );
  }
  if (
    result?.code === 0 &&
    typeof result.tenant_access_token === 'string' &&
    result.tenant_access_token
  )
    return;
  // Feishu's authentication errors 10003/10004 are invalid app ID/secret.
  throw new OrganizationFeishuAdministrationError(
    result?.code === 10003 || result?.code === 10004
      ? 'FEISHU_CREDENTIALS_INVALID'
      : 'FEISHU_VALIDATION_UNAVAILABLE',
  );
}

export async function organizationFeishuAppHttp(
  request: Request,
  organizationId: string,
  fetchProvider = fetch,
) {
  try {
    const context = await requirePlatformAdminContext(request);
    if (request.method === 'GET')
      return Response.json(
        await readOrganizationFeishuApp(context, organizationId),
        { headers },
      );
    if (!sameOriginBrowserWrite(request))
      return Response.json({ code: 'ORIGIN_DENIED' }, { status: 403, headers });
    const input = await readAdminJson(request, 4096);
    return Response.json(
      await updateOrganizationFeishuApp(context, organizationId, input, {
        credentialsKey: process.env.ALLRICE_MCP_CREDENTIALS_KEY,
        verifyCredentials: (credentials) =>
          verifyCredentials(credentials, request.signal, fetchProvider),
        signal: request.signal,
      }),
      { headers },
    );
  } catch (error) {
    if (error instanceof OrganizationFeishuAdministrationError)
      return Response.json(
        { code: error.code },
        { status: feishuErrorStatus[error.code], headers },
      );
    if (error instanceof DataAccessError) {
      const [status, code] =
        error.code === 'authentication_required'
          ? [401, 'AUTHENTICATION_REQUIRED']
          : error.code === 'not_found'
            ? [404, 'NOT_FOUND']
            : [403, 'AUTHORIZATION_DENIED'];
      return Response.json({ code }, { status, headers });
    }
    if (isRequestValidationError(error))
      return Response.json(
        { code: 'FEISHU_CREDENTIALS_INVALID' },
        { status: 400, headers },
      );
    // Do not log provider bodies, database error parameters or submitted credentials.
    return Response.json(
      { code: 'FEISHU_VALIDATION_UNAVAILABLE' },
      { status: 503, headers },
    );
  }
}
