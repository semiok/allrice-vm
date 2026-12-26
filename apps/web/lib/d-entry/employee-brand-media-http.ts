import { accountDisabledCode } from '@allrice/contracts';
import { accountDisabledProblem } from '../api-problem';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { NextRequest } from 'next/server';
import {
  AddEmployeeModuleInputSchema,
  BrandMediaAiActionSchema,
  BrandMediaAiRunSchema,
  BrandMediaAiTicketSchema,
  BrandMediaExportInputSchema,
  BrandMediaReadInputSchema,
  BrandMediaWorkspaceBootstrapInputSchema,
  BrandMediaWorkspaceCommandSchema,
  DEntrySelectionInputSchema,
  brandMediaRelease,
  brandMediaPluginPublished,
  sameDEntryIdentity,
  SetEmployeeModuleEnabledInputSchema,
  UuidSchema,
  WorkbenchFileUploadSchema,
  type RequestContext,
} from '@allrice/contracts';
import {
  accountInjectedRelayHeader,
  accountPublicationStatusHeader,
  BrandContentError,
  bindDEntryAccountHttpPublication,
  addEmployeeInstanceModule,
  cancelBrandMediaAiRun,
  commandBrandMediaUser,
  DataAccessError,
  EmployeeInstanceError,
  EmployeeModuleError,
  exportBrandMediaArticle,
  hasDEntryAccountHttpPublication,
  IdentityError,
  isPlatformAdmin,
  listBrandContentBrands,
  listEmployeeInstanceModules,
  observeAccountRead,
  projectBrandMediaWorkspaceContext,
  readBrandMedia,
  readBrandMediaAiRuns,
  readBrandMediaAiForPublication,
  readDEntryBrandMediaContextForPublication,
  readDEntryBrandMediaForPublication,
  type DEntryBrandMediaAccess,
  ReferenceLibraryError,
  requireDEntryBrandMediaReadAccess,
  requireDEntryBrandMediaWriteAccess,
  requireDEntryNativeIdentity,
  setEmployeeInstanceModuleEnabled,
  uploadWorkbenchFile,
  watchDEntryNativeAuthority,
  WorkbenchFileError,
  throwBrandMediaSourceError,
} from '@allrice/database';
import { apiProblem } from '../api-error-response';
import { brandMediaErrorResponse } from '../brand-media/responses';
import { pgConcurrencyErrorResponse } from '../execution/responses';
import { getStorageAdapter } from '../storage/runtime';
import { workbenchFileError, workbenchFileHeaders } from '../workbench-files';
import {
  employeePanelsDependencies,
  qualifyEmployeePanel,
  requireEmployeePanelsContext,
  withEmployeePanelAccessLoss,
  withEmployeePanelWriteCheck,
} from './employee-panels-context';
import { getRequestContext, sessionCookieName } from '../identity/session';
import { browserAccountPublication } from './brand-media-portal';
import { bindBrowserReply, renewedDocument } from './account-workbench-http';
import { sameOriginBrowserWrite } from '../identity/request-origin';
import {
  DEntryWorkerProblem,
  accountRenewal,
  readDEntryWorkerJson,
  requestAccountWorkbench,
} from './native-worker';
import { DEntryDependencyUnavailable } from './release-policy';
import { dEntryErrorResponse, identityDenialResponse } from './responses';
import type { PanelRoute } from './employee-panels-http';

const bindingRevisionHeader = 'x-allrice-module-binding-revision';
const bindingRevisionSchema = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(z.number().int().positive());
const brandMediaUpload = WorkbenchFileUploadSchema.omit({ workspaceId: true });

