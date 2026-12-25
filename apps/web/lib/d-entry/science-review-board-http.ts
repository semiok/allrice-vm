import {
  ScienceManifestTypeSchema,
  ScienceCitationRecheckInputSchema,
  ScienceCitationRecheckResultSchema,
  scienceReviewPackDisabledHeader,
  UuidSchema,
  type RequestContext,
  type StoragePort,
} from '@allrice/contracts';
import {
  AddScienceBundleAnnotationInputSchema,
  CreateScienceRevisionDraftInputSchema,
  DataAccessError,
  EmployeeWorkspaceAccessLost,
  IdentityError,
  ListScienceBundlesQuerySchema,
  MarkScienceAnnotationAddressedInputSchema,
  ScienceReviewBoardError,
  addScienceBundleAnnotation,
  bindDEntryAccountHttpPublication,
  createScienceRevisionDraft,
  listScienceBundles,
  markScienceBundleAnnotationAddressed,
  openScienceDraftPreview,
  openScienceRasterPreview,
  readScienceBundleSeries,
  reauthorizeScienceBoard,
  withQueuedDatabaseRead,
} from '@allrice/database';
import { apiProblem, isRequestValidationError } from '../api-error-response';
import { extractPgConcurrencyError } from '../execution/responses';
import { sameOriginBrowserWrite } from '../identity/request-origin';
import { cookies } from 'next/headers';
import { getRequestContext, sessionCookieName } from '../identity/session';
import { boundedRaster } from '../runtime/raster-preview';
import { getStorageAdapter } from '../storage/runtime';
import { workbenchFileHeaders } from '../workbench-files';
import {
  EmployeePanelAccessLost,
  withEmployeePanelAccessLoss,
} from './employee-panels-context';
import { readPanelResourceBytes } from './employee-panels-download';
import {
  DEntryWorkerProblem,
  DEntryWorkerTransportUnavailable,
  readDEntryWorkerJson,
  requestScienceCitationRecheck,
} from './native-worker';

