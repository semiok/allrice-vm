import { platformAdminLoginPath } from '@allrice/contracts/deployment';
import { singleCompanyAccountGuest } from '@allrice/contracts/account-guest-runtime';
import { verifySingleCompanyDatabase } from '@allrice/database/single-company';
import { accountDisabledReply } from './lib/api-problem.ts';
import { handleMcpServicesHttpPublication } from './server/mcp-services-publication.mjs';
import { createCloudProjectPreviewTransport } from './server/cloud-project-preview.mjs';
import {
  deploymentPortal,
  portalEntries,
  previewPortalOrigins,
  productionPortalOrigin,
  readBrowserSessionCookie,
} from './server/portal-hosts.mjs';
import {
  accountAttachmentRequestIdHeader,
  accountDocumentRoutingHeader,
  accountEntrySessionHeader,
  accountPreviewMaxBytes,
  accountStartupSelectionSchema,
  cloudArchitectureTranslationProblem,
  configuredCloudCommandRuntimeLimits,
  loginLandingSessionParam,
  runtimeFeatureEnabled,
  projectDEntryModelHistory,
  scienceReviewPackDisabledHeader,
} from '@allrice/contracts';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { once } from 'node:events';
import { Server } from 'node:http';
import process from 'node:process';
import { fileURLToPath, URL, URLSearchParams } from 'node:url';

import { bridgeSocketPath } from '@allrice/contracts';
import {
  closeDatabase,
  createBridgeConnectionAuthority,
  DataAccessError,
  IdentityError,
  DEntryA2WriteFrozenError,
  DEntryAccountBrowserRevoked,
  DEntryAccountPublicationSourceDenied,
  ScienceReviewBoardError,
  explainDEntryAccountBrowserDenial,
  resolveProjectPreviewAccess,
  readServicePersonVmEmployeePortSlots,
  readAuthenticatedSession,
  readAccountDisabledLogin,
  installDevProducerLifecycle,
  pingDatabase,
  readServiceBuildIdentity,
  productionAdmissionOpen,
  publishDEntryAccountOutput,
  withDEntryAccountHttpPublication,
} from '@allrice/database';
import next from 'next';

import {
  createBridgeLoopbackDispatch,
  createBridgeSocketGateway,
} from './server/bridge-socket.mjs';
import { createProjectPreviewGateway } from './server/project-preview.mjs';
import {
  createWorkbenchTerminalGateway,
  createTerminalLoopbackAuthorization,
} from './server/workbench-terminal.mjs';
import { createDevRequestHandler } from './server/dev-maintenance.mjs';
import { createWebRuntimeClose } from './server/close-runtime.mjs';
import { handleDEntryLoginHttp } from './server/login-publication.mjs';
import { createNativeSubagentFollowGateway } from './server/native-subagent-follow.mjs';
import {
  claimDEntryBrowserNavigation,
  createDEntryNativeGateway,
} from './server/d-entry-native.mjs';
import { observePreviewHttp } from './server/preview-diagnostics.mjs';
import { createSidebarBrowserGateway } from './server/sidebar-browser.mjs';

function scienceCitationHttpPath(method, path) {
  return (
    method === 'POST' &&
    /^\/api\/v1\/d-entry\/employees\/[^/]+\/science\/bundles\/[^/]+\/recheck$/u.test(
      path,
    )
  );
}

function brandMediaPanelHttpPath(method, path) {
  const panel = /^\/api\/v1\/d-entry\/panels\/[^/]+\/brand-media/u;
  if (!panel.test(path)) return false;
  const target = path.replace(panel, '');
  return (
    (method === 'GET' &&
      ['', '/workspace', '/workspace/context', '/workspace/ai'].includes(
        target,
      )) ||
    (method === 'POST' && target === '/workspace/ai')
  );
}