// Workspace, employee and thread selectors go through the current server
// principal. The revision header is a precondition for the business binding.
async function brandMediaRequest(
  request: Request,
  { params }: PanelRoute,
  write: boolean,
) {
  const { panelEmployeeInstanceId } = await params;
  const scope = await requireEmployeePanelsContext(
    request,
    panelEmployeeInstanceId,
    write,
  );
  if (!write) requirePublishedBrandMedia();
  const expectedLogin = request.headers.get('x-allrice-expected-session-id');
  if (
    !scope.selection.threadId ||
    !request.headers.get('x-allrice-expected-viewer-id') ||
    (expectedLogin !== null && expectedLogin !== scope.context.sessionId)
  )
    throw new DataAccessError('authorization_denied');
  const bindingRevision = bindingRevisionSchema.parse(
    request.headers.get(bindingRevisionHeader),
  );
  const employeeRevision = bindingRevisionSchema.parse(
    request.headers.get('x-allrice-employee-revision'),
  );
  const employeeVersionId = UuidSchema.parse(
    request.headers.get('x-allrice-employee-version-id'),
  );
  const target = {
    workspaceId: scope.selection.workspaceId,
    instanceId: scope.selection.employeeInstanceId,
  };
  async function current(signal = request.signal) {
    const { context, identity } = await scope.current(signal);
    const live = await requireDEntryNativeIdentity(context, scope.selection);
    if (
      !sameDEntryIdentity(identity, live) ||
      identity.employeeRevision !== employeeRevision ||
      identity.employeeVersionId !== employeeVersionId
    )
      throw new DataAccessError('authorization_denied');
    signal.throwIfAborted();
    return {
      context,
      access: { identity, bindingRevision, signal },
    };
  }
  async function assertBinding(signal: AbortSignal) {
    const { modules } = await listEmployeeInstanceModules(
      scope.context,
      target,
    );
    signal.throwIfAborted();
    const entry = modules.find(
      ({ descriptor }) => descriptor.id === brandMediaRelease.moduleId,
    );
    if (!entry?.enabled || !entry.binding)
      throw new EmployeeModuleError('module_unavailable');
    if (entry.binding.revision !== bindingRevision)
      throw new EmployeeModuleError('module_version_conflict');
  }
  return { scope, target, current, assertBinding, expectedLogin };
}

/** The custom HTTP writer calls the reader in its publication transaction.
 * The placeholder body carries no private data. */
export async function readBrandMediaPanelJson(
  request: Request,
  context: RequestContext,
  access: DEntryBrandMediaAccess,
  readCurrent: (
    tx: Parameters<typeof readDEntryBrandMediaForPublication>[0],
    current: DEntryBrandMediaAccess,
  ) => Promise<{ data: unknown; assertCurrent?: () => void }>,
  readDirect: () => Promise<unknown>,
) {
  if (!hasDEntryAccountHttpPublication()) {
    const data = await readDirect();
    access.signal.throwIfAborted();
    return Response.json(data, { headers: workbenchFileHeaders });
  }
  if (!context.sessionId) throw new DataAccessError('authentication_required');
  const { workspaceId, organizationId, personId } = access.identity;
  const { portalExpiresAt } = browserAccountPublication(
    request,
    context,
    workspaceId,
  );
  bindDEntryAccountHttpPublication({
    workspaceId,
    organizationId,
    personId,
    loginSessionId: context.sessionId,
    portalExpiresAt,
    sources: [],
    brandMediaPanel: {
      async read(tx, signal) {
        const result = await readCurrent(tx, { ...access, signal }).catch(
          throwBrandMediaSourceError,
        );
        return {
          body: JSON.stringify(result.data),
          assertCurrent: result.assertCurrent,
        };
      },
      async error(cause) {
        const response =
          pgConcurrencyErrorResponse(cause, { lockUnavailable: true }) ??
          (cause instanceof DOMException && cause.name === 'TimeoutError'
            ? apiProblem({
                status: 503,
                code: 'DEPENDENCY_UNAVAILABLE',
                message: '品牌自媒体暂未能确认本次结果，请刷新后核对。',
                retryable: true,
              })
            : errorResponse(cause));
        for (const [header, value] of Object.entries(workbenchFileHeaders))
          response.headers.set(header, value);
        const { status } = response;
        if (status === 503) response.headers.set('retry-after', '1');
        return {
          status,
          headers: Object.fromEntries(response.headers),
          body: status === 401 || status === 403 ? null : await response.text(),
        };
      },
    },
  });
  return Response.json(null, {
    headers: {
      ...workbenchFileHeaders,
      'cache-control': 'private, no-store, no-transform',
    },
  });
}