export interface ScienceReviewBoardHttpDependencies {
  memberContext(request: Request): Promise<RequestContext | null>;
  listBundles: typeof listScienceBundles;
  openDraftPreview: typeof openScienceDraftPreview;
  openRasterPreview: typeof openScienceRasterPreview;
  storage(): Pick<StoragePort, 'get'>;
  readSeries: typeof readScienceBundleSeries;
  reauthorizeBoard: typeof reauthorizeScienceBoard;
  addAnnotation: typeof addScienceBundleAnnotation;
  markAnnotationAddressed: typeof markScienceBundleAnnotationAddressed;
  createRevisionDraft: typeof createScienceRevisionDraft;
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

function assertExpectedLoginAndOrgHeaders(
  request: Request,
  context: RequestContext,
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
}

function assertExpectedIdentityHeaders(
  request: Request,
  context: RequestContext,
  workspaceId: string,
) {
  assertExpectedLoginAndOrgHeaders(request, context);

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

/**
 * Error mapper enforcing D4.8 & playbook §3.5:
 *   1. Auth/access/domain errors ALWAYS take priority over wrapped PG SQLSTATE.
 *   2. Pack withdrawal retains its 403 and carries a science-only access marker.
 *   3. Member routes map PG concurrency errors (40P01/55P03/40001/23505) to
 *      503 + Retry-After: 1 (never 409) so contention cannot falsely kick users out.
 */
export function mapScienceReviewBoardError(error: unknown): Response {
  if (
    error instanceof EmployeePanelAccessLost ||
    error instanceof EmployeeWorkspaceAccessLost
  ) {
    const access =
      error instanceof EmployeeWorkspaceAccessLost
        ? new EmployeePanelAccessLost('workspace')
        : error;
    const status = access.code === 'not_found' ? 404 : 403;
    const response = apiProblem({
      status,
      code: status === 404 ? 'RESOURCE_NOT_FOUND' : 'AUTHORIZATION_DENIED',
      message:
        status === 404
          ? '请求的科研工作对象或员工范围不可访问。'
          : '当前登录身份或工作区范围已变化，请刷新页面。',
      retryable: false,
    });
    return applyHeaders(withEmployeePanelAccessLoss(response, access));
  }

  if (error instanceof IdentityError) {
    const isAuth = error.code === 'authentication_failed';
    const response = apiProblem({
      status: isAuth ? 401 : 403,
      code: isAuth ? 'AUTHENTICATION_REQUIRED' : 'AUTHORIZATION_DENIED',
      message: isAuth
        ? '登录已失效，请重新登录。'
        : '当前账号无权访问此科研评审板。',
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
          ? '员工实例或科研对象不存在。'
          : '当前账号无权执行此操作。';
    const response = apiProblem({ status, code, message, retryable: false });
    if (status === 404) {
      return applyHeaders(
        withEmployeePanelAccessLoss(
          response,
          new EmployeePanelAccessLost('employee', 'not_found'),
        ),
      );
    }
    return applyHeaders(response);
  }

  if (error instanceof ScienceReviewBoardError) {
    if (error.code === 'pack_not_enabled') {
      const response = apiProblem({
        status: 403,
        code: 'AUTHORIZATION_DENIED',
        message: '当前公司或员工未启用材料科研行业包，科研评审板已停用。',
        retryable: false,
      });
      response.headers.set(scienceReviewPackDisabledHeader, '1');
      return applyHeaders(
        withEmployeePanelAccessLoss(
          response,
          new EmployeePanelAccessLost('employee'),
        ),
      );
    }
    if (
      error.code === 'bundle_not_found' ||
      error.code === 'annotation_not_found'
    ) {
      return applyHeaders(
        apiProblem({
          status: 404,
          code: 'RESOURCE_NOT_FOUND',
          message:
            error.code === 'bundle_not_found'
              ? '未找到指定的科研工作对象版本。'
              : '未找到指定的科研图面批注，请刷新后重试。',
          retryable: false,
        }),
      );
    }
    const conflictMessages: Record<
      | 'checksum_mismatch'
      | 'annotation_conflict'
      | 'annotation_limit'
      | 'invalid_annotation_state',
      string
    > = {
      checksum_mismatch: '目标版本内容校验值不匹配，请刷新科研评审板后重试。',
      annotation_conflict: '批注记录与已保存内容冲突，请刷新后核对。',
      annotation_limit: '当前版本批注数量已达上限（100 条）。',
      invalid_annotation_state: '当前批注或目标版本状态不允许此操作。',
    };
    return applyHeaders(
      apiProblem({
        status: 409,
        code: 'CONFLICT',
        message: conflictMessages[error.code],
        retryable: false,
      }),
    );
  }

  if (error instanceof SyntaxError || isRequestValidationError(error)) {
    return applyHeaders(
      apiProblem({
        status: 400,
        code: 'VALIDATION_FAILED',
        message: '请求参数格式无效，请检查坐标与输入字段后重试。',
        retryable: false,
      }),
    );
  }

  const pg = extractPgConcurrencyError(error);
  if (pg) {
    console.warn(
      'Science review board route hit PostgreSQL concurrency error',
      {
        sqlState: pg.code,
        ...(pg.constraintName ? { constraintName: pg.constraintName } : {}),
        ...(pg.tableName ? { tableName: pg.tableName } : {}),
      },
    );
    return applyHeaders(
      apiProblem({
        status: 503,
        code: 'DEPENDENCY_UNAVAILABLE',
        message: '科研评审板数据正被并发更新，请稍后重试。',
        retryable: true,
      }),
      { 'Retry-After': '1' },
    );
  }

  const transientSqlState = extractTransientPgSqlState(error);
  if (transientSqlState) {
    console.warn(
      'Science review board route hit transient PostgreSQL unavailability',
      { sqlState: transientSqlState },
    );
    return applyHeaders(
      apiProblem({
        status: 503,
        code: 'DEPENDENCY_UNAVAILABLE',
        message: '科研评审板服务当前繁忙，请稍后重试。',
        retryable: true,
      }),
      { 'Retry-After': '1' },
    );
  }

  console.error('Unhandled science review board route error', {
    name: error instanceof Error ? error.name : typeof error,
  });
  return applyHeaders(
    apiProblem({
      status: 500,
      code: 'INTERNAL_ERROR',
      message: '科研评审板服务暂时不可用，请稍后重试。',
      retryable: true,
    }),
  );
}

function parseCursor(raw: string | null): unknown {
  if (!raw) return undefined;
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    throw new SyntaxError('Invalid cursor JSON');
  }
  return decoded;
}

/**
 * Factory strictly preserves the unmodified empty-default `dependencies = {}`
 * pattern so `scripts/row-lock-audit.test.ts` proves zero PG row locks on GET
 * paths without allowlist edits.
 */
export function createScienceReviewBoardHandlers(
  dependencies: Partial<ScienceReviewBoardHttpDependencies> = {},
) {
  return {
    async listBundles(
      request: Request,
      route: { params: Promise<{ panelEmployeeInstanceId: string }> },
    ): Promise<Response> {
      try {
        const context = await withQueuedDatabaseRead(request.signal, () =>
          dependencies.memberContext
            ? dependencies.memberContext(request)
            : getRequestContext(request, undefined, undefined, true),
        );
        if (!context || context.actor.type !== 'user')
          throw new DataAccessError('authentication_required');

        const { panelEmployeeInstanceId } = await route.params;
        const employeeInstanceId = UuidSchema.parse(
          panelEmployeeInstanceId,
        ).toLowerCase();
        const searchParams = new URL(request.url).searchParams;
        const workspaceId = UuidSchema.parse(
          searchParams.get('workspaceId') ?? context.workspaceId,
        ).toLowerCase();

        assertExpectedIdentityHeaders(request, context, workspaceId);
        assertWorkspaceAuthorized(context, workspaceId);

        const threadIdParam = searchParams.get('threadId');
        const manifestTypeParam = searchParams.get('manifestType');
        const limitParam = searchParams.get('limit');
        const query = ListScienceBundlesQuerySchema.parse({
          workspaceId,
          ...(threadIdParam ? { threadId: threadIdParam } : {}),
          ...(manifestTypeParam
            ? {
                manifestType:
                  ScienceManifestTypeSchema.parse(manifestTypeParam),
              }
            : {}),
          ...(limitParam !== null && limitParam.trim() !== ''
            ? { limit: Number(limitParam) }
            : {}),
          ...(searchParams.has('cursor')
            ? { cursor: parseCursor(searchParams.get('cursor')) }
            : {}),
          ...(searchParams.has('draftCursor')
            ? { draftCursor: parseCursor(searchParams.get('draftCursor')) }
            : {}),
          ...(searchParams.has('partition')
            ? { partition: searchParams.get('partition') }
            : {}),
          ...(searchParams.has('requestId')
            ? { requestId: searchParams.get('requestId') }
            : {}),
        });

        const result = await withQueuedDatabaseRead(request.signal, () =>
          dependencies.listBundles
            ? dependencies.listBundles(context, employeeInstanceId, query)
            : listScienceBundles(context, employeeInstanceId, query),
        );
        const canWrite = await (
          dependencies.reauthorizeBoard ?? reauthorizeScienceBoard
        )(
          context,
          {
            workspaceId,
            employeeInstanceId,
            requireRelease: Boolean(query.requestId),
            versionIds: result.bundles.map(
              ({ latestVersionId }) => latestVersionId,
            ),
            receiptIds: result.draftReceipts.map(({ receiptId }) => receiptId),
          },
          request.signal,
        );
        return applyHeaders(Response.json({ ...result, canWrite }));
      } catch (error) {
        return mapScienceReviewBoardError(error);
      }
    },

    async previewRaster(
      request: Request,
      route: {
        params: Promise<{ panelEmployeeInstanceId: string; objectId: string }>;
      },
    ): Promise<Response> {
      try {
        const context = await withQueuedDatabaseRead(request.signal, () =>
          dependencies.memberContext
            ? dependencies.memberContext(request)
            : getRequestContext(request, undefined, undefined, true),
        );
        if (!context || context.actor.type !== 'user')
          throw new DataAccessError('authentication_required');
        const { panelEmployeeInstanceId, objectId } = await route.params;
        const employeeInstanceId = UuidSchema.parse(
          panelEmployeeInstanceId,
        ).toLowerCase();
        const workspaceId = UuidSchema.parse(
          new URL(request.url).searchParams.get('workspaceId'),
        ).toLowerCase();
        assertExpectedIdentityHeaders(request, context, workspaceId);
        assertWorkspaceAuthorized(context, workspaceId);
        const preview = await (
          dependencies.openRasterPreview ?? openScienceRasterPreview
        )(
          context,
          { workspaceId, employeeInstanceId, objectId },
          (dependencies.storage ?? getStorageAdapter)(),
          request.signal,
        );
        const bytes = await readPanelResourceBytes(
          preview,
          preview.maximum,
          request.signal,
        );
        if (!boundedRaster(bytes, preview.mediaType, 'science'))
          return applyHeaders(
            apiProblem({
              status: 422,
              code: 'VALIDATION_FAILED',
              message: '此静态图当前无法预览。',
            }),
          );
        await preview.reauthorize(request.signal);
        request.signal.throwIfAborted();
        return applyHeaders(
          new Response(bytes, {
            headers: {
              'Content-Type': preview.mediaType,
              'Content-Length': String(bytes.byteLength),
            },
          }),
        );
      } catch (error) {
        const response = mapScienceReviewBoardError(error);
        if (
          error instanceof ScienceReviewBoardError &&
          error.code === 'bundle_not_found'
        )
          response.headers.set('x-allrice-panel-access-loss', 'item');
        return response;
      }
    },

    async previewDraft(
      request: Request,
      route: {
        params: Promise<{ panelEmployeeInstanceId: string; receiptId: string }>;
      },
    ): Promise<Response> {
      try {
        const context = await withQueuedDatabaseRead(request.signal, () =>
          dependencies.memberContext
            ? dependencies.memberContext(request)
            : getRequestContext(request, undefined, undefined, true),
        );
        if (!context || context.actor.type !== 'user')
          throw new DataAccessError('authentication_required');

        const { panelEmployeeInstanceId, receiptId } = await route.params;
        const employeeInstanceId = UuidSchema.parse(
          panelEmployeeInstanceId,
        ).toLowerCase();
        const query = new URL(request.url).searchParams;
        const workspaceId = UuidSchema.parse(
          query.get('workspaceId'),
        ).toLowerCase();
        assertExpectedIdentityHeaders(request, context, workspaceId);
        assertWorkspaceAuthorized(context, workspaceId);
        const expectedEmployee = request.headers.get(
          'x-allrice-expected-employee-id',
        );
        if (
          expectedEmployee !== null &&
          expectedEmployee.toLowerCase() !== employeeInstanceId
        )
          throw new EmployeePanelAccessLost('employee');
        if (request.headers.has('range'))
          throw new SyntaxError('Candidate previews require a complete file');

        const preview = await (
          dependencies.openDraftPreview ?? openScienceDraftPreview
        )(
          context,
          {
            workspaceId,
            employeeInstanceId,
            threadId: query.get('threadId'),
            receiptId,
            candidateDigest: request.headers.get('x-allrice-candidate-digest'),
          },
          {
            get: (object) =>
              (dependencies.storage ?? getStorageAdapter)().get(object),
          },
          request.signal,
        );
        const bytes = await readPanelResourceBytes(
          preview,
          preview.maximum,
          request.signal,
        );
        const image = preview.mediaType === 'image/png';
        if (image) {
          if (!boundedRaster(bytes, 'image/png', 'science'))
            throw new ScienceReviewBoardError('bundle_not_found');
        } else {
          try {
            new TextDecoder('utf-8', { fatal: true }).decode(bytes);
          } catch {
            throw new ScienceReviewBoardError('bundle_not_found');
          }
        }
        await preview.reauthorize(request.signal);
        request.signal.throwIfAborted();
        return applyHeaders(
          new Response(bytes, {
            headers: {
              'Content-Type': image ? 'image/png' : 'text/plain; charset=utf-8',
              'Content-Length': String(bytes.byteLength),
            },
          }),
        );
      } catch (error) {
        const failure = mapScienceReviewBoardError(error);
        failure.headers.delete('content-type');
        return new Response(null, {
          status: failure.status,
          headers: failure.headers,
        });
      }
    },

    async readBundleSeries(
      request: Request,
      route: {
        params: Promise<{ panelEmployeeInstanceId: string; bundleId: string }>;
      },
    ): Promise<Response> {
      try {
        const context = await withQueuedDatabaseRead(request.signal, () =>
          dependencies.memberContext
            ? dependencies.memberContext(request)
            : getRequestContext(request, undefined, undefined, true),
        );
        if (!context || context.actor.type !== 'user')
          throw new DataAccessError('authentication_required');

        const { panelEmployeeInstanceId, bundleId } = await route.params;
        const employeeInstanceId = UuidSchema.parse(
          panelEmployeeInstanceId,
        ).toLowerCase();
        const seriesId = UuidSchema.parse(bundleId).toLowerCase();
        const searchParams = new URL(request.url).searchParams;
        const workspaceId = UuidSchema.parse(
          searchParams.get('workspaceId') ?? context.workspaceId,
        ).toLowerCase();
        const thread = searchParams.get('threadId');
        const version = searchParams.get('versionId');
        const options = {
          workspaceId,
          ...(thread && { threadId: UuidSchema.parse(thread).toLowerCase() }),
          ...(version && {
            versionId: UuidSchema.parse(version).toLowerCase(),
          }),
        };
        assertExpectedIdentityHeaders(request, context, workspaceId);
        assertWorkspaceAuthorized(context, workspaceId);

        const result = await withQueuedDatabaseRead(request.signal, () =>
          (dependencies.readSeries ?? readScienceBundleSeries)(
            context,
            employeeInstanceId,
            seriesId,
            options,
          ),
        );
        const canWrite = await (
          dependencies.reauthorizeBoard ?? reauthorizeScienceBoard
        )(
          context,
          {
            workspaceId,
            employeeInstanceId,
            versionIds: result.versions.map(({ versionId }) => versionId),
          },
          request.signal,
        );
        return applyHeaders(Response.json({ ...result, canWrite }));
      } catch (error) {
        return mapScienceReviewBoardError(error);
      }
    },

    async recheckCitations(
      request: Request,
      route: {
        params: Promise<{ panelEmployeeInstanceId: string; bundleId: string }>;
      },
    ): Promise<Response> {
      try {
        if (!sameOriginBrowserWrite(request))
          throw new DataAccessError('authorization_denied');
        const context = await getRequestContext(
          request,
          undefined,
          undefined,
          true,
        );
        const token = (await cookies()).get(sessionCookieName())?.value;
        if (!token || !context?.sessionId || context.actor.type !== 'user')
          throw new DataAccessError('authentication_required');
        assertExpectedLoginAndOrgHeaders(request, context);
        const { panelEmployeeInstanceId, bundleId } = await route.params;
        const body = ScienceCitationRecheckInputSchema.omit({
          employeeInstanceId: true,
          seriesId: true,
        }).parse(await readBoundedJson(request, 65_536));
        const employeeInstanceId = UuidSchema.parse(
          panelEmployeeInstanceId,
        ).toLowerCase();
        assertExpectedIdentityHeaders(request, context, body.workspaceId);
        assertWorkspaceAuthorized(context, body.workspaceId);
        const seriesId = UuidSchema.parse(bundleId).toLowerCase();
        const value = await readDEntryWorkerJson(
          await requestScienceCitationRecheck(
            { token, context, signal: request.signal },
            {
              ...body,
              employeeInstanceId,
              seriesId,
            },
          ),
          ScienceCitationRecheckResultSchema.parse,
        );
        const checked = new Map(
          value.items.map(({ entryIndex, doi }) => [entryIndex, doi]),
        );
        if (
          value.organizationId !== context.organizationId ||
          value.viewerId !== context.actor.id ||
          value.workspaceId !== body.workspaceId ||
          value.employeeInstanceId !== employeeInstanceId ||
          value.seriesId !== seriesId ||
          value.versionId !== body.versionId ||
          value.receiptId !== body.receiptId ||
          checked.size !== value.items.length ||
          checked.size !== body.entries.length ||
          !body.entries.every(
            ({ entryIndex, doi }) => checked.get(entryIndex) === doi,
          )
        )
          throw new DataAccessError('authorization_denied');
        await (dependencies.reauthorizeBoard ?? reauthorizeScienceBoard)(
          context,
          {
            workspaceId: body.workspaceId,
            employeeInstanceId,
            versionIds: [body.versionId],
            requireRelease: true,
          },
          request.signal,
        );
        request.signal.throwIfAborted();
        bindDEntryAccountHttpPublication({
          organizationId: context.organizationId,
          personId: context.actor.id,
          workspaceId: body.workspaceId,
          loginSessionId: context.sessionId,
          sources: [],
          scienceCitation: {
            employeeInstanceId,
            versionId: body.versionId,
            receiptId: body.receiptId,
          },
        });
        return applyHeaders(Response.json(value), {
          'cache-control': 'private, no-store, no-transform',
        });
      } catch (error) {
        if (
          (error instanceof DEntryWorkerProblem && error.status === 404) ||
          (error instanceof ScienceReviewBoardError &&
            error.code === 'bundle_not_found')
        ) {
          const response = mapScienceReviewBoardError(
            new ScienceReviewBoardError('bundle_not_found'),
          );
          response.headers.set('x-allrice-panel-access-loss', 'item');
          return response;
        }
        if (
          error instanceof DEntryWorkerTransportUnavailable ||
          (error instanceof DEntryWorkerProblem && error.status >= 500)
        )
          return applyHeaders(
            apiProblem({
              status: 503,
              code: 'DEPENDENCY_UNAVAILABLE',
              message: 'DOI 核验服务暂时不可用，请稍后重试。',
              retryable: true,
            }),
          );
        if (error instanceof DEntryWorkerProblem) {
          if (error.status === 401)
            return mapScienceReviewBoardError(
              new DataAccessError('authentication_required'),
            );
          if (error.status === 403)
            return mapScienceReviewBoardError(
              new DataAccessError('authorization_denied'),
            );
        }
        return mapScienceReviewBoardError(error);
      }
    },

    async postAnnotation(
      request: Request,
      route: {
        params: Promise<{ panelEmployeeInstanceId: string; bundleId: string }>;
      },
    ): Promise<Response> {
      try {
        if (!sameOriginBrowserWrite(request))
          throw new DataAccessError('authorization_denied');
        const context = dependencies.memberContext
          ? await dependencies.memberContext(request)
          : await getRequestContext(request, undefined, undefined, true);
        if (!context || context.actor.type !== 'user')
          throw new DataAccessError('authentication_required');
        assertExpectedLoginAndOrgHeaders(request, context);

        const { panelEmployeeInstanceId, bundleId } = await route.params;
        const employeeInstanceId = UuidSchema.parse(
          panelEmployeeInstanceId,
        ).toLowerCase();
        const versionId = UuidSchema.parse(bundleId).toLowerCase();
        const body = AddScienceBundleAnnotationInputSchema.parse(
          await readBoundedJson(request),
        );

        assertExpectedIdentityHeaders(request, context, body.workspaceId);
        assertWorkspaceAuthorized(context, body.workspaceId);

        const result = dependencies.addAnnotation
          ? await dependencies.addAnnotation(
              context,
              employeeInstanceId,
              versionId,
              body,
            )
          : await addScienceBundleAnnotation(
              context,
              employeeInstanceId,
              versionId,
              body,
            );
        return applyHeaders(
          Response.json(result, {
            status: result.idempotentReplay ? 200 : 201,
          }),
        );
      } catch (error) {
        return mapScienceReviewBoardError(error);
      }
    },

    async patchAnnotation(
      request: Request,
      route: {
        params: Promise<{ panelEmployeeInstanceId: string; bundleId: string }>;
      },
    ): Promise<Response> {
      try {
        if (!sameOriginBrowserWrite(request))
          throw new DataAccessError('authorization_denied');
        const context = dependencies.memberContext
          ? await dependencies.memberContext(request)
          : await getRequestContext(request, undefined, undefined, true);
        if (!context || context.actor.type !== 'user')
          throw new DataAccessError('authentication_required');
        assertExpectedLoginAndOrgHeaders(request, context);

        const { panelEmployeeInstanceId, bundleId } = await route.params;
        const employeeInstanceId = UuidSchema.parse(
          panelEmployeeInstanceId,
        ).toLowerCase();
        const versionId = UuidSchema.parse(bundleId).toLowerCase();
        const body = MarkScienceAnnotationAddressedInputSchema.parse(
          await readBoundedJson(request),
        );

        assertExpectedIdentityHeaders(request, context, body.workspaceId);
        assertWorkspaceAuthorized(context, body.workspaceId);

        const result = dependencies.markAnnotationAddressed
          ? await dependencies.markAnnotationAddressed(
              context,
              employeeInstanceId,
              versionId,
              body,
            )
          : await markScienceBundleAnnotationAddressed(
              context,
              employeeInstanceId,
              versionId,
              body,
            );
        return applyHeaders(Response.json(result));
      } catch (error) {
        return mapScienceReviewBoardError(error);
      }
    },

    async postRevisionDraft(
      request: Request,
      route: {
        params: Promise<{ panelEmployeeInstanceId: string; bundleId: string }>;
      },
    ): Promise<Response> {
      try {
        if (!sameOriginBrowserWrite(request))
          throw new DataAccessError('authorization_denied');
        const context = dependencies.memberContext
          ? await dependencies.memberContext(request)
          : await getRequestContext(request, undefined, undefined, true);
        if (!context || context.actor.type !== 'user')
          throw new DataAccessError('authentication_required');
        assertExpectedLoginAndOrgHeaders(request, context);

        const { panelEmployeeInstanceId, bundleId } = await route.params;
        const employeeInstanceId = UuidSchema.parse(
          panelEmployeeInstanceId,
        ).toLowerCase();
        const versionId = UuidSchema.parse(bundleId).toLowerCase();
        const body = CreateScienceRevisionDraftInputSchema.parse(
          await readBoundedJson(request),
        );

        assertExpectedIdentityHeaders(request, context, body.workspaceId);
        assertWorkspaceAuthorized(context, body.workspaceId);

        const result = dependencies.createRevisionDraft
          ? await dependencies.createRevisionDraft(
              context,
              employeeInstanceId,
              versionId,
              body,
            )
          : await createScienceRevisionDraft(
              context,
              employeeInstanceId,
              versionId,
              body,
            );
        return applyHeaders(Response.json(result));
      } catch (error) {
        return mapScienceReviewBoardError(error);
      }
    },
  };
}