function isRootAccountDocument(request, url) {
  const headers = request.headers;
  const acceptsHtml = String(headers.accept ?? '')
    .split(',')
    .some((range) => {
      const [type, ...parameters] = range.toLowerCase().split(';');
      return (
        type.trim() === 'text/html' &&
        !parameters.some((parameter) =>
          /^q\s*=\s*0(?:\.0*)?$/.test(parameter.trim()),
        )
      );
    });
  return (
    request.method === 'GET' &&
    url.pathname === '/' &&
    headers['sec-fetch-mode'] === 'navigate' &&
    headers['sec-fetch-dest'] === 'document' &&
    acceptsHtml &&
    headers.rsc === undefined &&
    headers['next-router-prefetch'] === undefined &&
    headers['next-router-segment-prefetch'] === undefined &&
    headers['next-router-state-tree'] === undefined &&
    headers['next-action'] === undefined &&
    headers['x-middleware-prefetch'] === undefined &&
    !/\bprefetch\b/i.test(String(headers['sec-purpose'] ?? '')) &&
    !/\bprefetch\b/i.test(String(headers.purpose ?? '')) &&
    !url.searchParams.has('_rsc') &&
    !url.searchParams.has('openError') &&
    url.searchParams.get('prepare') !== '1' &&
    url.searchParams.size === new Set(url.searchParams.keys()).size &&
    accountStartupSelectionSchema.safeParse(
      Object.fromEntries(url.searchParams),
    ).success
  );
}

function accountHttpPath(request) {
  delete request.headers[accountDocumentRoutingHeader];
  try {
    const url = new URL(request.url, 'http://localhost');
    const path =
      decodeURIComponent(url.pathname)
        .replace(/\/{2,}/g, '/')
        .replace(/\/$/, '') || '/';
    if (isRootAccountDocument(request, url)) {
      request.headers[accountDocumentRoutingHeader] = '1';
      return path;
    }
    if (
      path === '/chatflow/4.0/account' ||
      path.startsWith('/api/v1/d-entry/account/') ||
      (path === '/api/v1/d-entry/native-rpc' &&
        url.searchParams.get('carrier') === 'page') ||
      scienceCitationHttpPath(request.method, path) ||
      brandMediaPanelHttpPath(request.method, path) ||
      (request.method === 'PATCH' &&
        /^\/api\/v1\/sessions\/[^/]+$/u.test(path) &&
        url.searchParams.get('entry') === '4.0' &&
        request.headers['x-allrice-account-id'] !== undefined) ||
      (request.method === 'POST' &&
        /^\/api\/v1\/d-entry\/panels\/[^/]+\/brand-media\/workspace$/u.test(
          path,
        ) &&
        url.searchParams.get('operation') === 'bootstrap')
    )
      return path;
  } catch {
    return undefined;
  }
}

function browserSession(request) {
  return readBrowserSessionCookie(request.headers.cookie);
}

/** Bind the actual document request to the login that finished local cleanup.
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:http').ServerResponse} response
 * @param {() => void | Promise<void>} handle
 * @param {(token: string) => Promise<{ sessionId?: string | null } | null>} [authenticate]
 */
export async function handleLoginLanding(
  request,
  response,
  handle,
  authenticate = readAuthenticatedSession,
) {
  if (
    request.method !== 'GET' ||
    !request.url?.includes(loginLandingSessionParam)
  )
    return handle();
  const origin = 'http://allrice.invalid';
  let target;
  try {
    target = new URL(request.url, origin);
  } catch {
    response.writeHead(400, { 'cache-control': 'no-store' }).end();
    return;
  }
  const expected = target.searchParams.getAll(loginLandingSessionParam);
  if (!expected.length || target.origin !== origin) return handle();
  target.searchParams.delete(loginLandingSessionParam);
  const token = browserSession(request);
  const context =
    token && expected.length === 1
      ? await authenticate(token).catch((error) => {
          if (
            error instanceof IdentityError &&
            error.code === 'tenant_context_invalid'
          )
            return { sessionId: error.loginSessionId };
          throw error;
        })
      : null;
  response.setHeader('cache-control', 'private, no-store');
  response.setHeader('referrer-policy', 'no-referrer');
  if (!context?.sessionId || context.sessionId !== expected[0]?.toLowerCase()) {
    const frozen =
      !context && token && expected.length === 1
        ? await readAccountDisabledLogin({ token }).catch(() => undefined)
        : undefined;
    if (frozen && frozen === expected[0].toLowerCase()) {
      response.writeHead(303, { location: '/' }).end();
      return;
    }
    const next = target.pathname + target.search;
    const admin =
      target.pathname === '/runtime-console' ||
      target.pathname.startsWith('/runtime-console/');
    response
      .writeHead(303, {
        location: admin
          ? platformAdminLoginPath(next)
          : '/login?' + new URLSearchParams({ next }),
      })
      .end();
    return;
  }
  request.url = target.pathname + target.search;
  return handle();
}