function requirePublishedBrandMedia() {
  if (!brandMediaPluginPublished)
    throw new EmployeeModuleError('module_unavailable');
}

function errorResponse(error: unknown) {
  if (error instanceof IdentityError && error.code === 'account_disabled')
    return accountDisabledProblem(error.loginSessionId);
  const response =
    error instanceof ReferenceLibraryError ||
    error instanceof WorkbenchFileError
      ? workbenchFileError(error)
      : brandMediaErrorResponse(error);
  for (const [header, value] of Object.entries(workbenchFileHeaders))
    response.headers.set(header, value);
  return response;
}

function workerProblem(error: DEntryWorkerProblem) {
  return Response.json(error.problem, {
    headers: workbenchFileHeaders,
    status: error.status === 404 ? 403 : error.status,
  });
}

export async function employeeBrandMediaAi(
  request: Request,
  route: PanelRoute,
) {
  try {
    const write = request.method === 'POST';
    const { current, assertBinding, expectedLogin } = await brandMediaRequest(
      request,
      route,
      write,
    );
    const { context, access } = await current();
    if (!write) {
      const query = new URL(request.url).searchParams;
      const articleId = query.get('articleId');
      const before = query.get('before');
      const history = articleId
        ? {
            articleId: UuidSchema.parse(articleId),
            ...(before && { before: UuidSchema.parse(before) }),
            receipts: query.get('receipt') === 'article',
          }
        : undefined;
      return await readBrandMediaPanelJson(
        request,
        context,
        access,
        (tx, current) =>
          readBrandMediaAiForPublication(tx, context, current, history),
        () => readBrandMediaAiRuns(context, access, history),
      );
    }
    if (!expectedLogin || expectedLogin !== context.sessionId)
      throw new DataAccessError('authorization_denied');
    const action = BrandMediaAiActionSchema.parse(await request.json());
    if (action.action === 'cancel') {
      const result = await cancelBrandMediaAiRun(context, access, action.id);
      return await readBrandMediaPanelJson(
        request,
        context,
        access,
        (tx, current) =>
          readBrandMediaAiForPublication(
            tx,
            context,
            current,
            undefined,
            action.id,
          ),
        async () => result,
      );
    }
    requirePublishedBrandMedia();
    const token = new NextRequest(request.url, {
      headers: request.headers,
    }).cookies.get(sessionCookieName())?.value;
    if (!token) throw new DataAccessError('authentication_required');
    const ticket = BrandMediaAiTicketSchema.parse({
      identity: access.identity,
      bindingRevision: access.bindingRevision,
      input: action.input,
    });
    const upstream = await requestAccountWorkbench(
      { context, token, signal: request.signal },
      'brand-media-ai',
      { ticket },
    );
    const run = await readDEntryWorkerJson(
      upstream,
      BrandMediaAiRunSchema.parse,
    );
    await current();
    await assertBinding(request.signal);
    request.signal.throwIfAborted();
    return await readBrandMediaPanelJson(
      request,
      context,
      access,
      (tx, selected) =>
        readBrandMediaAiForPublication(
          tx,
          context,
          selected,
          undefined,
          run.id,
        ),
      async () => run,
    );
  } catch (error) {
    if (error instanceof DEntryWorkerProblem) return workerProblem(error);
    return errorResponse(error);
  }
}

function withTarget(
  fields: Record<string, unknown>,
  target: { workspaceId: string; instanceId: string },
) {
  if ('workspaceId' in fields || 'instanceId' in fields)
    throw new DataAccessError('authorization_denied');
  return { ...fields, ...target };
}

