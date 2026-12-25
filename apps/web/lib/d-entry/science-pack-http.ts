import { installationAllows } from '@allrice/contracts/deployment';
import {
  AdminUpdateIndustryPackInputSchema,
  IndustryPackIdSchema,
  UpdateIndustryPackEmployeesInputSchema,
  UuidSchema,
  type IndustryPackId,
  type IndustryPackVolumeHealth,
  type RequestContext,
} from '@allrice/contracts';
import {
  DataAccessError,
  IdentityError,
  SciencePackError,
  listAdminOrganizationIndustryPacks,
  listMeIndustryPacks,
  setMeIndustryPackEmployees,
  setOrganizationIndustryPack,
  withQueuedDatabaseRead,
} from '@allrice/database';
import { apiProblem, isRequestValidationError } from '../api-error-response';
import { extractPgConcurrencyError } from '../execution/responses';
import { requirePlatformAdminContext } from '../identity/platform-admin';
import { sameOriginBrowserWrite } from '../identity/request-origin';
import { getRequestContext } from '../identity/session';
import { workbenchFileHeaders } from '../workbench-files';
import {
  EmployeePanelAccessLost,
  withEmployeePanelAccessLoss,
} from './employee-panels-context';

export interface SciencePackHttpDependencies {
  adminContext(request: Request): Promise<RequestContext>;
  memberContext(request: Request): Promise<RequestContext | null>;
  listAdminPacks: typeof listAdminOrganizationIndustryPacks;
  setAdminPack: typeof setOrganizationIndustryPack;
  listMePacks: typeof listMeIndustryPacks;
  setMePackEmployees: typeof setMeIndustryPackEmployees;
  probeVolumeHealth?(input: {
    organizationId: string;
    packId: IndustryPackId;
    signal: AbortSignal;
  }): Promise<IndustryPackVolumeHealth>;
}

const MAX_WRITE_BODY_BYTES = 32_768;

function applyHeaders(response: Response, extra?: Record<string, string>) {
  for (const [key, value] of Object.entries(workbenchFileHeaders))
    response.headers.set(key, value);
  if (extra) {
    for (const [key, value] of Object.entries(extra))
      response.headers.set(key, value);
  }
  return response;
}

async function readBoundedJson(
  request: Request,
  maxBytes = MAX_WRITE_BODY_BYTES,
) {
  if (
    request.headers
      .get('content-type')
      ?.split(';', 1)[0]
      ?.trim()
      .toLowerCase() !== 'application/json'
  )
    throw new SyntaxError('Expected application/json content-type');
  const declaredLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await request.body?.cancel().catch(() => {});
    throw new SyntaxError('Request body exceeds limit');
  }
  const body = request.body;
  if (!body) throw new SyntaxError('Request body required');
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new SyntaxError('Request body exceeds limit');
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(
      Buffer.concat(chunks, bytes),
    );
  } catch {
    throw new SyntaxError('Request body must be valid UTF-8 JSON');
  }
  return JSON.parse(decoded) as unknown;
}

function assertExpectedIdentityHeaders(
  request: Request,
  context: RequestContext,
  workspaceId: string,
) {
  const expectedSession = request.headers.get('x-allrice-expected-session-id');
  if (expectedSession !== null && expectedSession !== context.sessionId)
    throw new EmployeePanelAccessLost('login');

  const expectedViewer = request.headers.get('x-allrice-expected-viewer-id');
  if (
    expectedViewer !== null &&
    expectedViewer.toLowerCase() !== context.actor.id.toLowerCase()
  )
    throw new EmployeePanelAccessLost('login');

  // Check every provided org/workspace header independently so a stale header
  // can never be shadowed by an expected-* header.
  for (const orgHeader of [
    request.headers.get('x-allrice-expected-organization-id'),
    request.headers.get('x-allrice-organization-id'),
  ]) {
    if (
      orgHeader !== null &&
      orgHeader.toLowerCase() !== context.organizationId.toLowerCase()
    )
      throw new EmployeePanelAccessLost('workspace');
  }

  for (const workspaceHeader of [
    request.headers.get('x-allrice-expected-workspace-id'),
    request.headers.get('x-allrice-workspace-id'),
  ]) {
    if (
      workspaceHeader !== null &&
      workspaceHeader.toLowerCase() !== workspaceId.toLowerCase()
    )
      throw new EmployeePanelAccessLost('workspace');
  }
}