/** Next can wait for a body read or drain after constructing its Response.
 * The original ServerResponse write/end are the last synchronous handoff. */
export function handleDEntryBrowserHttp(
  request,
  response,
  handle,
  publish = publishDEntryAccountOutput,
) {
  const path = accountHttpPath(request);
  if (!path) return handle();
  const statusRead =
    request.method === 'POST' && path === '/api/v1/d-entry/account/status';
  const accountRenewal =
    request.method === 'POST' && path === '/api/v1/d-entry/account/renew';
  const accountSelection =
    request.method === 'POST' && path === '/api/v1/d-entry/account/select';
  const accountEntry =
    request.method === 'POST' && path === '/api/v1/d-entry/account/entry';
  const citationRecheck = scienceCitationHttpPath(request.method, path);
  const brandMediaPanel = brandMediaPanelHttpPath(request.method, path);
  const openingAccount = [
    '/',
    '/chatflow/4.0/account',
    '/api/v1/d-entry/account/entry',
    '/api/v1/d-entry/account/prepare',
    '/api/v1/d-entry/account/first-entry',
    '/api/v1/d-entry/account/bootstrap',
  ].includes(path);
  const openingAccountApi =
    openingAccount && request.method === 'POST' && path.startsWith('/api/');
  return withDEntryAccountHttpPublication((current) => {
    const stop = new globalThis.AbortController();
    response.once('close', () => stop.abort());
    const token = browserSession(request);
    const nativeWrite = response.write.bind(response);
    const nativeEnd = response.end.bind(response);
    const nativeHead = response.writeHead.bind(response);
    const nativeFlush = response.flushHeaders.bind(response);
    let issuing = false;
    let handedOff = false;
    let ending = false;
    let pending = Promise.resolve();
    const historyChunks = [];
    let historyBytes = 0;

    function writeNative(write) {
      issuing = true;
      try {
        return write();
      } finally {
        issuing = false;
      }
    }
    function protectedReply() {
      // Error/redirect bodies on this route are generated from public
      // problem codes and the request's own selectors. Success needs custody.
      return (
        current() !== undefined ||
        (path !== '/api/v1/d-entry/native-rpc' &&
          response.statusCode >= 200 &&
          response.statusCode < 300 &&
          response.statusCode !== 204)
      );
    }
    function fail(error, scope, panelProblem) {
      if (response.destroyed || response.writableEnded) return;
      stop.abort();
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const attachmentRequestId =
        path === '/api/v1/d-entry/account/attachment'
          ? response.getHeader(accountAttachmentRequestIdHeader)
          : undefined;
      for (const header of response.getHeaderNames())
        response.removeHeader(header);
      if (attachmentRequestId !== undefined)
        response.setHeader(
          accountAttachmentRequestIdHeader,
          attachmentRequestId,
        );
      if (error instanceof IdentityError && error.code === 'account_disabled') {
        if (openingAccount && request.method === 'GET') {
          writeNative(() => {
            response.statusMessage = undefined;
            nativeHead(303, {
              'cache-control': 'private, no-store',
              location: '/',
            });
            nativeEnd();
          });
          return;
        }
        const failure = accountDisabledReply(error.loginSessionId);
        writeNative(() => {
          response.statusMessage = undefined;
          nativeHead(failure.status, failure.headers);
          nativeEnd(JSON.stringify(failure.body));
        });
        return;
      }
      let status =
        accountRenewal ||
        accountSelection ||
        openingAccountApi ||
        (openingAccount && scope) ||
        citationRecheck
          ? 503
          : 403;
      let panelAccessLoss;
      let packDisabled = false;
      if (scope && token) {
        if (error instanceof DEntryAccountBrowserRevoked) {
          if (accountEntry) {
            status = 403;
          } else if (citationRecheck) {
            status = 403;
            panelAccessLoss = 'workspace';
          } else {
            status =
              accountRenewal ||
              (!statusRead &&
                !openingAccount &&
                (scope.owner || scope.navigation || scope.renewedAccountId))
                ? 410
                : 403;
          }
        } else if (
          error instanceof DEntryAccountPublicationSourceDenied &&
          error.selection &&
          (openingAccountApi ||
            (accountSelection &&
              scope.selectionTarget?.employeeInstanceId.toLowerCase() ===
                error.selection.employeeInstanceId.toLowerCase() &&
              (!error.selection.threadId ||
                scope.selectionTarget.threadId.toLowerCase() ===
                  error.selection.threadId.toLowerCase())))
        ) {
          status = 403;
        } else if (
          citationRecheck &&
          error instanceof ScienceReviewBoardError &&
          error.code === 'pack_not_enabled'
        ) {
          status = 403;
          panelAccessLoss = 'employee';
          packDisabled = true;
        } else if (
          error instanceof DataAccessError &&
          error.code === 'authentication_required'
        ) {
          status = 401;
          if (citationRecheck) panelAccessLoss = 'login';
        } else if (
          citationRecheck &&
          error instanceof DEntryAccountPublicationSourceDenied
        ) {
          status = 403;
          panelAccessLoss = error.code === 'not_found' ? 'item' : 'employee';
        } else if (statusRead) {
          const denied =
            error instanceof DataAccessError &&
            !(error instanceof DEntryA2WriteFrozenError) &&
            !(error instanceof DEntryAccountPublicationSourceDenied) &&
            (error.code === 'authorization_denied' ||
              error.code === 'not_found');
          if (!denied) status = 503;
        }
      }
      writeNative(() => {
        response.statusMessage = undefined;
        nativeHead(panelProblem?.status ?? status, {
          ...panelProblem?.headers,
          'cache-control': 'private, no-store',
          ...(accountEntry &&
            token &&
            scope?.loginSessionId &&
            status === 401 && {
              [accountEntrySessionHeader]: scope.loginSessionId,
            }),
          ...(panelAccessLoss && {
            'x-allrice-panel-access-loss': panelAccessLoss,
          }),
          ...(packDisabled && { [scienceReviewPackDisabledHeader]: '1' }),
          ...(citationRecheck && status === 503 && { 'retry-after': '1' }),
        });
        nativeEnd(panelProblem?.body ?? undefined);
      });
    }
    async function claimNavigation(scope) {
      try {
        return await claimDEntryBrowserNavigation(scope, token, stop.signal);
      } catch (error) {
        await explainDEntryAccountBrowserDenial(
          scope,
          token,
          stop.signal,
        ).catch((cause) => {
          if (
            cause instanceof DEntryAccountBrowserRevoked ||
            (cause instanceof IdentityError &&
              cause.code === 'account_disabled') ||
            (cause instanceof DataAccessError &&
              cause.code === 'authentication_required')
          )
            throw cause;
        });
        throw error;
      }
    }
    function queue(write, notifyDrain) {
      const scope = current();
      pending = pending
        .then(async () => {
          if (
            !scope ||
            !token ||
            citationRecheck !== Boolean(scope.scienceCitation) ||
            brandMediaPanel !== Boolean(scope.brandMediaPanel)
          )
            throw Error('D_ENTRY_PUBLICATION_SCOPE');
          if (response.writableNeedDrain)
            await once(response, 'drain', { signal: stop.signal });
          const navigation = scope.navigation
            ? await claimNavigation(scope)
            : undefined;
          let ready = false;
          try {
            await publish(
              scope,
              token,
              stop.signal,
              (modelVisibility, brandMediaBody) => {
                stop.signal.throwIfAborted();
                navigation?.assert();
                if (response.destroyed || response.writableEnded)
                  throw Error('D_ENTRY_PUBLICATION_CLOSED');
                try {
                  ready = writeNative(() =>
                    write(modelVisibility, brandMediaBody),
                  );
                  handedOff = true;
                } finally {
                  navigation?.release();
                }
              },
            );
          } finally {
            navigation?.release();
          }
          if (notifyDrain && ready && !response.destroyed)
            response.emit('drain');
        })
        .catch(async (error) => {
          if (response.destroyed || response.writableEnded) return;
          const panelProblem =
            scope?.brandMediaPanel &&
            !(error instanceof DEntryAccountBrowserRevoked) &&
            (await scope.brandMediaPanel.error(error).catch(() => undefined));
          fail(error, scope, panelProblem || undefined);
        });
    }
    response.writeHead = (code, reason, headers) => {
      if (issuing) return nativeHead(code, reason, headers);
      response.statusCode = code;
      if (!protectedReply()) return nativeHead(code, reason, headers);
      if (typeof reason === 'string') response.statusMessage = reason;
      const fields = typeof reason === 'string' ? headers : reason;
      if (Array.isArray(fields)) {
        for (let index = 0; index < fields.length; index += 2)
          response.appendHeader(fields[index], fields[index + 1]);
      } else {
        for (const [key, value] of Object.entries(fields ?? {}))
          response.setHeader(key, value);
      }
      return response;
    };
    response.flushHeaders = () => {
      if (issuing || !protectedReply()) nativeFlush();
    };
    function appendHistoryBytes(chunk, encoding) {
      const bytes =
        typeof chunk === 'string'
          ? Buffer.from(
              chunk,
              typeof encoding === 'string' ? encoding : undefined,
            )
          : Buffer.from(chunk);
      historyBytes += bytes.length;
      if (historyBytes > accountPreviewMaxBytes + 2 * 1024 * 1024)
        throw Error('D_ENTRY_ACCOUNT_RPC_BODY_TOO_LARGE');
      historyChunks.push(bytes);
    }
    response.write = (chunk, ...args) => {
      if (!protectedReply()) return nativeWrite(chunk, ...args);
      const scope = current();
      if (scope?.brandMediaPanel) {
        const callback = args.find((arg) => typeof arg === 'function');
        if (callback) globalThis.queueMicrotask(callback);
        return true;
      }
      if (scope?.modelDisclosure) {
        try {
          appendHistoryBytes(chunk, args[0]);
          const callback = args.find((arg) => typeof arg === 'function');
          if (callback) globalThis.queueMicrotask(callback);
          return true;
        } catch (error) {
          fail(error, scope);
          return false;
        }
      }
      const bytes = typeof chunk === 'string' ? chunk : Buffer.from(chunk);
      queue(() => nativeWrite(bytes, ...args), true);
      return false;
    };
    response.end = (chunk, ...args) => {
      if (!protectedReply()) return nativeEnd(chunk, ...args);
      if (ending) return response;
      ending = true;
      const scope = current();
      if (scope?.brandMediaPanel) {
        const callback = [chunk, ...args].find(
          (arg) => typeof arg === 'function',
        );
        queue((_modelVisibility, body) => {
          if (typeof body !== 'string')
            throw Error('D_ENTRY_PUBLICATION_SCOPE');
          response.removeHeader('content-encoding');
          response.setHeader('content-length', Buffer.byteLength(body));
          nativeEnd(body, callback);
        }, false);
        return response;
      }
      if (scope?.modelDisclosure) {
        try {
          if (chunk != null && typeof chunk !== 'function')
            appendHistoryBytes(chunk, args[0]);
          const frame = JSON.parse(Buffer.concat(historyChunks, historyBytes));
          historyChunks.length = 0;
          if (
            frame?.type !== 'server-response' ||
            frame.result?.ok !== true ||
            frame.result.value === undefined
          )
            throw Error('D_ENTRY_PUBLICATION_SCOPE');
          const callback = [chunk, ...args].find(
            (arg) => typeof arg === 'function',
          );
          queue((modelVisibility) => {
            if (!modelVisibility) throw Error('D_ENTRY_PUBLICATION_SCOPE');
            const value = projectDEntryModelHistory(
              frame.result.value,
              scope.modelDisclosure,
              modelVisibility,
            );
            const body = JSON.stringify({
              ...frame,
              result: { ...frame.result, value },
            });
            response.setHeader('content-length', Buffer.byteLength(body));
            nativeEnd(body, callback);
          }, false);
        } catch (error) {
          fail(error, scope);
        }
        return response;
      }
      if (
        chunk === undefined ||
        chunk === null ||
        typeof chunk === 'function'
      ) {
        // No fresh payload follows the last proved chunk.
        if (handedOff) {
          pending = pending
            .then(() => writeNative(() => nativeEnd(chunk, ...args)))
            .catch(fail);
          return response;
        }
      }
      const bytes = ArrayBuffer.isView(chunk) ? Buffer.from(chunk) : chunk;
      queue(() => nativeEnd(bytes, ...args), false);
      return response;
    };
    return handle();
  });
}