function hasLostBrandMediaAuthority(error: unknown) {
  return (
    error instanceof EmployeeModuleError ||
    (error instanceof IdentityError &&
      (error.code === 'authorization_denied' ||
        error.code === 'account_disabled' ||
        error.code === 'tenant_context_invalid')) ||
    (error instanceof EmployeeInstanceError &&
      error.code === 'instance_archived') ||
    (error instanceof BrandContentError && error.code === 'authority_denied') ||
    (error instanceof DataAccessError &&
      (error.code === 'authorization_denied' ||
        error.code === 'authentication_required'))
  );
}

/** Binding metadata uses employee panel authority. Workspace operations still
 * require the live selection and binding revision. */
export async function addEmployeeBrandMediaModule(
  request: Request,
  { params }: PanelRoute,
) {
  try {
    const { panelEmployeeInstanceId } = await params;
    const scope = await requireEmployeePanelsContext(
      request,
      panelEmployeeInstanceId,
      true,
      employeePanelsDependencies,
      { recheck: 'caller' },
    );
    if (!request.headers.get('x-allrice-expected-viewer-id'))
      throw new DataAccessError('authorization_denied');
    const input = z
      .union([
        AddEmployeeModuleInputSchema,
        SetEmployeeModuleEnabledInputSchema,
      ])
      .parse(await request.json());
    if (
      input.instanceId !== scope.selection.employeeInstanceId ||
      input.workspaceId !== scope.selection.workspaceId
    )
      throw new DataAccessError('authorization_denied');
    const { context, identity } = await scope.current();
    if (!brandMediaPluginPublished && (!('enabled' in input) || input.enabled))
      throw new EmployeeModuleError('module_unavailable');
    const access = { identity, signal: request.signal };
    const db = withEmployeePanelWriteCheck(scope.assertPortalCredential);
    const result = await qualifyEmployeePanel(
      () =>
        'enabled' in input
          ? setEmployeeInstanceModuleEnabled(context, input, access, db)
          : addEmployeeInstanceModule(context, input, db, access),
      context,
    );
    scope.assertPortalCredential();
    return Response.json(result, { headers: workbenchFileHeaders });
  } catch (error) {
    return withEmployeePanelAccessLoss(errorResponse(error), error);
  }
}

export async function readEmployeeBrandMedia(
  request: Request,
  route: PanelRoute,
) {
  try {
    const { target, current } = await brandMediaRequest(request, route, false);
    const query = new URL(request.url).searchParams;
    query.delete('workspaceId');
    query.delete('threadId');
    const { cursor, ...fields } = Object.fromEntries(query);
    const input = BrandMediaReadInputSchema.parse(
      withTarget(
        {
          ...fields,
          ...(cursor === undefined ? {} : { cursor: JSON.parse(cursor) }),
        },
        target,
      ),
    );
    const { context, access } = await current();
    return await readBrandMediaPanelJson(
      request,
      context,
      access,
      (tx, current) =>
        readDEntryBrandMediaForPublication(tx, context, input, current),
      () => readBrandMedia(context, input, undefined, access),
    );
  } catch (error) {
    return errorResponse(error);
  }
}

export async function readEmployeeBrandMediaContext(
  request: Request,
  route: PanelRoute,
) {
  try {
    const { target, current } = await brandMediaRequest(request, route, false);
    const { context, access } = await current();
    return await readBrandMediaPanelJson(
      request,
      context,
      access,
      (tx, current) =>
        readDEntryBrandMediaContextForPublication(tx, context, current),
      async () =>
        projectBrandMediaWorkspaceContext(
          await listBrandContentBrands(context, target, {
            requireSnapshotAccess: (tx) =>
              requireDEntryBrandMediaReadAccess(context, target, access, tx),
          }),
        ),
    );
  } catch (error) {
    return errorResponse(error);
  }
}