function assertWorkspaceAuthorized(
  context: RequestContext,
  workspaceId: string,
) {
  if (context.workspaceId?.toLowerCase() === workspaceId.toLowerCase()) return;
  if (
    context.workspaceId !== null ||
    !context.memberships.some(
      (member) =>
        member.active &&
        member.userId.toLowerCase() === context.actor.id.toLowerCase() &&
        member.organizationId.toLowerCase() ===
          context.organizationId.toLowerCase() &&
        (member.workspaceId === null ||
          member.workspaceId.toLowerCase() === workspaceId.toLowerCase()),
    )
  )
    throw new EmployeePanelAccessLost('workspace');
}

/**
 * Error mapper enforcing:
 *   1. Auth/access/domain errors (401/403/404/409/400) ALWAYS take priority over wrapped PG SQLSTATE.
 *   2. Member routes map ALL PG concurrency errors (40P01/55P03/40001/23505) to 503 + Retry-After: 1
 *      (never 409) so transient contention cannot falsely trigger client identity/permission kickout.
 *   3. Admin routes follow D4.8 (40P01/55P03/40001 -> 503 retryable, 23505 -> 409 retryable).
 *   4. Transient PG timeout/saturation (57014/53300) maps to 503 Retry-After; unhandled errors return safe JSON 500 (never exposing SQL details).
 */
export function mapSciencePackError(
  error: unknown,
  surface: 'admin' | 'me',
): Response {
  if (error instanceof EmployeePanelAccessLost) {
    const status = error.code === 'not_found' ? 404 : 403;
    const response = apiProblem({
      status,
      code: status === 404 ? 'RESOURCE_NOT_FOUND' : 'AUTHORIZATION_DENIED',
      message:
        status === 404
          ? '请求的行业包或员工范围已不可访问。'
          : '当前登录身份或工作区范围已变化，请刷新页面。',
      retryable: false,
    });
    return applyHeaders(withEmployeePanelAccessLoss(response, error));
  }

  if (error instanceof IdentityError) {
    const isAuth = error.code === 'authentication_failed';
    const response = apiProblem({
      status: isAuth ? 401 : 403,
      code: isAuth ? 'AUTHENTICATION_REQUIRED' : 'AUTHORIZATION_DENIED',
      message: isAuth ? '登录已失效，请重新登录。' : '当前账号无权访问此资源。',
      retryable: false,
    });
    return applyHeaders(withEmployeePanelAccessLoss(response, error));
  }

  if (error instanceof DataAccessError) {
    const status =
      error.code === 'authentication_required'
        ? 401
        : error.code === 'not_found'
          ? 404
          : 403;
    const code =
      status === 401
        ? 'AUTHENTICATION_REQUIRED'
        : status === 404
          ? 'RESOURCE_NOT_FOUND'
          : 'AUTHORIZATION_DENIED';
    const message =
      status === 401
        ? '登录已失效，请重新登录。'
        : status === 404
          ? '租户、工作区或资源不存在。'
          : '当前账号无权执行此操作。';
    return applyHeaders(
      apiProblem({ status, code, message, retryable: false }),
    );
  }

  if (error instanceof SciencePackError) {
    if (error.code === 'pack_not_found' || error.code === 'employee_not_found')
      return applyHeaders(
        apiProblem({
          status: 404,
          code: 'RESOURCE_NOT_FOUND',
          message:
            error.code === 'pack_not_found'
              ? '未找到指定的行业解决方案包。'
              : '所选员工不存在或已停用，请刷新后重试。',
          retryable: false,
        }),
      );
    if (error.code === 'pack_not_enabled')
      return applyHeaders(
        apiProblem({
          status: 409,
          code: 'CONFLICT',
          message: '当前公司尚未开通此行业解决方案包，请刷新页面核对最新状态。',
          retryable: false,
        }),
      );
    return applyHeaders(
      apiProblem({
        status: 409,
        code: 'CONFLICT',
        message:
          error.code === 'revision_conflict'
            ? '行业包配置已被其他操作修改，请刷新后重新确认。'
            : '行业包状态刚刚发生变化，请刷新后核对。',
        retryable: false,
      }),
    );
  }

  if (error instanceof SyntaxError || isRequestValidationError(error)) {
    return applyHeaders(
      apiProblem({
        status: 400,
        code: 'VALIDATION_FAILED',
        message: '请求参数格式无效，请检查后重试。',
        retryable: false,
      }),
    );
  }

  const pg = extractPgConcurrencyError(error);
  if (pg) {
    console.warn('Science pack route hit PostgreSQL concurrency error', {
      surface,
      sqlState: pg.code,
      ...(pg.constraintName ? { constraintName: pg.constraintName } : {}),
      ...(pg.tableName ? { tableName: pg.tableName } : {}),
    });
    if (surface === 'me' || pg.code !== '23505') {
      return applyHeaders(
        apiProblem({
          status: 503,
          code: 'DEPENDENCY_UNAVAILABLE',
          message:
            pg.code === '23505'
              ? '行业包状态正在并发更新，请稍后重试。'
              : '行业包配置正被其他操作占用，请稍后重试。',
          retryable: true,
        }),
        { 'Retry-After': '1' },
      );
    }
    return applyHeaders(
      apiProblem({
        status: 409,
        code: 'CONFLICT',
        message: '行业包配置刚刚被其他并发操作更新，请刷新后重试。',
        retryable: true,
      }),
    );
  }

  const transientSqlState = extractTransientPgSqlState(error);
  if (transientSqlState) {
    console.warn('Science pack route hit transient PostgreSQL unavailability', {
      surface,
      sqlState: transientSqlState,
    });
    return applyHeaders(
      apiProblem({
        status: 503,
        code: 'DEPENDENCY_UNAVAILABLE',
        message: '行业解决方案服务当前繁忙，请稍后重试。',
        retryable: true,
      }),
      { 'Retry-After': '1' },
    );
  }

  console.error('Unhandled science pack route error', {
    surface,
    name: error instanceof Error ? error.name : typeof error,
  });
  return applyHeaders(
    apiProblem({
      status: 500,
      code: 'INTERNAL_ERROR',
      message: '行业解决方案服务暂时不可用，请稍后重试。',
      retryable: true,
    }),
  );
}