const upgradeNotFound =
  'HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';
function rejectHttpOnlyUpgrade(_request, socket) {
  socket.on('error', () => undefined);
  if (!socket.destroyed) socket.end(upgradeNotFound, () => socket.destroy());
}
/** Next registers its own upgrade listener after the first HTTP request.
 * Route AllRice transports before it, or reject upgrades in HTTP-only mode. */
export class AllRiceHttpServer extends Server {
  bridgeGateway = null;
  previewGateway = null;
  terminalGateway = null;
  nativeFollowGateway = null;
  dEntryNativeGateway = null;
  sidebarBrowserGateway = null;
  formalPortal = null;
  #upgradeSockets = new Set();
  closeUpgrades() {
    for (const socket of this.#upgradeSockets) socket.destroy();
  }
  emit(event, ...args) {
    if (event === 'upgrade') {
      const socket = args[1];
      this.#upgradeSockets.add(socket);
      socket.once('close', () => this.#upgradeSockets.delete(socket));
      if (this.formalPortal && !productionAdmissionOpen()) {
        rejectHttpOnlyUpgrade(...args);
        return true;
      }
      if (this.formalPortal && !this.previewGateway?.matches(args[0])) {
        const { host, origin } = args[0].headers;
        const expectedOrigin = productionPortalOrigin(host);
        const device = this.bridgeGateway && args[0].url === bridgeSocketPath;
        if (
          !expectedOrigin ||
          (device ? origin !== undefined : origin !== expectedOrigin)
        ) {
          rejectHttpOnlyUpgrade(...args);
          return true;
        }
      }
    }
    if (
      event === 'upgrade' &&
      this.listenerCount('upgrade', rejectHttpOnlyUpgrade)
    ) {
      rejectHttpOnlyUpgrade(...args);
      return true;
    }
    if (
      (event === 'request' || event === 'upgrade') &&
      this.previewGateway?.matches(args[0])
    ) {
      if (
        event === 'request' &&
        this.formalPortal &&
        !productionAdmissionOpen()
      ) {
        args[1].writeHead(503, { 'cache-control': 'no-store' }).end();
        return true;
      }
      void this.previewGateway[event === 'request' ? 'request' : 'upgrade'](
        ...args,
      );
      return true;
    }
    if (event === 'upgrade' && this.dEntryNativeGateway?.matches(args[0])) {
      void this.dEntryNativeGateway.upgrade(...args);
      return true;
    }
    if (event === 'upgrade' && this.sidebarBrowserGateway?.matches(args[0])) {
      void this.sidebarBrowserGateway.upgrade(...args);
      return true;
    }
    if (event === 'upgrade' && this.terminalGateway?.matches(args[0])) {
      void this.terminalGateway.upgrade(...args);
      return true;
    }
    if (event === 'upgrade' && this.nativeFollowGateway?.matches(args[0])) {
      void this.nativeFollowGateway.upgrade(...args);
      return true;
    }
    if (
      event === 'upgrade' &&
      args[0]?.url?.split('?')[0] === bridgeSocketPath
    ) {
      if (this.bridgeGateway) void this.bridgeGateway.upgrade(...args);
      else args[1].end(upgradeNotFound);
      return true;
    }
    return super.emit(event, ...args);
  }
}

export async function startAllRiceWeb({
  port = 3000,
  hostname = '0.0.0.0',
  dev = false,
  httpOnly = false,
  verifyManagedResignStartup = false,
} = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('INVALID_WEB_PORT');
  if (!dev) await readServicePersonVmEmployeePortSlots();
  const server = new AllRiceHttpServer();
  // Node must dispatch even the first connection as an upgrade. The emit
  // guard keeps any subsequently installed Next listener out of that path.
  if (httpOnly) server.on('upgrade', rejectHttpOnlyUpgrade);
  const transportServer = httpOnly ? null : server;
  const app = next({
    dev,
    dir: fileURLToPath(new URL('.', import.meta.url)),
    hostname,
    port,
    httpServer: server,
  });
  await app.prepare();
  // After prepare, so Next's .env files count: a malformed or conflicting portal
  // host list stops startup here (requests refuse it too, in any start mode).
  server.formalPortal = deploymentPortal();
  if (!server.formalPortal) portalEntries();
  if (singleCompanyAccountGuest()) {
    try {
      const identity = await readServiceBuildIdentity('web');
      if (process.platform !== 'linux' || identity?.version !== 2)
        throw Error('OPS_SINGLE_COMPANY_INSTALLATION_REQUIRED');
      await verifySingleCompanyDatabase(globalThis.AbortSignal.timeout(5_000));
    } catch (error) {
      await Promise.allSettled([app.close(), closeDatabase()]);
      throw error;
    }
  }
  if (verifyManagedResignStartup) {
    try {
      await pingDatabase();
      const identity = await readServiceBuildIdentity('web');
      if (!identity || identity.sourceSha !== process.env.ALLRICE_RELEASE_SHA)
        throw Error('DSH_NATIVE_RESIGN_STARTUP_IDENTITY');
      console.info('verified-managed-resign web ' + identity.sourceSha);
    } finally {
      await app.close();
      await closeDatabase();
    }
    return;
  }
  const lifecycle = await installDevProducerLifecycle('web');
  const cloudPreview =
    transportServer && process.env.ALLRICE_CLOUD_PREVIEW_SOCKET
      ? createCloudProjectPreviewTransport(
          process.env.ALLRICE_CLOUD_PREVIEW_SOCKET,
        )
      : null;
  const handle = createDevRequestHandler(lifecycle, app.getRequestHandler());
  if (transportServer) {
    transportServer.sidebarBrowserGateway = createSidebarBrowserGateway({
      port,
      browserSession,
    });
    transportServer.nativeFollowGateway = createNativeSubagentFollowGateway({
      port,
    });
    transportServer.dEntryNativeGateway = createDEntryNativeGateway({
      port,
      publishAccount: publishDEntryAccountOutput,
    });
  }
  server.on('request', (req, res) => {
    if (server.formalPortal && !productionPortalOrigin(req.headers.host)) {
      res.writeHead(421).end('Unknown AllRice portal host');
      return;
    }
    const health = ['/api/health/live', '/api/health/ready'].includes(req.url);
    if (server.formalPortal && !health && !productionAdmissionOpen()) {
      res.writeHead(503, { 'cache-control': 'no-store' }).end();
      return;
    }
    const run = () =>
      handleLoginLanding(req, res, () =>
        handleMcpServicesHttpPublication(req, res, () =>
          handleDEntryLoginHttp(req, res, () =>
            handleDEntryBrowserHttp(req, res, () => handle(req, res)),
          ),
        ),
      );
    void (transportServer ? observePreviewHttp(req, res, run) : run()).catch(
      () => {
        if (!res.headersSent) res.writeHead(500);
        res.end('Internal Server Error');
      },
    );
  });
  if (transportServer && runtimeFeatureEnabled('ALLRICE_BRIDGE_WSS_ENABLED')) {
    transportServer.bridgeGateway = await createBridgeSocketGateway({
      authority: createBridgeConnectionAuthority(),
      enabled: () =>
        runtimeFeatureEnabled('ALLRICE_BRIDGE_WSS_ENABLED') &&
        runtimeFeatureEnabled('ALLRICE_BRIDGE_OPERATION_LEDGER_ENABLED'),
      dispatch: createBridgeLoopbackDispatch(port),
    });
    transportServer.terminalGateway = createWorkbenchTerminalGateway({
      resolveAccess: createTerminalLoopbackAuthorization(port),
      enabled: () =>
        runtimeFeatureEnabled('ALLRICE_BRIDGE_WSS_ENABLED') &&
        runtimeFeatureEnabled('ALLRICE_BRIDGE_OPERATION_LEDGER_ENABLED'),
      transport: {
        openTerminal: (input) =>
          transportServer.bridgeGateway.openTerminal(input),
      },
    });
  }
  if (
    transportServer &&
    process.env.ALLRICE_PROJECT_PREVIEW_SUFFIX &&
    (transportServer.bridgeGateway || cloudPreview)
  ) {
    const { employeeOrigin, adminOrigin } = previewPortalOrigins();
    transportServer.previewGateway = createProjectPreviewGateway({
      suffix: process.env.ALLRICE_PROJECT_PREVIEW_SUFFIX,
      mainOrigin: employeeOrigin,
      adminOrigin,
      resolveAccess: resolveProjectPreviewAccess,
      transport: {
        openPreview: (input) => {
          const adapter =
            input.target.backend === 'cloud'
              ? cloudPreview
              : transportServer.bridgeGateway;
          if (!adapter) throw Error('PROJECT_PREVIEW_UNAVAILABLE');
          return adapter.openPreview(input);
        },
      },
    });
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, hostname, resolve);
  });
  return {
    server,
    close: createWebRuntimeClose({
      server,
      cloudPreview,
      lifecycle,
      app,
      closeDatabase,
    }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const option = (name, fallback) => {
    const i = args.indexOf(name);
    return i < 0 ? fallback : args[i + 1];
  };
  // Same check as the Worker: Web also derives cloud profiles from the host CPU.
  configuredCloudCommandRuntimeLimits();
  if (runtimeFeatureEnabled('ALLRICE_CLOUD_RUNNER_ENABLED')) {
    const problem = cloudArchitectureTranslationProblem();
    if (problem) throw new Error(problem);
  }
  const httpOnly = args.includes('--http-only');
  const runtime = await startAllRiceWeb({
    port: Number(option('--port', process.env.ALLRICE_WEB_PORT ?? 3000)),
    hostname: option('--hostname', '0.0.0.0'),
    dev: args.includes('--dev'),
    httpOnly,
    verifyManagedResignStartup: args.includes(
      '--verify-managed-resign-startup',
    ),
  });
  if (!runtime) process.exit(0);
  console.info(
    httpOnly
      ? '[AllRice Web] HTTP ready; upgrades disabled'
      : '[AllRice Web] HTTP ready; Bridge WSS is explicitly opt-in',
  );
  const officePreview = import('@allrice/office-runtime/preview').catch(() => {
    console.warn('[office-preview] runtime unavailable at startup');
  });
  void officePreview.then((office) => office?.warmOfficePreviewRuntime());
  let stopping = false;
  for (const signal of ['SIGTERM', 'SIGINT'])
    process.once(signal, () => {
      if (stopping) return;
      stopping = true;
      void Promise.all([
        runtime.close(),
        officePreview.then((office) => office?.closeOfficePreviewRuntime()),
      ]).then(
        () => process.exit(0),
        () => process.exit(1),
      );
    });
}