async function bootstrapEmployeeBrandMedia(
  request: Request,
  route: PanelRoute,
  query: URLSearchParams,
) {
  try {
    if (!sameOriginBrowserWrite(request))
      throw new DataAccessError('authorization_denied');
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(4500)]);
    const context = await observeAccountRead(signal, () =>
      getRequestContext(request, undefined, undefined, true),
    );
    const token = new NextRequest(request.url, {
      headers: request.headers,
    }).cookies.get(sessionCookieName())?.value;
    if (
      !context ||
      !context.sessionId ||
      !token ||
      request.headers.get('x-allrice-expected-session-id')?.toLowerCase() !==
        context.sessionId
    )
      throw new DataAccessError('authentication_required');
    const { panelEmployeeInstanceId } = await route.params;
    const selection = DEntrySelectionInputSchema.parse({
      workspaceId: query.get('workspaceId') ?? context.workspaceId,
      employeeInstanceId: panelEmployeeInstanceId,
      ...(query.has('threadId') ? { threadId: query.get('threadId') } : {}),
    });
    if (
      context.actor.type !== 'user' ||
      request.headers.get('x-allrice-expected-viewer-id')?.toLowerCase() !==
        context.actor.id ||
      (context.workspaceId && context.workspaceId !== selection.workspaceId)
    )
      throw new DataAccessError('authorization_denied');
    requirePublishedBrandMedia();
    const publication = browserAccountPublication(
      request,
      context,
      selection.workspaceId,
    );
    const fields = BrandMediaWorkspaceBootstrapInputSchema.parse(
      await observeAccountRead(signal, () => request.json()),
    );
    const upstream = await requestAccountWorkbench(
      {
        context,
        token,
        signal,
        ...(hasDEntryAccountHttpPublication() && { publication }),
      },
      'brand-media-bootstrap',
      {
        ...fields,
        selection,
        portalExpiresAt: publication.portalExpiresAt,
      },
    );
    signal.throwIfAborted();
    const renewal = accountRenewal(upstream);
    const problem = z
      .enum(['403', '409'])
      .nullable()
      .parse(upstream.headers.get(accountPublicationStatusHeader));
    if (renewal) {
      if (problem) throw new DataAccessError('authorization_denied');
      const reply = await renewedDocument(
        request,
        upstream,
        { context },
        {
          accountId: fields.accountId,
          workspaceId: selection.workspaceId,
        },
      );
      for (const [header, value] of Object.entries(workbenchFileHeaders))
        reply.headers.set(header, value);
      return reply;
    }
    if (upstream.ok) {
      const receipt = bindBrowserReply(
        request,
        upstream,
        { context },
        {
          workspaceId: selection.workspaceId,
          accountId: fields.accountId,
        },
      );
      const view = receipt?.brandMedia;
      const navigation = receipt?.navigation;
      // Only the private Worker can identify a response from an injected
      // relay. Requests owned by the final HTTP writer always need a receipt.
      const injectedRelay =
        !receipt &&
        upstream.ok &&
        !problem &&
        !hasDEntryAccountHttpPublication() &&
        upstream.headers.get(accountInjectedRelayHeader) === '1';
      if (
        !injectedRelay &&
        (!receipt ||
          navigation?.accountId !== fields.accountId ||
          navigation.connectionId !== fields.navigation.connectionId ||
          navigation.sequence !== fields.navigation.sequence ||
          (problem
            ? Boolean(view) ||
              !receipt.sources.some(
                (source) =>
                  source.employeeInstanceId === selection.employeeInstanceId &&
                  source.threadId !== undefined &&
                  source.nativeSessionId !== undefined &&
                  (selection.threadId === undefined ||
                    source.threadId === selection.threadId),
              )
            : !view ||
              view.root.employeeInstanceId !== selection.employeeInstanceId ||
              (selection.threadId !== undefined &&
                view.root.threadId !== selection.threadId) ||
              view.calendar.month !== fields.calendar.month ||
              view.calendar.timezone !== fields.calendar.timezone))
      ) {
        await upstream.body?.cancel();
        throw new DataAccessError('authorization_denied');
      }
    }
    return new Response(upstream.body, {
      status: problem ? Number(problem) : upstream.status,
      headers: {
        ...workbenchFileHeaders,
        'content-type': 'application/json',
      },
    });
  } catch (error) {
    const denied = identityDenialResponse(
      error,
      request.headers.get('x-allrice-expected-session-id')?.toLowerCase() ??
        null,
      410,
    );
    if (denied) return denied;
    if (error instanceof DEntryWorkerProblem) {
      if (error.status === 403 || error.status === 409)
        return errorResponse(new DataAccessError('authorization_denied'));
      return workerProblem(error);
    }
    const failure =
      error instanceof DOMException && error.name === 'TimeoutError'
        ? new DEntryDependencyUnavailable('native-route', { cause: error })
        : error;
    if (failure instanceof DEntryDependencyUnavailable) {
      const response = dEntryErrorResponse(failure);
      for (const [header, value] of Object.entries(workbenchFileHeaders))
        response.headers.set(header, value);
      return response;
    }
    return errorResponse(failure);
  }
}