function extractTransientPgSqlState(error: unknown): string | undefined {
  let cursor: unknown = error;
  for (
    let depth = 0;
    depth < 6 && cursor && typeof cursor === 'object';
    depth += 1
  ) {
    if ('code' in cursor && typeof cursor.code === 'string') {
      if (cursor.code === '57014' || cursor.code === '53300') {
        return cursor.code;
      }
    }
    cursor = 'cause' in cursor ? cursor.cause : undefined;
  }
  return undefined;
}

export function createSciencePackHandlers(
  dependencies: Partial<SciencePackHttpDependencies> = {},
) {
  async function resolveVolumeHealthMap(
    organizationId: string,
    signal: AbortSignal,
  ): Promise<
    | Readonly<Partial<Record<IndustryPackId, IndustryPackVolumeHealth>>>
    | undefined
  > {
    if (
      !dependencies.probeVolumeHealth ||
      !installationAllows('materialsScience')
    )
      return undefined;
    // Probing happens strictly outside any PG transaction (D3).
    const health = await dependencies.probeVolumeHealth({
      organizationId,
      packId: 'allrice.materials-science',
      signal,
    });
    return { 'allrice.materials-science': health };
  }

  return {
    async adminGetIndustryPacks(
      request: Request,
      route: { params: Promise<{ organizationId: string }> },
    ): Promise<Response> {
      try {
        const context = await withQueuedDatabaseRead(request.signal, () =>
          dependencies.adminContext
            ? dependencies.adminContext(request)
            : requirePlatformAdminContext(request),
        );
        const { organizationId } = await route.params;
        const normalizedOrgId = UuidSchema.parse(organizationId).toLowerCase();
        const volumeHealthByPack = await resolveVolumeHealthMap(
          normalizedOrgId,
          request.signal,
        );
        const result = await withQueuedDatabaseRead(request.signal, () =>
          dependencies.listAdminPacks
            ? dependencies.listAdminPacks(context, normalizedOrgId, {
                volumeHealthByPack,
              })
            : listAdminOrganizationIndustryPacks(context, normalizedOrgId, {
                volumeHealthByPack,
              }),
        );
        return applyHeaders(Response.json(result));
      } catch (error) {
        return mapSciencePackError(error, 'admin');
      }
    },

    async adminPutIndustryPacks(
      request: Request,
      route: { params: Promise<{ organizationId: string }> },
    ): Promise<Response> {
      try {
        if (!sameOriginBrowserWrite(request))
          throw new DataAccessError('authorization_denied');
        const context = dependencies.adminContext
          ? await dependencies.adminContext(request)
          : await requirePlatformAdminContext(request);
        const { organizationId } = await route.params;
        const normalizedOrgId = UuidSchema.parse(organizationId).toLowerCase();
        const input = AdminUpdateIndustryPackInputSchema.parse(
          await readBoundedJson(request),
        );
        const volumeHealthByPack = await resolveVolumeHealthMap(
          normalizedOrgId,
          request.signal,
        );
        const result = dependencies.setAdminPack
          ? await dependencies.setAdminPack(context, normalizedOrgId, input, {
              volumeHealth: volumeHealthByPack?.[input.packId],
            })
          : await setOrganizationIndustryPack(context, normalizedOrgId, input, {
              volumeHealth: volumeHealthByPack?.[input.packId],
            });
        return applyHeaders(Response.json(result));
      } catch (error) {
        return mapSciencePackError(error, 'admin');
      }
    },

    async meGetIndustryPacks(request: Request): Promise<Response> {
      try {
        const context = await withQueuedDatabaseRead(request.signal, () =>
          dependencies.memberContext
            ? dependencies.memberContext(request)
            : getRequestContext(request),
        );
        if (!context || context.actor.type !== 'user')
          throw new DataAccessError('authentication_required');
        const query = new URL(request.url).searchParams;
        const workspaceId = UuidSchema.parse(
          query.get('workspaceId') ?? context.workspaceId,
        ).toLowerCase();
        assertExpectedIdentityHeaders(request, context, workspaceId);
        assertWorkspaceAuthorized(context, workspaceId);

        const volumeHealthByPack = await resolveVolumeHealthMap(
          context.organizationId.toLowerCase(),
          request.signal,
        );
        const result = await withQueuedDatabaseRead(request.signal, () =>
          dependencies.listMePacks
            ? dependencies.listMePacks(context, workspaceId, {
                volumeHealthByPack,
              })
            : listMeIndustryPacks(context, workspaceId, {
                volumeHealthByPack,
              }),
        );
        return applyHeaders(Response.json(result));
      } catch (error) {
        return mapSciencePackError(error, 'me');
      }
    },

    async mePutIndustryPackEmployees(
      request: Request,
      route: { params: Promise<{ packId: string }> },
    ): Promise<Response> {
      try {
        if (!sameOriginBrowserWrite(request))
          throw new DataAccessError('authorization_denied');
        const context = dependencies.memberContext
          ? await dependencies.memberContext(request)
          : await getRequestContext(request);
        if (!context || context.actor.type !== 'user')
          throw new DataAccessError('authentication_required');

        const { packId } = await route.params;
        const parsedPackId = IndustryPackIdSchema.safeParse(packId);
        if (!parsedPackId.success) throw new SciencePackError('pack_not_found');

        const body = UpdateIndustryPackEmployeesInputSchema.parse(
          await readBoundedJson(request),
        );
        assertExpectedIdentityHeaders(request, context, body.workspaceId);
        assertWorkspaceAuthorized(context, body.workspaceId);

        const result = dependencies.setMePackEmployees
          ? await dependencies.setMePackEmployees(
              context,
              parsedPackId.data,
              body,
            )
          : await setMeIndustryPackEmployees(context, parsedPackId.data, body);
        return applyHeaders(Response.json(result));
      } catch (error) {
        return mapSciencePackError(error, 'me');
      }
    },
  };
}

export const sciencePackHandlers = createSciencePackHandlers();
