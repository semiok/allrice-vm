import {
  accountEntrySessionHeader,
  withheldWriteReceiptHeader,
} from '@allrice/contracts';
import { DataAccessError, IdentityError } from '@allrice/database';
import {
  deferMcpServicesHttpReply,
  feishuMcpDeploymentEnabled,
  mcpServicesDeploymentConfiguration,
  OrganizationFeishuAdministrationError,
  publishOrganizationFeishuApp,
  readOrganizationFeishuApp,
  updateOrganizationFeishuApp,
} from '@allrice/database/mcp-services';
import { isRequestValidationError } from '../api-error-response';
import { extractPgConcurrencyError } from '../execution/responses';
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
  let accepted = false;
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
    accepted = response.ok;
    result = (await readAdminJson(response, 16_384)) as typeof result;
  } catch {
    throw new OrganizationFeishuAdministrationError(
      'FEISHU_VALIDATION_UNAVAILABLE',
    );
  }
  if (
    accepted &&
    result?.code === 0 &&
    typeof result.tenant_access_token === 'string' &&
    result.tenant_access_token
  )
    return;
  throw new OrganizationFeishuAdministrationError(
    typeof result?.code === 'number' &&
      [10003, 10004, 10014, 10015].includes(result.code)
      ? 'FEISHU_CREDENTIALS_INVALID'
      : 'FEISHU_VALIDATION_UNAVAILABLE',
  );
}

export async function organizationFeishuAppHttp(
  request: Request,
  organizationId: string,
  fetchProvider = fetch,
) {
  const { method } = request;
  if (method !== 'GET' && method !== 'PUT')
    return new Response(null, {
      status: 405,
      headers: { ...headers, allow: 'GET, PUT' },
    });
  try {
    const context = await requirePlatformAdminContext(request);
    const expected = request.headers.get('x-allrice-expected-session-id');
    if (
      !context.sessionId ||
      ((expected !== null || method === 'PUT') &&
        expected !== context.sessionId)
    )
      throw new DataAccessError('authentication_required');
    if (!feishuMcpDeploymentEnabled())
      throw new DataAccessError('authorization_denied');
    const replyHeaders = {
      ...headers,
      [accountEntrySessionHeader]: context.sessionId,
    };
    if (method === 'GET') {
      if (
        deferMcpServicesHttpReply(async (send) => {
          try {
            await publishOrganizationFeishuApp(
              context,
              organizationId,
              request.signal,
              (value) =>
                send({
                  status: 200,
                  body: JSON.stringify(value),
                  headers: replyHeaders,
                }),
            );
          } catch (error) {
            const denied = feishuAppError(error);
            send({ status: denied.status, body: await denied.text(), headers });
          }
        })
      )
        return new Response(null, { headers });
      return Response.json(
        await readOrganizationFeishuApp(
          context,
          organizationId,
          request.signal,
        ),
        { headers: replyHeaders },
      );
    }
    if (!sameOriginBrowserWrite(request))
      return Response.json({ code: 'ORIGIN_DENIED' }, { status: 403, headers });
    const input = await readAdminJson(request, 4096);
    const app = await updateOrganizationFeishuApp(
      context,
      organizationId,
      input,
      {
        credentialsKey:
          mcpServicesDeploymentConfiguration().feishu.credentialsKey,
        verifyCredentials: (credentials) =>
          verifyCredentials(credentials, request.signal, fetchProvider),
        signal: request.signal,
      },
    );
    if (
      deferMcpServicesHttpReply(async (send) => {
        try {
          await publishOrganizationFeishuApp(
            context,
            organizationId,
            request.signal,
            () =>
              send({
                status: 200,
                body: JSON.stringify(app),
                headers: replyHeaders,
              }),
          );
        } catch (error) {
          const denied = feishuAppError(error);
          send({
            status: denied.status,
            body: await denied.text(),
            headers: {
              ...headers,
              [withheldWriteReceiptHeader]: '1',
            },
          });
        }
      })
    )
      return new Response(null, { headers });
    return Response.json(app, { headers: replyHeaders });
  } catch (error) {
    return feishuAppError(error);
  }
}

function feishuAppError(error: unknown) {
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
  if (error instanceof IdentityError)
    return Response.json(
      { code: 'AUTHORIZATION_DENIED' },
      { status: 403, headers },
    );
  if (isRequestValidationError(error))
    return Response.json(
      { code: 'FEISHU_CREDENTIALS_INVALID' },
      { status: 400, headers },
    );
  const pg = extractPgConcurrencyError(error);
  if (pg?.code === '23505')
    return Response.json(
      { code: 'FEISHU_APP_CHANGED' },
      { status: 409, headers },
    );
  // Do not log provider bodies, database error parameters or submitted credentials.
  return Response.json(
    { code: 'ORGANIZATION_UNAVAILABLE' },
    { status: 503, headers },
  );
}