export async function commandEmployeeBrandMedia(
  request: Request,
  route: PanelRoute,
) {
  const query = new URL(request.url).searchParams;
  if (query.get('operation') === 'bootstrap')
    return bootstrapEmployeeBrandMedia(request, route, query);
  try {
    const { target, current, assertBinding, expectedLogin } =
      await brandMediaRequest(request, route, true);
    requirePublishedBrandMedia();
    const fields = z
      .record(z.string(), z.unknown())
      .parse(await request.json());
    const input = BrandMediaWorkspaceCommandSchema.parse(
      withTarget(fields, target),
    );
    if (
      input.operation === 'topic.add' &&
      input.sourceRunId === null &&
      !expectedLogin
    )
      throw new DataAccessError('authorization_denied');
    const { context, access } = await current();
    const result = await commandBrandMediaUser(
      context,
      input,
      undefined,
      access,
    );
    await current();
    await assertBinding(request.signal);
    return Response.json(result, { headers: workbenchFileHeaders });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function exportEmployeeBrandMedia(
  request: Request,
  route: PanelRoute,
) {
  try {
    const { scope, target, current, assertBinding } = await brandMediaRequest(
      request,
      route,
      true,
    );
    requirePublishedBrandMedia();
    const fields = z
      .record(z.string(), z.unknown())
      .parse(await request.json());
    const input = BrandMediaExportInputSchema.parse(withTarget(fields, target));
    const { context, access } = await current();
    const result = await exportBrandMediaArticle(
      context,
      input,
      getStorageAdapter(),
      { ...access, assertLive: scope.assertPortalCredential },
    );
    await current();
    await assertBinding(request.signal);
    return Response.json(result, { headers: workbenchFileHeaders });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function uploadEmployeeBrandMediaFile(
  request: Request,
  route: PanelRoute,
) {
  try {
    const { target, current, assertBinding } = await brandMediaRequest(
      request,
      route,
      true,
    );
    requirePublishedBrandMedia();
    const input = brandMediaUpload.parse(await request.json());
    const { context, access } = await current();
    const result = await uploadWorkbenchFile(
      context,
      { ...input, workspaceId: target.workspaceId },
      getStorageAdapter(),
      {
        signal: request.signal,
        async discardInterrupted(error) {
          if (hasLostBrandMediaAuthority(error)) return true;
          if (!request.signal.aborted) return false;
          // A disconnected caller can retry the same bytes while its grant is
          // still current. Re-read authority independently of that connection.
          const signal = new AbortController().signal;
          try {
            await current(signal);
            await assertBinding(signal);
            return false;
          } catch (failure) {
            return hasLostBrandMediaAuthority(failure);
          }
        },
        async current(tx) {
          if (tx) {
            await requireDEntryBrandMediaWriteAccess(context, access, tx);
          } else {
            await current();
            await assertBinding(request.signal);
          }
        },
      },
    );
    await current();
    await assertBinding(request.signal);
    return Response.json(result, { headers: workbenchFileHeaders });
  } catch (error) {
    return errorResponse(error);
  }
}

/** Establish the exact grant before opening the stream. Either revocation or
 * an interrupted feed ends the stream. A client must acquire a fresh grant. */
export async function observeEmployeeBrandMedia(
  request: Request,
  route: PanelRoute,
) {
  const started = performance.now();
  const streamRef = randomBytes(8).toString('hex');
  let rootRef: string | undefined;
  let firstFrameMs: number | undefined;
  type CloseCause =
    | 'authority-revoked'
    | 'authority-feed-ended'
    | 'request-aborted'
    | 'reader-cancelled';
  const trace = (
    phase: 'ready' | 'closed',
    cause?: CloseCause | 'setup-failed',
    status?: number,
  ) => {
    console.info('[d-entry] brand media authority stream', {
      phase,
      streamRef,
      rootRef,
      firstFrameMs,
      elapsedMs: Math.round(performance.now() - started),
      cause,
      status,
    });
  };
  try {
    const { scope, current, assertBinding } = await brandMediaRequest(
      request,
      route,
      false,
    );
    const { context, access } = await current();
    rootRef = createHash('sha256')
      .update(access.identity.threadId!)
      .digest('hex')
      .slice(0, 16);
    const authority = await watchDEntryNativeAuthority(
      context,
      scope.selection,
      access.identity,
      request.signal,
      undefined,
      async (signal) => {
        if (await isPlatformAdmin(context))
          throw new DataAccessError('authorization_denied');
        await assertBinding(signal);
      },
    );
    const { revoked } = authority;
    let remove: (() => void) | undefined;
    let closing: Promise<void> | undefined;
    function close(cause: CloseCause) {
      if (closing) return closing;
      remove?.();
      trace('closed', cause);
      return (closing = Promise.resolve().then(() => authority.close()));
    }
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        function revoke() {
          const reason = revoked.reason;
          if (
            !request.signal.aborted &&
            reason instanceof IdentityError &&
            reason.code === 'account_disabled' &&
            reason.loginSessionId
          ) {
            controller.enqueue(
              new TextEncoder().encode(
                'event: account-disabled\ndata: ' +
                  JSON.stringify({
                    code: accountDisabledCode,
                    loginSessionId: reason.loginSessionId,
                  }) +
                  '\n\n',
              ),
            );
          }
          controller.close();
          const cause = request.signal.aborted
            ? 'request-aborted'
            : hasLostBrandMediaAuthority(revoked.reason)
              ? 'authority-revoked'
              : 'authority-feed-ended';
          void close(cause).catch(() => {
            console.error('[d-entry] brand media authority cleanup failed', {
              streamRef,
              rootRef,
            });
          });
        }
        if (revoked.aborted) {
          revoke();
          return;
        }
        revoked.addEventListener('abort', revoke, { once: true });
        remove = () => revoked.removeEventListener('abort', revoke);
        controller.enqueue(
          new TextEncoder().encode('event: ready\ndata: {}\n\n'),
        );
        firstFrameMs = Math.round(performance.now() - started);
        trace('ready');
      },
      cancel: () =>
        close(request.signal.aborted ? 'request-aborted' : 'reader-cancelled'),
    });
    return new Response(body, {
      headers: {
        ...workbenchFileHeaders,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'X-Accel-Buffering': 'no',
        'X-AllRice-Stream-Ref': streamRef,
      },
    });
  } catch (error) {
    const reply = errorResponse(error);
    trace(
      'closed',
      request.signal.aborted ? 'request-aborted' : 'setup-failed',
      reply.status,
    );
    return reply;
  }
}
