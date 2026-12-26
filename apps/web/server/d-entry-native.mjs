import { deploymentPortal, readBrowserSessionCookie } from './portal-hosts.mjs';
/* global AbortController, clearInterval, fetch, setInterval */
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { addAbortListener, EventEmitter, on, once } from 'node:events';
import { URL, URLSearchParams } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { WebSocket, WebSocketServer } from 'ws';
import { recordThreadDiagnostic } from '@allrice/database/thread-diagnostics';
import {
  parseRemoteStreamClientMessage,
  parseRemoteStreamServerMessage,
} from '@deepseek-ai/dsh-api-gateway/stream-protocol';
import {
  accountBrowserPresencePing,
  accountDisabledCode,
  accountEntrySessionHeader,
  sessionRevocationReasonHeader,
  accountDisabledSocketCode,
  accountDirectorySchema,
  accountFramePrefix,
  accountFrameSchema,
  isAccountAccessRestorationBatch,
  isAccountAccessRevocationBatch,
  accountMuxSeatStream,
  accountMuxStreamLimit,
  accountPortalDeadlineHeader,
  dEntryProjectionChanges,
  DEntryMountSchema,
  DEntryIdentityResultSchema,
  DEntryModelDisclosureSchema,
  DEntryPageMuxQuerySchema,
  dEntryDirectoryProtocol,
  dEntryDirectoryProtocolHeader,
  dEntryPageReconnectHeader,
  dEntryPageReconnectProtocol,
  DEntryNativeOwnerRequestSchema,
  projectDEntryModelHistory,
  UuidSchema,
} from '@allrice/contracts';
import {
  accountNavigationClaimPrefix,
  accountNavigationReceiptPrefix,
  accountNavigationReleasePrefix,
  accountPublicationClaimMaxMs,
  accountPublicationClaimPrefix,
  accountPublicationHeader,
  accountPublicationKindHeader,
  accountPublicationPinMaxMs,
  accountPublicationPeerHeader,
  accountDirectoryPublicationSources,
  DataAccessError,
  IdentityError,
  DEntryA2WriteFrozenError,
  DEntryAccountHostLeaseBusy,
  DEntryAccountModelPolicyBusy,
  DEntryAccountPublicationSchema,
  DEntryAccountPublicationSourceDenied,
  DEntryAccountPublicationStale,
  DEntryAccountPublicationUnavailable,
  publishDEntryAccountOutput,
  publishDEntryAccountSocketOutput,
} from '@allrice/database';
import { accountDisabledReply } from '../lib/api-problem.ts';
import { sendCurrentLoginFrame } from './login-socket-publication.mjs';
import { createPendingWork } from './pending-work.mjs';

const accountRevocationPrefix = Buffer.from(
  accountFramePrefix + '{"type":"revoked"',
);
function readAccountRevocation(message, binary) {
  if (
    binary ||
    !Buffer.isBuffer(message) ||
    message.length > 512 ||
    !message
      .subarray(0, accountRevocationPrefix.length)
      .equals(accountRevocationPrefix)
  )
    return;
  const frame = accountFrameSchema.safeParse(
    peekAccountStreamFrame(message.toString('utf8', accountFramePrefix.length)),
  ).data;
  if (frame?.type === 'revoked') return frame;
}
const isAccountRevocation = (message, binary) =>
  !!readAccountRevocation(message, binary);
const connectWorkerSocket = (url, options) => new WebSocket(url, options);
const webPublicationHeader = 'x-allrice-account-web-publication-v1';
class FollowPinExpired extends Error {}
const followFailureStages = new Set([
  'follow-claim-capacity',
  'follow-claim-timeout',
  'follow-pin-expired',
  'follow-host-busy',
]);
const followControlPrefix = '{"type":"follow-publication-';
const sharedAccountStreams = new Set([
  '$events',
  'session/control',
  'workspace/follow',
  'remoteAccess/follow',
]);
// Small terminal bursts must fit while the downstream is ahead by one write.
const accountDownlinkMaxQueuedFrames = 512;
const accountDownlinkMaxQueuedBytes = 16 * 1024 * 1024;

function accountAccessFailureCloseCode(error) {
  if (error instanceof IdentityError && error.code === 'account_disabled')
    return accountDisabledSocketCode;
  if (
    !(error instanceof DataAccessError) ||
    error instanceof DEntryA2WriteFrozenError ||
    error instanceof DEntryAccountPublicationSourceDenied
  )
    return;
  if (error.code === 'authentication_required') return 4401;
  if (error.code === 'authorization_denied' || error.code === 'not_found')
    return 4403;
}

function peekAccountStreamFrame(value) {
  if (typeof value !== 'string' || !value.trimStart().startsWith('{')) return;
  try {
    return JSON.parse(value);
  } catch {
    // The ordinary envelope can carry opaque payloads.
  }
}

function accountAccessResource(value) {
  if (value?.type === 'upsert') return value.grant?.resource;
  if (value?.type === 'remove') return value.resource;
}

function isAccountAccessItem(item) {
  if (item?.type !== 'item') return false;
  const { value } = item;
  return (
    (value?.type === 'baseline' &&
      (typeof value.owner === 'boolean' || value.grants !== undefined)) ||
    (value?.type === 'upsert' && value.grant !== undefined) ||
    (value?.type === 'remove' && value.resource !== undefined)
  );
}

function isAccountAccessGrant(grant) {
  return (
    Array.isArray(grant?.actions) &&
    grant.actions.every((action) => typeof action === 'string') &&
    Object.keys(grant).length === 2
  );
}

function isGlobalAccessResource(resource) {
  return resource?.kind === 'global' && Object.keys(resource).length === 1;
}

const accountPublicationEnvelopeKeys = new Set([
  'peer',
  'proof',
  'frame',
  'frames',
  'streamId',
  'pin',
  'type',
]);

function isAccountStreamId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 256;
}

function readAccountDelivery(delivered) {
  const { frame, frames, streamId, type, pin } = delivered;
  if (
    Object.keys(delivered).some(
      (key) => !accountPublicationEnvelopeKeys.has(key),
    ) ||
    (type !== undefined &&
      (type !== 'follow-publication-terminal' ||
        pin !== undefined ||
        frames !== undefined)) ||
    (frames === undefined
      ? typeof frame !== 'string' || streamId !== undefined
      : frame !== undefined ||
        streamId === accountMuxSeatStream ||
        (streamId !== undefined && !isAccountStreamId(streamId)) ||
        !Array.isArray(frames) ||
        !frames.length ||
        (streamId === undefined && frames.length > 64) ||
        frames.some((value) => {
          if (typeof value !== 'string' || value.startsWith(accountFramePrefix))
            return true;
          if (streamId !== undefined) return false;
          // An unbound batch can carry opaque data. A mux frame requires
          // its stream ID on the envelope, including for end and error.
          const item = peekAccountStreamFrame(value);
          return item?.streamId !== undefined || isAccountAccessItem(item);
        }))
  )
    throw Error('D_ENTRY_PUBLICATION_SCOPE');
  return frames ?? [frame];
}

function readAccountAccessDelivery(delivered, values, streamId, proof) {
  if (
    !isAccountStreamId(streamId) ||
    (delivered.frames && delivered.streamId !== streamId) ||
    delivered.pin !== undefined ||
    proof.modelDisclosure ||
    proof.delegation ||
    proof.delegationTeam
  )
    throw Error('D_ENTRY_PUBLICATION_SCOPE');

  const first =
    values.length <= 64 ? parseRemoteStreamServerMessage(values[0]) : undefined;
  if (first && first.streamId !== streamId)
    throw Error('D_ENTRY_PUBLICATION_SCOPE');
  if (first && first.type !== 'item') {
    if (values.length !== 1 || proof.sources.length)
      throw Error('D_ENTRY_PUBLICATION_SCOPE');
    return { kind: 'terminal', terminal: first };
  }
  if (delivered.type !== undefined) throw Error('D_ENTRY_PUBLICATION_SCOPE');

  const value = first?.value;
  if (!first || accountAccessResource(value)?.kind === 'session') {
    if (
      !(proof.sources.length
        ? isAccountAccessRestorationBatch(values, streamId, proof.sources)
        : isAccountAccessRevocationBatch(values, streamId))
    )
      throw Error('D_ENTRY_PUBLICATION_SCOPE');
    return { kind: 'delta' };
  }

  if (value?.type === 'baseline') {
    const covered = new Set(
      proof.sources
        .filter(({ threadId }) => threadId)
        .map(({ nativeSessionId }) => nativeSessionId),
    );
    if (
      values.length !== 1 ||
      value.owner !== false ||
      !Array.isArray(value.grants) ||
      Object.keys(value).length !== 3 ||
      !value.grants.every((grant) => {
        const resource = grant?.resource;
        return (
          isAccountAccessGrant(grant) &&
          (isGlobalAccessResource(resource) ||
            (resource?.kind === 'session' &&
              isAccountStreamId(resource.id) &&
              covered.has(resource.id) &&
              Object.keys(resource).length === 2))
        );
      })
    )
      throw Error('D_ENTRY_PUBLICATION_SCOPE');
    return { kind: 'opening' };
  }

  if (
    proof.sources.length ||
    values.some((raw, index) => {
      const item = index === 0 ? first : parseRemoteStreamServerMessage(raw);
      const delta = item.value;
      return (
        item.type !== 'item' ||
        item.streamId !== streamId ||
        !isGlobalAccessResource(accountAccessResource(delta)) ||
        Object.keys(delta).length !== 2 ||
        (delta.type === 'upsert' && !isAccountAccessGrant(delta.grant))
      );
    })
  )
    throw Error('D_ENTRY_PUBLICATION_SCOPE');
  return { kind: 'delta' };
}

const navigationRelays = new Map();

function modelProjectionRow(rows, index) {
  const value = Array.isArray(rows) ? rows[index] : undefined;
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : undefined;
}

function matchesModelProjection(value, disclosure) {
  const {
    sourceNativeSessionId: owner,
    projections,
    frame,
    assistantStream,
    records,
  } = disclosure;
  if (
    !projections?.length ||
    frame !== undefined ||
    assistantStream !== undefined ||
    records !== undefined
  )
    return false;
  if (value?.type === 'rows') {
    if (
      !Array.isArray(value.jobs) ||
      !value.jobs.every((job) => job?.owner === owner)
    )
      return false;
    const ids = new Set(value.jobs.map(({ id }) => id));
    return projections.every(([[key, id]]) => key === 'jobs' && ids.has(id));
  }
  if (value?.type !== 'projection' || value.sessionId !== owner) return false;
  const changes = new Map(
    dEntryProjectionChanges
      .parse(value.changes)
      .map(({ key, val }) => [key, val]),
  );
  return projections.every(([[key, field, index]]) => {
    const projection = changes.get(key);
    if (projection == null) return false;
    switch (key) {
      case 'todos':
      case 'subagent':
        return true;
      case 'turnOutline': {
        const row = modelProjectionRow(projection, index);
        return (
          row !== undefined &&
          Object.hasOwn(row, field) &&
          typeof row[field] === 'string'
        );
      }
      case 'subagentCatalog':
        return modelProjectionRow(projection, field) !== undefined;
      case 'userQuestions':
      case 'inbox':
        return modelProjectionRow(projection[field], index) !== undefined;
      default:
        return false;
    }
  });
}

export function claimDEntryBrowserNavigation(scope, token, signal) {
  const claim = navigationRelays.get(scope.navigation.peer);
  if (!claim) throw Error('D_ENTRY_NAVIGATION_RETIRED');
  return claim(scope, token, signal);
}

function registerNavigationRelay(id, token, selectors, worker, ready, signal) {
  const pending = new Map();
  const receive = (payload) => {
    const data = payload.toString();
    if (!data.startsWith(accountNavigationReceiptPrefix)) return;
    const [id, ttl, extra] = data
      .slice(accountNavigationReceiptPrefix.length)
      .split(' ');
    const duration = Number(ttl);
    if (
      extra === undefined &&
      Number.isSafeInteger(duration) &&
      duration > 0 &&
      duration <= accountPublicationPinMaxMs
    )
      pending.get(id)?.(duration);
  };
  worker.on('pong', receive);
  signal.addEventListener(
    'abort',
    () => {
      navigationRelays.delete(id);
      worker.off('pong', receive);
    },
    { once: true },
  );
  navigationRelays.set(id, async (scope, login, caller) => {
    const navigation = scope.navigation;
    if (
      login !== token ||
      navigation.accountId !== selectors.accountId ||
      scope.workspaceId !== selectors.workspaceId ||
      scope.organizationId !== selectors.organizationId ||
      pending.size >= 32 ||
      !ready()
    )
      throw Error('D_ENTRY_NAVIGATION_SCOPE');
    const checking = globalThis.AbortSignal.any([
      caller,
      signal,
      globalThis.AbortSignal.timeout(accountPublicationPinMaxMs),
    ]);
    checking.throwIfAborted();
    const claimId = randomUUID();
    let stop;
    const duration = new Promise((resolve, reject) => {
      pending.set(claimId, resolve);
      stop = addAbortListener(checking, () => reject(checking.reason));
    });
    const started = globalThis.performance.now();
    let sent = false;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (sent && !signal.aborted && worker.readyState === WebSocket.OPEN) {
        try {
          worker.ping(
            accountNavigationReleasePrefix + claimId,
            undefined,
            () => {},
          );
        } catch {
          // Worker retires the claim at its 750ms deadline or socket close.
        }
      }
    };
    try {
      worker.ping(
        accountNavigationClaimPrefix +
          claimId +
          ' ' +
          navigation.connectionId +
          ' ' +
          navigation.sequence,
      );
      sent = true;
      const deadline = started + (await duration);
      checking.throwIfAborted();
      return {
        assert() {
          if (released) throw Error('D_ENTRY_NAVIGATION_RETIRED');
          checking.throwIfAborted();
          if (!ready() || globalThis.performance.now() >= deadline)
            throw Error('D_ENTRY_NAVIGATION_RETIRED');
        },
        release,
      };
    } catch (error) {
      release();
      throw error;
    } finally {
      stop[Symbol.dispose]();
      pending.delete(claimId);
    }
  });
}

/** Web transports only to its fixed Worker. The Worker decodes and authorizes
 * EVERY logical Mux open; this is never a browser-to-guest opaque WS tunnel. */
export function createDEntryNativeGateway({
  port,
  probe = fetch,
  connect = connectWorkerSocket,
  publishAccount,
  sendLoginFrame,
}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error('INVALID_LOOPBACK_PORT');
  // A fully injected relay supplies its own admission and transport. Its
  // rc.2 stream uses the injected contract unless it supplies a publisher.
  // The mode is fixed at construction, before any browser or Worker traffic.
  const publish =
    publishAccount ??
    (probe === fetch || connect === connectWorkerSocket
      ? publishDEntryAccountOutput
      : undefined);
  const forwardLoginFrame =
    sendLoginFrame ??
    (probe === fetch || connect === connectWorkerSocket
      ? sendCurrentLoginFrame
      : undefined);
  const webPublicationSecret =
    process.env.ALLRICE_D_ENTRY_WEB_PUBLICATION_SECRET?.trim();
  const wss = new WebSocketServer({ noServer: true });
  const work = createPendingWork(),
    owners = new Map();
  const interruptedRoots = new Map();
  const cleanupErrors = [];
  let stopping = false,
    closing;
  const matches = (request) =>
    ['/api/v1/d-entry/native-mux', '/api/v1/d-entry/account-mux'].includes(
      request.url?.split('?')[0],
    );
  return {
    matches,
    upgrade(request, socket, head) {
      if (stopping) {
        socket.destroy();
        return Promise.resolve();
      }
      let worker, peer, response, workerClosed, closeDeadline, stopKeepalive;
      const abort = new AbortController();
      const browserClosed = new Promise((resolve) =>
        socket.once('close', resolve),
      );
      const rejectHttp = (status, frozenLogin) => {
        const problem = frozenLogin && accountDisabledReply(frozenLogin);
        const body = problem ? JSON.stringify(problem.body) : '';
        const headers = problem
          ? Object.entries(problem.headers)
              .map(([name, value]) => name + ': ' + value + '\r\n')
              .join('')
          : '';
        return Promise.race([
          new Promise((resolve) =>
            socket.end(
              `HTTP/1.1 ${status} Unavailable\r\nConnection: close\r\n` +
                headers +
                'Content-Length: ' +
                Buffer.byteLength(body) +
                '\r\n\r\n' +
                body,
              resolve,
            ),
          ),
          browserClosed,
        ]);
      };
      const stop = (reason) =>
        abort.abort(reason instanceof Error ? reason : undefined);
      socket.once('close', stop);
      socket.on('error', stop);
      const terminate = () => {
        abort.abort();
        peer?.terminate();
        worker?.terminate();
        socket.destroy();
      };
      owners.set(socket, {
        terminate,
        notify() {
          stopKeepalive?.();
          if (!peer) terminate();
          else if (peer.readyState === WebSocket.OPEN) peer.close(1012);
        },
      });
      return work.run(async () => {
        let closingBrowserForWorkerFailure = false;
        let rejection = 403;
        let rejectedLogin;
        try {
          if (stopping) throw Error('D_ENTRY_STOPPING');
          const origin = new URL(String(request.headers.origin));
          if (
            origin.origin !== request.headers.origin ||
            origin.host !== request.headers.host ||
            (origin.protocol !== 'https:' &&
              !(
                origin.protocol === 'http:' &&
                ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)
              )) ||
            request.headers['sec-fetch-site'] === 'cross-site' ||
            request.method !== 'GET' ||
            !matches(request)
          )
            throw Error('D_ENTRY_ORIGIN');
          const url = new URL(request.url, origin);
          const account = url.pathname === '/api/v1/d-entry/account-mux';
          const page = !account && url.searchParams.has('carrier');
          const protocols = request.headers['sec-websocket-protocol']
            ?.split(',')
            .map((value) => value.trim());
          const wantsReconnect =
            page && protocols?.includes(dEntryPageReconnectProtocol) === true;
          if (page) rejection = 400;
          if (
            [...url.searchParams.keys()].some(
              (key) => url.searchParams.getAll(key).length !== 1,
            )
          )
            throw Error('D_ENTRY_SELECTORS');
          const selectors = Object.fromEntries(url.searchParams);
          const { organizationId, ...selection } = selectors;
          const accountSelectors = account
            ? {
                accountId: UuidSchema.parse(selectors.accountId),
                organizationId: UuidSchema.parse(organizationId),
                workspaceId: UuidSchema.parse(selectors.workspaceId),
              }
            : undefined;
          const brandMedia = account && selectors.brandMedia === '1';
          const displaySnapshots =
            account && selectors.displaySnapshots === '1';
          const publicationPeer = account && publish ? randomUUID() : undefined;
          if (
            account &&
            (Object.keys(selectors).length !==
              3 + Number(brandMedia) + Number(displaySnapshots) ||
              protocols)
          )
            throw Error('D_ENTRY_ACCOUNT_SELECTORS');
          const input = accountSelectors
            ? {
                organizationId: accountSelectors.organizationId,
                selection: { workspaceId: accountSelectors.workspaceId },
              }
            : page
              ? (() => {
                  const {
                    carrier,
                    organizationId,
                    scopeId,
                    warm,
                    ...selection
                  } = DEntryPageMuxQuerySchema.parse(selectors);
                  return { carrier, organizationId, selection, scopeId, warm };
                })()
              : DEntryNativeOwnerRequestSchema.parse({
                  organizationId,
                  selection,
                });
          if (input.warm && (input.scopeId || !input.selection.threadId))
            throw Error('D_ENTRY_WARM_SELECTION');
          if (!account && !page && !input.selection.threadId)
            throw Error('D_ENTRY_THREAD_REQUIRED');
          // This name is the existing Web session cookie (identity/session.ts),
          // not a native Cookie. The actual Web probe and Worker authenticate it.
          rejection = 401;
          const token = readBrowserSessionCookie(request.headers.cookie);
          if (!token) throw Error('D_ENTRY_SESSION_REQUIRED');
          rejection = 503;
          // Only our own Web loopback receives the original browser Cookie;
          // portal and current tenant authentication stays at its normal owner.
          const probeUrl = accountSelectors
            ? '/api/v1/d-entry/account/admission?' +
              new URLSearchParams(accountSelectors)
            : page
              ? `/api/v1/d-entry/identity?${new URLSearchParams(input.selection)}`
              : '/api/v1/d-entry/native-owner';
          response = await probe(`http://127.0.0.1:${port}${probeUrl}`, {
            method: page || account ? 'GET' : 'POST',
            redirect: 'error',
            signal: abort.signal,
            headers: {
              host: request.headers.host,
              origin: request.headers.origin,
              cookie: request.headers.cookie ?? '',
              'content-type': 'application/json',
              'x-allrice-organization-id': input.organizationId,
              'x-allrice-workspace-id': input.selection.workspaceId,
            },
            ...(!page && !account && { body: JSON.stringify(input.selection) }),
          });
          if (!response.ok) {
            const status = [401, 403, 404].includes(response.status)
              ? response.status
              : 503;
            const frozenLogin =
              status === 403 &&
              response.headers.get(sessionRevocationReasonHeader) ===
                accountDisabledCode
                ? UuidSchema.safeParse(
                    response.headers.get(accountEntrySessionHeader),
                  ).data
                : undefined;
            await rejectHttp(status, frozenLogin);
            return;
          }
          const result = account ? undefined : await response.json();
          const mount =
            page || account ? undefined : DEntryMountSchema.parse(result.mount);
          const identity =
            accountSelectors ??
            mount?.identity ??
            DEntryIdentityResultSchema.parse(result).identity;
          if (
            !account &&
            (identity.organizationId !== input.organizationId ||
              identity.workspaceId !== input.selection.workspaceId ||
              identity.employeeInstanceId !==
                input.selection.employeeInstanceId ||
              identity.threadId !== (input.selection.threadId ?? null) ||
              (mount && mount.executionGeneration !== '4.0'))
          )
            throw Error('D_ENTRY_BINDING');
          let login;
          const accountLogin = account
            ? UuidSchema.safeParse(
                response.headers.get(accountEntrySessionHeader),
              ).data
            : undefined;
          if (!account && forwardLoginFrame) {
            login = {
              loginSessionId: UuidSchema.parse(
                response.headers.get(accountEntrySessionHeader),
              ),
              personId: identity.personId,
              organizationId: identity.organizationId,
              workspaceId: identity.workspaceId,
              requireExecution: true,
              sources: [
                {
                  employeeInstanceId: identity.employeeInstanceId,
                  employeeRevision: identity.employeeRevision,
                  employeeVersionId: identity.employeeVersionId,
                  ...(identity.threadId && { threadId: identity.threadId }),
                },
              ],
            };
          }
          const base = new URL(
            process.env.ALLRICE_WORKER_INTERNAL_URL?.trim() ||
              `http://127.0.0.1:${process.env.ALLRICE_WORKER_PORT ?? '3101'}`,
          );
          if (
            !['http:', 'https:'].includes(base.protocol) ||
            base.username ||
            base.password ||
            base.search ||
            base.hash
          )
            throw Error('D_ENTRY_WORKER');
          const target = new URL(
            account
              ? '/internal/d-entry/account/mux'
              : '/internal/d-entry/native-mux',
            base,
          );
          target.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
          target.search = new URLSearchParams(
            accountSelectors ?? {
              organizationId: identity.organizationId,
              ...input.selection,
              ...(page && { carrier: 'page' }),
              ...(input.scopeId && { scopeId: input.scopeId }),
              ...(input.warm && { warm: input.warm }),
            },
          ).toString();
          if (brandMedia) target.searchParams.set('brandMedia', '1');
          if (displaySnapshots)
            target.searchParams.set('displaySnapshots', '1');
          const portalDeadline =
            account && response.headers.get(accountPortalDeadlineHeader);
          const accountKind = account
            ? DEntryAccountPublicationSchema.shape.accountKind.parse(
                response.headers.get(accountPublicationKindHeader) ?? undefined,
              )
            : undefined;
          if (account && deploymentPortal() && !accountKind) {
            await rejectHttp(403);
            return;
          }
          // Sign only the internal account relay that installs the final PG
          // publication gate. The browser's upgrade headers never supply this.
          const webPublicationSignature =
            publicationPeer &&
            webPublicationSecret &&
            webPublicationSecret.length >= 32 &&
            ['127.0.0.1', '[::1]'].includes(target.hostname)
              ? createHmac('sha256', webPublicationSecret)
                  .update(
                    JSON.stringify([
                      webPublicationHeader,
                      target.pathname + target.search,
                      publicationPeer,
                      token,
                      accountKind,
                      portalDeadline,
                    ]),
                  )
                  .digest('hex')
              : undefined;
          abort.signal.throwIfAborted();
          worker = connect(target, {
            headers: {
              authorization: `Bearer ${token}`,
              ...(publicationPeer && {
                [accountPublicationPeerHeader]: publicationPeer,
              }),
              ...(webPublicationSignature && {
                [webPublicationHeader]: webPublicationSignature,
              }),
              ...(accountKind && {
                [accountPublicationKindHeader]: accountKind,
              }),
              ...(portalDeadline && {
                [accountPortalDeadlineHeader]: portalDeadline,
              }),
              ...(page &&
                protocols?.includes(dEntryDirectoryProtocol) && {
                  [dEntryDirectoryProtocolHeader]: dEntryDirectoryProtocol,
                }),
              ...(wantsReconnect && {
                [dEntryPageReconnectHeader]: dEntryPageReconnectProtocol,
              }),
            },
            followRedirects: false,
          });
          const messages = (ws) =>
            on(ws, 'message', {
              signal: abort.signal,
              close: ['close'],
              highWaterMark: 1,
              lowWaterMark: 1,
            });
          let accountCloseCode = 1000;
          let accountCloseLogin;
          let firstCloseCause;
          const noteClose = (cause) => (firstCloseCause ??= cause);
          const connectionRef = account
            ? createHash('sha256')
                .update(publicationPeer ?? randomUUID())
                .digest('hex')
                .slice(0, 16)
            : undefined;
          let requestedCloseCode;
          let firstDownlinkFailure;
          let publishedRoot;
          let downlinkFrame;
          const closeAccountPeer = (code, reason) => {
            if (peer?.readyState !== WebSocket.OPEN) return;
            requestedCloseCode = code;
            peer.close(code, reason);
            // A paused browser can indefinitely hold a pending send or a
            // close handshake. Retire both hops when the grace expires.
            closeDeadline ??= setTimeout(terminate, 500).unref();
          };
          const noteDownlinkFailure = (
            error,
            isolated,
            stage,
            claimTiming,
            frameLog = downlinkFrame,
          ) => {
            const { streamId, enqueued, sentBytes, started, seatReceipt } =
              frameLog ?? {};
            const sqlState = error?.code ?? error?.cause?.code;
            const failure = {
              phase: stage ?? frameLog?.phase ?? 'read',
              streamRef:
                streamId &&
                createHash('sha256')
                  .update(connectionRef)
                  .update(streamId)
                  .digest('hex')
                  .slice(0, 16),
              singleStream: Boolean(streamId),
              ...(seatReceipt && { seatReceipt }),
              isolated,
              enqueued: Boolean(enqueued),
              sentBytes: sentBytes === true ? true : enqueued ? null : false,
              budgetConsumedMs:
                started === undefined
                  ? 0
                  : Math.round(globalThis.performance.now() - started),
              ...(claimTiming && {
                claimTiming: Object.fromEntries(
                  ['offerSendMs', 'webWaitMs', 'guestWaitMs'].flatMap((key) =>
                    Number.isSafeInteger(claimTiming[key]) &&
                    claimTiming[key] >= 0
                      ? [[key, claimTiming[key]]]
                      : [],
                  ),
                ),
              }),
              ...(['40P01', '55P03', '40001', '57014'].includes(sqlState) && {
                sqlState,
              }),
            };
            firstDownlinkFailure ??= failure;
            console.info('[d-entry] account downlink failed', {
              connectionRef,
              ...failure,
            });
          };
          const publicationStop = new AbortController();
          const publicationSignal = globalThis.AbortSignal.any([
            abort.signal,
            publicationStop.signal,
          ]);
          const publishSocket = (proof, enqueue, streamTerminal, options) =>
            publishDEntryAccountSocketOutput(
              publish,
              proof,
              token,
              publicationSignal,
              enqueue,
              streamTerminal,
              options,
            );
          // Subscribe before Worker Upgrade can deliver its first frame.
          // History SQL checks must leave follow and revocation controls free.
          // A short-lived claim starts only when its stream and browser can write.
          const followClaims = new Map();
          const followOffers = new Map();
          const streamDeliveries = new Map();
          const streamBacklog = new Map();
          const browserWrites = new Set();
          let seatAnnouncementPending = false;
          function offerReadyClaims() {
            if (
              !peer ||
              publicationSignal.aborted ||
              accountCloseCode !== 1000 ||
              peer.readyState !== WebSocket.OPEN ||
              worker.readyState !== WebSocket.OPEN ||
              seatAnnouncementPending ||
              browserWrites.size
            )
              return;
            const now = globalThis.performance.now();
            for (const [id, offer] of followOffers) {
              if (now - offer.received >= accountPublicationClaimMaxMs) {
                followOffers.delete(id);
                continue;
              }
              if (streamBacklog.has(offer.streamId)) continue;
              followOffers.delete(id);
              followClaims.set(id, { started: now, streamId: offer.streamId });
              worker.ping(
                accountPublicationClaimPrefix + id,
                undefined,
                (error) => {
                  if (error) loseWorker(error);
                },
              );
            }
          }
          const accountFrames = account ? new EventEmitter() : undefined;
          const accountDownlink =
            accountFrames &&
            on(accountFrames, 'message', {
              signal: abort.signal,
              close: ['close'],
            });
          let queuedFrames = 0;
          let queuedBytes = 0;
          const sharedStreams = new Map();
          const deniedStreams = new Map();
          const retiredAccessStreams = new Map();
          let managedSeats = false;
          const closeAccountFrames = () => accountFrames.emit('close');
          let pendingRevocation;
          const deliverRevocation = () => {
            if (!pendingRevocation || peer?.readyState !== WebSocket.OPEN)
              return;
            const terminal = pendingRevocation;
            pendingRevocation = undefined;
            peer.send(terminal, { binary: false });
            closeAccountPeer(4403);
          };
          const receiveAccountFrame = (message, binary) => {
            if (abort.signal.aborted) return;
            const revoked = readAccountRevocation(message, binary);
            if (revoked) {
              if (accountCloseCode === 4401) return;
              noteClose('worker-revoked');
              accountCloseCode = 4403;
              pendingRevocation =
                accountFramePrefix + JSON.stringify({ type: 'revoked' });
              deliverRevocation();
              return;
            }
            try {
              if (
                publicationPeer &&
                !binary &&
                Buffer.isBuffer(message) &&
                message
                  .toString('ascii', 0, followControlPrefix.length)
                  .startsWith(followControlPrefix)
              ) {
                // Terminal frames follow the data path and its final gate.
                const suffix = message.toString(
                  'ascii',
                  followControlPrefix.length,
                  followControlPrefix.length + 8,
                );
                if (suffix.startsWith('offer"') || suffix === 'release"') {
                  const {
                    type,
                    peer: claimedPeer,
                    id,
                    streamId,
                  } = JSON.parse(message.toString());
                  const claimId = UuidSchema.parse(id);
                  if (claimedPeer !== publicationPeer)
                    throw Error('D_ENTRY_PUBLICATION_CLAIM');
                  if (type === 'follow-publication-release') {
                    followClaims.delete(claimId);
                    followOffers.delete(claimId);
                    return;
                  }
                  if (
                    followClaims.has(claimId) ||
                    followOffers.has(claimId) ||
                    (streamId !== undefined &&
                      (typeof streamId !== 'string' ||
                        !streamId.length ||
                        streamId.length > 256))
                  )
                    throw Error('D_ENTRY_PUBLICATION_CLAIM');
                  const now = globalThis.performance.now();
                  for (const [pending, { started }] of followClaims) {
                    if (
                      now - started <
                      accountPublicationClaimMaxMs + accountPublicationPinMaxMs
                    )
                      break;
                    followClaims.delete(pending);
                  }
                  const pendingClaims = followClaims.size + followOffers.size;
                  if (pendingClaims >= 32) {
                    console.info('[d-entry] account follow claim queue full', {
                      connectionRef,
                      pendingClaims,
                    });
                    return;
                  }
                  followOffers.set(claimId, { streamId, received: now });
                  offerReadyClaims();
                  return;
                }
              }
            } catch (error) {
              if (!abort.signal.aborted && accountFrames.listenerCount('error'))
                accountFrames.emit('error', error);
              return;
            }
            let frame;
            let streamId;
            let access;
            if (publicationPeer && !binary && !revoked) {
              try {
                frame = JSON.parse(message.toString());
                streamId = frame.pin?.streamId ?? frame.streamId;
                const firstItem = peekAccountStreamFrame(
                  frame.frame ?? frame.frames?.[0],
                );
                streamId ??= firstItem?.streamId;
                // An announcement from the bound Worker can require waiting
                // for a seat receipt before its browser publication completes.
                if (
                  !managedSeats &&
                  frame.peer === publicationPeer &&
                  typeof frame.frame === 'string' &&
                  firstItem?.streamId === accountMuxSeatStream &&
                  firstItem.type === 'item' &&
                  firstItem.value?.type === 'mux-seats' &&
                  firstItem.value.limit === accountMuxStreamLimit &&
                  frame.proof?.sources?.length === 0
                ) {
                  managedSeats = true;
                  seatAnnouncementPending = true;
                  for (const retired of retiredAccessStreams.values())
                    retired.awaitingRelease = true;
                }
                // A queued frame stays with the generation seen on receipt.
                const stream = sharedStreams.get(streamId);
                const generation = stream?.accessState ? stream : undefined;
                const retired = retiredAccessStreams.get(streamId);
                if (
                  generation ||
                  retired ||
                  deniedStreams.get(streamId) ||
                  isAccountAccessItem(firstItem)
                )
                  access = {
                    streamId,
                    generation,
                    retired,
                    waitingForRelease: generation?.reopening,
                  };
              } catch (error) {
                if (accountFrames.listenerCount('error'))
                  accountFrames.emit('error', error);
                return;
              }
              if (!isAccountStreamId(streamId)) streamId = undefined;
            }
            if (
              queuedFrames >= accountDownlinkMaxQueuedFrames ||
              (queuedFrames &&
                queuedBytes + message.length > accountDownlinkMaxQueuedBytes)
            ) {
              loseWorker(
                Error('D_ENTRY_ACCOUNT_DOWNLINK_OVERFLOW'),
                'downlink-overflow',
              );
              return;
            }
            if (streamId)
              streamBacklog.set(
                streamId,
                (streamBacklog.get(streamId) ?? 0) + 1,
              );
            queuedFrames++;
            queuedBytes += message.length;
            accountFrames.emit(
              'message',
              message,
              binary,
              frame,
              streamId,
              revoked,
              access,
            );
          };
          if (accountFrames) {
            worker.on('message', receiveAccountFrame);
            worker.once('close', closeAccountFrames);
          }
          // An older Worker may accept the socket without implementing
          // reconnect. Only a positive response from the fixed Worker
          // permits the browser to send the newer commands.
          let supportsReconnect = false;
          worker.once('upgrade', (reply) => {
            supportsReconnect =
              wantsReconnect &&
              reply.headers[dEntryPageReconnectHeader] ===
                dEntryPageReconnectProtocol;
          });
          workerClosed = new Promise((resolve) =>
            worker.once('close', (code, reason) => {
              if (account && code !== 1000) noteClose('worker-close');
              if (
                accountLogin &&
                code === accountDisabledSocketCode &&
                reason.toString() === accountLogin
              ) {
                accountCloseCode = code;
                accountCloseLogin = accountLogin;
              } else if (
                account &&
                accountCloseCode !== 4403 &&
                [1011, 1012, 4401, 4403].includes(code)
              )
                accountCloseCode = code;
              else if (account && code === 1006 && accountCloseCode === 1000)
                accountCloseCode = 1011;
              if (accountCloseCode !== 1000) publicationStop.abort();
              if (accountCloseCode === 1012 && peer) closeAccountPeer(1012);
              resolve();
            }),
          );
          const terminateWorker = () => worker.terminate();
          abort.signal.addEventListener('abort', terminateWorker, {
            once: true,
          });
          function loseWorker(reason, cause = 'worker-error') {
            if (
              account &&
              !abort.signal.aborted &&
              peer?.readyState === WebSocket.OPEN
            ) {
              noteClose(cause);
              if (accountCloseCode === 1000) accountCloseCode = 1011;
              closingBrowserForWorkerFailure = true;
              closeAccountPeer(accountCloseCode);
            }
            stop(reason);
          }
          // Let an accepted page owner forward its exact closed/end frames
          // already delivered before the Worker WebSocket close event.
          if ((!page && !account) || input.scopeId) worker.once('close', stop);
          worker.on('error', loseWorker);
          if (page || account)
            worker.once('unexpected-response', (_, response) => {
              if ([400, 401, 403, 404, 503].includes(response.statusCode))
                rejection = response.statusCode;
              if (
                accountLogin &&
                rejection === 403 &&
                response.headers[sessionRevocationReasonHeader] ===
                  accountDisabledCode &&
                response.headers[accountEntrySessionHeader] === accountLogin
              )
                rejectedLogin = accountLogin;
              response.resume();
              stop();
            });
          try {
            if (worker.readyState !== WebSocket.OPEN)
              await once(worker, 'open', { signal: abort.signal });
            abort.signal.throwIfAborted();
            peer = await new Promise((resolve, reject) => {
              let done = false;
              const cleanup = () => {
                socket.off('close', fail);
                socket.off('error', fail);
                abort.signal.removeEventListener('abort', fail);
              };
              const fail = () => {
                if (done) return;
                done = true;
                cleanup();
                reject(abort.signal.reason ?? Error('D_ENTRY_UPGRADE_CLOSED'));
              };
              socket.once('close', fail);
              socket.once('error', fail);
              abort.signal.addEventListener('abort', fail, { once: true });
              if (abort.signal.aborted) {
                fail();
                return;
              }
              try {
                if (wantsReconnect) {
                  request.headers['sec-websocket-protocol'] = supportsReconnect
                    ? dEntryPageReconnectProtocol
                    : protocols?.includes(dEntryDirectoryProtocol)
                      ? dEntryDirectoryProtocol
                      : undefined;
                }
                wss.handleUpgrade(request, socket, head, (ws) => {
                  if (done) {
                    ws.terminate();
                    return;
                  }
                  done = true;
                  cleanup();
                  resolve(ws);
                });
              } catch (error) {
                done = true;
                cleanup();
                reject(error);
              }
            });
            if (account) {
              offerReadyClaims();
              peer.once('close', (code) => {
                if (
                  publishedRoot &&
                  !stopping &&
                  (!firstCloseCause ||
                    firstCloseCause === 'browser-pong-timeout') &&
                  !requestedCloseCode &&
                  (code === 1006 || code === 1011)
                ) {
                  if (interruptedRoots.size >= 256)
                    interruptedRoots.delete(
                      interruptedRoots.keys().next().value,
                    );
                  interruptedRoots.set(publishedRoot.key, {
                    connectionRef,
                    at: globalThis.performance.now(),
                  });
                  recordThreadDiagnostic({
                    key: connectionRef,
                    scope: publishedRoot.scope,
                    source: 'ws',
                    status: 'observed',
                    code: 'WS_TRANSPORT_CLOSED',
                  });
                }
                if (code === 1000 && !firstCloseCause && !firstDownlinkFailure)
                  return;
                console.info('[d-entry] account mux closed', {
                  hop: 'web',
                  connectionRef,
                  code,
                  browserCloseCode: code,
                  requestedCloseCode,
                  cause: firstCloseCause ?? 'browser-close',
                  firstDownlinkFailure,
                });
              });
            }
            peer.once('close', stop);
            peer.on('error', stop);
            deliverRevocation();
            if (brandMedia && publicationPeer && !abort.signal.aborted)
              registerNavigationRelay(
                publicationPeer,
                token,
                accountSelectors,
                worker,
                () =>
                  accountCloseCode === 1000 &&
                  peer.readyState === WebSocket.OPEN &&
                  worker.readyState === WebSocket.OPEN,
                abort.signal,
              );
            if ((page || account) && !abort.signal.aborted) {
              // Each WebSocket hop has its own pong deadline. Control frames
              // never reach the native RPC stream or prove owner closure.
              const pongs = new Map([
                [peer, true],
                [worker, true],
              ]);
              let browserChallenge;
              const ping = (ws) => {
                pongs.set(ws, false);
                if (account && ws === peer) {
                  browserChallenge = randomBytes(16);
                  ws.ping(browserChallenge);
                } else ws.ping();
              };
              const listeners = [...pongs.keys()].map((ws) => {
                const pong = (payload) => {
                  if (account && ws === peer) {
                    if (!browserChallenge || !payload.equals(browserChallenge))
                      return;
                    browserChallenge = undefined;
                    if (
                      !abort.signal.aborted &&
                      worker.readyState === WebSocket.OPEN
                    )
                      worker.ping(accountBrowserPresencePing);
                  }
                  pongs.set(ws, true);
                };
                ws.on('pong', pong);
                return [ws, pong];
              });
              const keepalive = setInterval(() => {
                for (const [ws, answered] of pongs) {
                  if (ws.readyState !== WebSocket.OPEN) continue;
                  if (!answered) {
                    if (ws === worker && account)
                      loseWorker(undefined, 'worker-pong-timeout');
                    else {
                      if (account) noteClose('browser-pong-timeout');
                      ws.terminate();
                      stop();
                    }
                    return;
                  }
                  ping(ws);
                }
              }, 25_000);
              keepalive.unref();
              const stopPings = () => {
                clearInterval(keepalive);
                for (const [ws, pong] of listeners) ws.off('pong', pong);
                abort.signal.removeEventListener('abort', stopPings);
                stopKeepalive = undefined;
              };
              stopKeepalive = stopPings;
              abort.signal.addEventListener('abort', stopPings, { once: true });
              if (account) ping(peer);
            }
            let publishedDirectory;
            let publicationIdentity;
            function rememberPublicationIdentity(proof) {
              publicationIdentity ??= {
                personId: proof.personId,
                loginSessionId: proof.loginSessionId,
                owner: proof.owner,
              };
            }
            function assertPublicationIdentity(proof, required = false) {
              if (
                publicationIdentity
                  ? proof.personId !== publicationIdentity.personId ||
                    proof.loginSessionId !==
                      publicationIdentity.loginSessionId ||
                    !isDeepStrictEqual(proof.owner, publicationIdentity.owner)
                  : required
              )
                throw Error('D_ENTRY_PUBLICATION_SCOPE');
            }
            const cancelStream = (streamId) => {
              if (worker.readyState === WebSocket.OPEN)
                worker.send(
                  JSON.stringify({ type: 'cancel', streamId }),
                  { binary: false },
                  () => {},
                );
            };
            function denyStream(streamId, releasedAccess = false) {
              if (publishedRoot?.streamId === streamId)
                publishedRoot = undefined;
              if (deniedStreams.size >= 256)
                deniedStreams.delete(deniedStreams.keys().next().value);
              deniedStreams.set(streamId, releasedAccess);
            }
            function retireAccessStream(streamId, stream) {
              if (!stream?.accessState || stream.reopening) return;
              if (retiredAccessStreams.size >= accountDownlinkMaxQueuedFrames)
                retiredAccessStreams.delete(
                  retiredAccessStreams.keys().next().value,
                );
              const retired = {
                state: stream.accessState,
                awaitingRelease: managedSeats,
              };
              retiredAccessStreams.set(streamId, retired);
              return retired;
            }
            function trackSharedStream(message) {
              try {
                const frame = parseRemoteStreamClientMessage(
                  message.toString(),
                );
                if (frame.type === 'open') {
                  deniedStreams.delete(frame.streamId);
                  const reopening =
                    frame.endpoint === 'remoteAccess/follow' &&
                    retiredAccessStreams.get(frame.streamId)
                      ?.awaitingRelease === true;
                  if (
                    sharedStreams.size < accountMuxStreamLimit &&
                    sharedAccountStreams.has(frame.endpoint)
                  ) {
                    sharedStreams.set(frame.streamId, {
                      open: message,
                      endpoint: frame.endpoint,
                      opened: false,
                      ...(frame.endpoint === 'remoteAccess/follow' && {
                        accessState: { baselineReceived: false },
                      }),
                      reopening,
                      retried: false,
                    });
                    if (reopening) {
                      denyStream(frame.streamId);
                      return false;
                    }
                  }
                  // Forwarding a new open transfers the ID to that endpoint.
                  retiredAccessStreams.delete(frame.streamId);
                } else if (frame.type === 'cancel') {
                  if (publishedRoot?.streamId === frame.streamId)
                    publishedRoot = undefined;
                  const stream = sharedStreams.get(frame.streamId);
                  retireAccessStream(frame.streamId, stream);
                  sharedStreams.delete(frame.streamId);
                  const retired = retiredAccessStreams.get(frame.streamId);
                  if (retired) retired.cancelled = true;
                  // Cancel a pending reopen locally while Worker retires the old seat.
                  if (stream?.reopening && retired) return false;
                }
              } catch {
                // Worker still owns validation of uplink frames.
              }
            }
            async function refreshPublishedDirectory(proof, previous, send) {
              const active = globalThis.AbortSignal.any([
                publicationSignal,
                globalThis.AbortSignal.timeout(1500),
              ]);
              const reply = await fetch(
                new URL('/internal/d-entry/account/status', base),
                {
                  method: 'POST',
                  redirect: 'error',
                  signal: active,
                  headers: {
                    authorization: `Bearer ${token}`,
                    'content-type': 'application/json',
                    'x-allrice-workspace-id': proof.workspaceId,
                    [accountPublicationHeader]: '1',
                    ...(accountKind && {
                      [accountPublicationKindHeader]: accountKind,
                    }),
                    ...(portalDeadline && {
                      [accountPortalDeadlineHeader]: portalDeadline,
                    }),
                  },
                  body: JSON.stringify(accountSelectors),
                },
              );
              try {
                if (reply.status === 401)
                  throw new DataAccessError('authentication_required');
                if (!reply.ok) throw Error('D_ENTRY_DIRECTORY_REFRESH');
                const received = DEntryAccountPublicationSchema.parse(
                  JSON.parse(
                    Buffer.from(
                      reply.headers.get(accountPublicationHeader) ?? '',
                      'base64url',
                    ).toString('utf8'),
                  ),
                );
                const expected = { ...proof, sources: [] };
                const directory = accountDirectorySchema.parse(
                  await reply.json(),
                );
                if (
                  !isDeepStrictEqual(received, expected) ||
                  directory.revision < previous.directory.revision ||
                  directory.workspace.organizationId !== proof.organizationId ||
                  directory.workspace.workspaceId !== proof.workspaceId ||
                  directory.workspace.viewerId !== proof.personId
                )
                  throw Error('D_ENTRY_PUBLICATION_SCOPE');
                const frame = { ...previous, directory };
                let sent;
                await publishDEntryAccountSocketOutput(
                  publish,
                  {
                    ...expected,
                    sources: accountDirectoryPublicationSources(directory),
                  },
                  token,
                  active,
                  () => {
                    active.throwIfAborted();
                    if (
                      peer.readyState !== WebSocket.OPEN ||
                      accountCloseCode !== 1000
                    )
                      throw Error('D_ENTRY_PUBLICATION_CLOSED');
                    sent = send(accountFramePrefix + JSON.stringify(frame));
                    rememberPublicationIdentity(expected);
                    void sent.catch(() => {});
                  },
                );
                await sent;
                publishedDirectory = frame;
              } finally {
                if (!reply.bodyUsed) await reply.body?.cancel();
              }
            }
            async function finishStream(frame, proof, send, cancelWorker) {
              const { streamId } = frame;
              if (deniedStreams.has(streamId)) return;
              denyStream(streamId);
              const retired = sharedStreams.get(streamId);
              const retirement = retireAccessStream(streamId, retired);
              sharedStreams.delete(streamId);
              if (cancelWorker) cancelStream(streamId);
              // The terminal receipt contains no source bytes. It still
              // requires the exact login, account and Host to be current.
              const accountProof = { ...proof, sources: [] };
              delete accountProof.delegation;
              delete accountProof.delegationTeam;
              delete accountProof.modelDisclosure;
              const discardTerminal = () => {
                if (
                  !retirement ||
                  (!retirement.cancelled &&
                    retiredAccessStreams.get(streamId) === retirement &&
                    !sharedStreams.has(streamId))
                )
                  return false;
                if (!cancelWorker)
                  assertPublicationIdentity(accountProof, true);
                return true;
              };
              let sent;
              let skipped = false;
              await publishSocket(
                accountProof,
                () => {
                  publicationSignal.throwIfAborted();
                  if (
                    peer.readyState !== WebSocket.OPEN ||
                    accountCloseCode !== 1000
                  )
                    throw Error('D_ENTRY_PUBLICATION_CLOSED');
                  if (discardTerminal()) {
                    skipped = true;
                    return;
                  }
                  sent = send(JSON.stringify(frame));
                  rememberPublicationIdentity(accountProof);
                  void sent.catch(() => {});
                },
                true,
                retirement && { isolate: true },
              ).catch((error) => {
                // PG can fail during settlement after a skipped handoff.
                if (
                  sent !== undefined ||
                  accountAccessFailureCloseCode(error) ||
                  (!skipped &&
                    !(error instanceof DEntryAccountPublicationUnavailable)) ||
                  !discardTerminal()
                )
                  throw error;
              });
              await sent;
            }
            const newFrameLog = (streamId) => ({
              phase: 'decode',
              started: globalThis.performance.now(),
              streamId:
                streamId === accountMuxSeatStream ? undefined : streamId,
              seatReceipt: streamId === accountMuxSeatStream,
              enqueued: false,
              sentBytes: false,
            });
            const forward = async (frames, to) => {
              for await (const [
                message,
                binary,
                deliveredFrame,
                frameLog,
                access,
              ] of frames) {
                // A typed account close retires the remaining downlink. Any
                // frame already handed off can finish, but queued frames must
                // never start a browser write after the Worker has fenced it.
                if (
                  to === peer &&
                  accountCloseCode !== 1000 &&
                  (accountCloseCode !== 4403 ||
                    !isAccountRevocation(message, binary))
                )
                  continue;
                if (binary) throw Error('D_ENTRY_MUX_BINARY');
                abort.signal.throwIfAborted();
                const send = (value) => {
                  const written = new Promise((resolve, reject) => {
                    if (frameLog) frameLog.enqueued = true;
                    to.send(value, { binary: false }, (error) => {
                      if (error) reject(error);
                      else {
                        if (frameLog) frameLog.sentBytes = true;
                        resolve();
                      }
                    });
                  });
                  if (frameLog) {
                    browserWrites.add(written);
                    const settled = () => {
                      browserWrites.delete(written);
                      offerReadyClaims();
                    };
                    void written.then(settled, settled);
                  }
                  return written;
                };
                if (
                  to !== peer ||
                  !publicationPeer ||
                  isAccountRevocation(message, binary)
                ) {
                  if (
                    to === worker &&
                    publicationPeer &&
                    trackSharedStream(message) === false
                  )
                    continue;
                  if (to === peer && login)
                    await forwardLoginFrame(login, abort.signal, () =>
                      send(message),
                    );
                  else await send(message);
                  continue;
                }
                const delivered =
                  deliveredFrame ?? JSON.parse(message.toString());
                let proof = DEntryAccountPublicationSchema.parse(
                  delivered.proof,
                );
                if (
                  delivered.peer !== publicationPeer ||
                  proof.owner?.accountId !== accountSelectors.accountId ||
                  proof.organizationId !== accountSelectors.organizationId ||
                  proof.workspaceId !== accountSelectors.workspaceId ||
                  proof.accountKind !== accountKind ||
                  (portalDeadline || undefined) !==
                    (proof.portalExpiresAt === undefined
                      ? undefined
                      : String(proof.portalExpiresAt))
                )
                  throw Error('D_ENTRY_PUBLICATION_SCOPE');
                const values = readAccountDelivery(delivered);
                if (access) assertPublicationIdentity(proof);
                const accessDelivery =
                  access &&
                  readAccountAccessDelivery(
                    delivered,
                    values,
                    access.streamId,
                    proof,
                  );
                if (!access && values.length > 64)
                  throw Error('D_ENTRY_PUBLICATION_SCOPE');
                const terminal =
                  delivered.type === 'follow-publication-terminal'
                    ? (accessDelivery?.terminal ??
                      parseRemoteStreamServerMessage(delivered.frame))
                    : undefined;
                if (
                  terminal &&
                  ((terminal.type !== 'end' && terminal.type !== 'error') ||
                    proof.sources.length ||
                    proof.modelDisclosure ||
                    proof.delegation ||
                    proof.delegationTeam ||
                    proof.navigation ||
                    proof.renewedAccountId ||
                    proof.brandMedia)
                )
                  throw Error('D_ENTRY_PUBLICATION_SCOPE');
                const discardAccessDelivery = () => {
                  if (
                    !access ||
                    (access.generation &&
                      !access.waitingForRelease &&
                      sharedStreams.get(access.streamId) ===
                        access.generation &&
                      !deniedStreams.has(access.streamId))
                  )
                    return false;
                  if (accessDelivery.terminal)
                    assertPublicationIdentity(proof, true);
                  return true;
                };
                if (access) {
                  const state = access.waitingForRelease
                    ? access.retired?.state
                    : (access.generation?.accessState ?? access.retired?.state);
                  if (!state || state.released)
                    throw Error('D_ENTRY_PUBLICATION_SCOPE');
                  const current = !discardAccessDelivery();
                  if (accessDelivery.kind === 'opening') {
                    if (current && state.baselineReceived)
                      throw Error('D_ENTRY_PUBLICATION_SCOPE');
                    state.baselineReceived = true;
                  } else if (
                    accessDelivery.kind === 'delta' &&
                    !(current
                      ? access.generation.opened
                      : state.baselineReceived)
                  )
                    throw Error('D_ENTRY_PUBLICATION_SCOPE');
                  if (!current) continue;
                }
                if (terminal) {
                  frameLog.streamId = terminal.streamId;
                  if (terminal.type === 'error') {
                    const stage = terminal.error.details?.stage;
                    noteDownlinkFailure(
                      undefined,
                      true,
                      followFailureStages.has(stage)
                        ? stage
                        : 'follow-terminal',
                      stage === 'follow-claim-timeout'
                        ? terminal.error.details?.claimTiming
                        : undefined,
                      frameLog,
                    );
                  }
                  frameLog.phase = 'stream-terminal';
                  await finishStream(terminal, proof, send, false);
                  continue;
                }
                const {
                  frames: batchFrames,
                  frame: singleFrame,
                  streamId,
                } = delivered;
                frameLog.phase = 'publication';
                let deadline = Infinity;
                let pinnedStreamId;
                let activity;
                let webOnlyPublication = false;
                let modelDisclosure = proof.modelDisclosure;
                if (delivered.pin !== undefined) {
                  if (modelDisclosure) throw Error('D_ENTRY_PUBLICATION_SCOPE');
                  if (delivered.pin.modelDisclosure !== undefined) {
                    if (batchFrames || values.length !== 1)
                      throw Error('D_ENTRY_PUBLICATION_SCOPE');
                    modelDisclosure = DEntryModelDisclosureSchema.parse(
                      delivered.pin.modelDisclosure,
                    );
                  }
                  frameLog.phase = 'pin-receipt';
                  const id = UuidSchema.parse(delivered.pin.id);
                  const claim = followClaims.get(id);
                  const started = claim?.started;
                  followClaims.delete(id);
                  const {
                    observedMs = 0,
                    remainingMs,
                    streamId: boundStream,
                    activity: activityPin,
                    webOnly,
                  } = delivered.pin;
                  if (
                    !Number.isSafeInteger(observedMs) ||
                    observedMs < 0 ||
                    observedMs > accountPublicationClaimMaxMs ||
                    !Number.isSafeInteger(remainingMs) ||
                    remainingMs <= 0 ||
                    remainingMs > accountPublicationPinMaxMs ||
                    (activityPin !== undefined && activityPin !== true) ||
                    (webOnly !== undefined &&
                      (webOnly !== true ||
                        !webPublicationSignature ||
                        !boundStream ||
                        activityPin ||
                        batchFrames ||
                        proof.delegation ||
                        proof.delegationTeam)) ||
                    (claim?.streamId !== undefined &&
                      claim.streamId !== boundStream) ||
                    (batchFrames && (!activityPin || boundStream !== streamId))
                  )
                    throw Error('D_ENTRY_PUBLICATION_PIN');
                  if (boundStream !== undefined) {
                    if (
                      typeof boundStream !== 'string' ||
                      !boundStream.length ||
                      boundStream.length > 256 ||
                      !values.every((value) => {
                        const item = JSON.parse(value);
                        return (
                          item?.type === 'item' && item.streamId === boundStream
                        );
                      })
                    )
                      throw Error('D_ENTRY_PUBLICATION_SCOPE');
                    pinnedStreamId = boundStream;
                    frameLog.streamId = pinnedStreamId;
                  }
                  if ((started === undefined || activityPin) && !pinnedStreamId)
                    throw Error('D_ENTRY_PUBLICATION_PIN');
                  activity = activityPin;
                  webOnlyPublication = webOnly === true;
                  deadline =
                    started === undefined
                      ? 0
                      : started + observedMs + remainingMs;
                }
                // The ordinary Worker envelope carries a single serialized
                // DSH frame. Its inner stream ID also owns publication failure.
                const isolatedStreamId =
                  pinnedStreamId ?? streamId ?? frameLog.streamId;
                const shared = sharedStreams.get(isolatedStreamId);
                const streamFrames =
                  !access && (shared || streamId)
                    ? values.map((value) =>
                        parseRemoteStreamServerMessage(value),
                      )
                    : undefined;
                if (
                  streamFrames?.some(
                    (frame) =>
                      frame.streamId !== isolatedStreamId ||
                      isAccountAccessItem(frame),
                  )
                )
                  throw Error('D_ENTRY_PUBLICATION_SCOPE');
                const accountFrame = singleFrame?.startsWith(accountFramePrefix)
                  ? accountFrameSchema.parse(
                      JSON.parse(singleFrame.slice(accountFramePrefix.length)),
                    )
                  : undefined;
                const control = !proof.sources.length
                  ? frameLog.seatControl
                  : undefined;
                if (isolatedStreamId && deniedStreams.has(isolatedStreamId))
                  continue;
                // Legacy single-frame terminals can still be queued behind a
                // cancellation issued by this relay.
                if (!isolatedStreamId && deniedStreams.size) {
                  try {
                    if (deniedStreams.has(JSON.parse(values[0])?.streamId))
                      continue;
                  } catch {
                    // Directory and opaque frames have no stream ID.
                  }
                }
                let sent;
                frameLog.phase = 'publication';
                const item = modelDisclosure
                  ? parseRemoteStreamServerMessage(values[0])
                  : undefined;
                if (item && item.type !== 'item')
                  throw Error('D_ENTRY_PUBLICATION_SCOPE');
                if (
                  proof.modelDisclosure &&
                  (values.length !== 1 ||
                    !matchesModelProjection(item?.value, proof.modelDisclosure))
                )
                  throw Error('D_ENTRY_PUBLICATION_SCOPE');
                const enqueue = (modelVisibility) => {
                  if (discardAccessDelivery()) return;
                  publicationSignal.throwIfAborted();
                  if (
                    peer.readyState !== WebSocket.OPEN ||
                    accountCloseCode !== 1000
                  )
                    throw Error('D_ENTRY_PUBLICATION_CLOSED');
                  if (globalThis.performance.now() >= deadline)
                    throw new FollowPinExpired();
                  const releasing =
                    managedSeats && control?.type === 'stream-released';
                  const reopening =
                    releasing && sharedStreams.get(control.streamId);
                  if (releasing) {
                    if (reopening?.accessState && !reopening.reopening)
                      throw Error('D_ENTRY_PUBLICATION_SCOPE');
                    const retired = retiredAccessStreams.get(control.streamId);
                    if (retired) {
                      retired.state.released = true;
                      // Keep a bounded ID marker for source-free terminals.
                      if (!reopening?.reopening)
                        denyStream(control.streamId, true);
                    }
                    retiredAccessStreams.delete(control.streamId);
                  }
                  if (reopening?.reopening) {
                    reopening.reopening = false;
                    deniedStreams.delete(control.streamId);
                    // The protected seat acknowledgement proves the previous
                    // Worker stream ended. Keep the browser's logical seat.
                    sent = new Promise((resolve, reject) =>
                      worker.send(reopening.open, { binary: false }, (error) =>
                        error ? reject(error) : resolve(),
                      ),
                    );
                    void sent.catch(() => {});
                    return;
                  }
                  if (item && modelDisclosure) {
                    if (!modelVisibility)
                      throw Error('D_ENTRY_PUBLICATION_SCOPE');
                    const value = projectDEntryModelHistory(
                      item.value,
                      modelDisclosure,
                      modelVisibility,
                    );
                    sent = send(JSON.stringify({ ...item, value }));
                  } else sent = Promise.all(values.map(send));
                  rememberPublicationIdentity(proof);
                  // Record the baseline or terminal at handoff. The browser
                  // can cancel or reopen before the transaction returns.
                  if (accessDelivery?.kind === 'opening') {
                    access.generation.opened = true;
                  } else if (accessDelivery?.terminal) {
                    retireAccessStream(access.streamId, access.generation);
                    sharedStreams.delete(access.streamId);
                  }
                  void sent.catch(() => {});
                };
                try {
                  if (delivered.pin !== undefined) {
                    const remaining = Math.floor(
                      deadline - globalThis.performance.now(),
                    );
                    if (remaining <= 0) throw new FollowPinExpired();
                    const expiry = globalThis.AbortSignal.timeout(remaining);
                    const pinned = globalThis.AbortSignal.any([
                      publicationSignal,
                      expiry,
                    ]);
                    if (modelDisclosure) proof = { ...proof, modelDisclosure };
                    // A relayed root item still needs the pinned publisher's
                    // unsent PG failure classification at its only PG gate.
                    const publication = webOnlyPublication
                      ? publishDEntryAccountSocketOutput(
                          publish,
                          proof,
                          token,
                          pinned,
                          enqueue,
                          undefined,
                          { pinned: true, isolate: true },
                        )
                      : publish(proof, token, pinned, enqueue);
                    await publication.catch((error) => {
                      if (
                        sent === undefined &&
                        expiry.aborted &&
                        error === expiry.reason
                      )
                        throw new FollowPinExpired();
                      throw error;
                    });
                  } else
                    await publishSocket(
                      proof,
                      enqueue,
                      undefined,
                      access && { isolate: true },
                    );
                } catch (error) {
                  if (accountAccessFailureCloseCode(error)) throw error;
                  if (sent === undefined && discardAccessDelivery()) continue;
                  const sourceLost =
                    error instanceof DEntryAccountPublicationSourceDenied ||
                    error instanceof DEntryA2WriteFrozenError;
                  const observationStale =
                    error instanceof DEntryAccountPublicationStale ||
                    error instanceof DEntryAccountModelPolicyBusy;
                  const isolatedReadFailure =
                    (access || webOnlyPublication) &&
                    error instanceof DEntryAccountPublicationUnavailable;
                  const temporary =
                    error instanceof FollowPinExpired ||
                    error instanceof DEntryAccountHostLeaseBusy ||
                    isolatedReadFailure ||
                    (observationStale && proof.sources.length > 0);
                  if (
                    sent === undefined &&
                    sourceLost &&
                    proof.sources.length &&
                    accountFrame?.type === 'directory'
                  ) {
                    noteDownlinkFailure(
                      error,
                      true,
                      'directory-source',
                      undefined,
                      frameLog,
                    );
                    await refreshPublishedDirectory(proof, accountFrame, send);
                    continue;
                  }
                  if (
                    sent !== undefined ||
                    !isolatedStreamId ||
                    isolatedStreamId === accountMuxSeatStream ||
                    (!temporary && (!sourceLost || !proof.sources.length))
                  )
                    throw error;
                  if (singleFrame !== undefined && !pinnedStreamId) {
                    // An opaque or malformed frame must not cancel a stream
                    // just because JSON happened to have a streamId field.
                    if (
                      parseRemoteStreamServerMessage(singleFrame).streamId !==
                      isolatedStreamId
                    )
                      throw error;
                  }
                  const stage = sourceLost
                    ? pinnedStreamId
                      ? 'follow-source'
                      : 'stream-source'
                    : observationStale
                      ? 'stream-observation-stale'
                      : error instanceof FollowPinExpired
                        ? 'follow-pin-expired'
                        : webOnlyPublication &&
                            error instanceof
                              DEntryAccountPublicationUnavailable &&
                            error.reason !== 'host-busy'
                          ? 'publication-read-unavailable'
                          : pinnedStreamId
                            ? 'follow-host-busy'
                            : 'stream-host-busy';
                  noteDownlinkFailure(error, true, stage, undefined, frameLog);
                  // Child activity rides a shared native event/control stream.
                  // Drop an unqueued stale update without cancelling that stream.
                  if (activity) continue;
                  if (
                    shared &&
                    publishedDirectory &&
                    (sourceLost || shared.endpoint === '$events')
                  ) {
                    // Both peers discard the withdrawn root before the next
                    // native snapshot or event uses the shared catalog.
                    await refreshPublishedDirectory(
                      proof,
                      publishedDirectory,
                      send,
                    );
                  }
                  if (discardAccessDelivery()) continue;
                  if (shared?.endpoint === '$events' && shared.opened) {
                    // The event consumer lives as long as the carrier.
                    continue;
                  }
                  if (
                    shared &&
                    !shared.opened &&
                    managedSeats &&
                    !shared.retried
                  ) {
                    const next = shared.accessState
                      ? { ...shared, accessState: { baselineReceived: false } }
                      : shared;
                    next.reopening = true;
                    next.retried = true;
                    retireAccessStream(isolatedStreamId, shared);
                    sharedStreams.set(isolatedStreamId, next);
                    denyStream(isolatedStreamId);
                    cancelStream(isolatedStreamId);
                    continue;
                  }
                  frameLog.phase = 'stream-terminal';
                  await finishStream(
                    shared?.opened
                      ? { type: 'end', streamId: isolatedStreamId }
                      : {
                          type: 'error',
                          streamId: isolatedStreamId,
                          error: {
                            code: sourceLost
                              ? 'gateway/forbidden'
                              : 'gateway/unavailable',
                            message: 'ENTRY_ACTION_UNAVAILABLE',
                            details: sourceLost ? {} : { stage },
                          },
                        },
                    proof,
                    send,
                    true,
                  );
                  continue;
                }
                if (sent === undefined && discardAccessDelivery()) continue;
                frameLog.phase = 'browser-send';
                await sent;
                if (
                  sent &&
                  pinnedStreamId &&
                  !activity &&
                  proof.owner &&
                  singleFrame
                ) {
                  const opening = item ?? streamFrames?.[0];
                  const snapshot = opening?.type === 'item' && opening.value;
                  const source =
                    snapshot?.type === 'snapshot' &&
                    proof.sources.find(
                      ({ threadId, nativeSessionId }) =>
                        threadId && nativeSessionId === snapshot.header?.id,
                    );
                  if (source && !abort.signal.aborted) {
                    const scope = {
                      organizationId: proof.organizationId,
                      workspaceId: proof.workspaceId,
                      personId: proof.personId,
                      vmId: proof.owner.vmId,
                      threadId: source.threadId,
                    };
                    const key = `${proof.loginSessionId}/${proof.owner.accountId}/${scope.vmId}/${scope.threadId}`;
                    publishedRoot = { key, scope, streamId: pinnedStreamId };
                    const prior = interruptedRoots.get(key);
                    if (prior) {
                      interruptedRoots.delete(key);
                      const durationMs =
                        globalThis.performance.now() - prior.at;
                      if (durationMs <= 120_000)
                        recordThreadDiagnostic({
                          key: prior.connectionRef,
                          scope,
                          source: 'ws',
                          status: 'recovered',
                          code: 'WS_RECONNECTED',
                          durationMs,
                        });
                    }
                  }
                }
                if (
                  accountFrame?.type === 'directory' &&
                  (!publishedDirectory ||
                    accountFrame.directory.revision >=
                      publishedDirectory.directory.revision)
                )
                  publishedDirectory = accountFrame;
                if (shared && streamFrames) {
                  for (const item of streamFrames) {
                    if (item.type === 'item') shared.opened = true;
                    else if (sharedStreams.get(isolatedStreamId) === shared)
                      sharedStreams.delete(isolatedStreamId);
                  }
                }
              }
            };
            async function forwardAccount() {
              let historyDelivery;
              let seatAnnouncementDelivery;
              let failure;
              const delivering = new Set();
              function failed(error, log) {
                if (failure) return;
                failure = error;
                downlinkFrame = log;
                publicationStop.abort(error);
                if (accountFrames.listenerCount('error'))
                  accountFrames.emit('error', error);
              }
              try {
                for await (const [
                  message,
                  binary,
                  frame,
                  streamId,
                  revoked,
                  access,
                ] of accountDownlink) {
                  const log = newFrameLog(streamId);
                  if (log.seatReceipt && typeof frame?.frame === 'string') {
                    const seat = parseRemoteStreamServerMessage(frame.frame);
                    if (seat.type === 'item') log.seatControl = seat.value;
                  }
                  const releasedId =
                    log.seatControl?.type === 'stream-released'
                      ? log.seatControl.streamId
                      : undefined;
                  const released = streamDeliveries.get(releasedId);
                  const accessRelease =
                    managedSeats &&
                    (retiredAccessStreams.has(releasedId) ||
                      Boolean(sharedStreams.get(releasedId)?.accessState));
                  const firstSeatAnnouncement =
                    !seatAnnouncementDelivery &&
                    log.seatControl?.type === 'mux-seats' &&
                    log.seatControl.limit === accountMuxStreamLimit;
                  const live = Boolean(
                    frame?.pin || frame?.type === 'follow-publication-terminal',
                  );
                  const history = !live && !revoked;
                  const previous = streamId && streamDeliveries.get(streamId);
                  const delivery = Promise.all([
                    previous,
                    // Early access terminals need the identity established
                    // at the first guarded account write.
                    (history || (access && !publicationIdentity)) &&
                      historyDelivery,
                    // The browser selects legacy seat handling if a stream
                    // delivers data before the first seat announcement.
                    live && seatAnnouncementDelivery,
                    // Drain any older pinned writes for this logical stream
                    // before acknowledging a release or reopening its seat.
                    released,
                  ])
                    .then(async () => {
                      queuedFrames--;
                      queuedBytes -= message.length;
                      if (failure) return;
                      await forward(
                        [[message, binary, frame, log, access]],
                        peer,
                      );
                    })
                    .catch((error) => {
                      // Allow a typed revocation to drain when a pending
                      // application publication stops at its final fence.
                      if (
                        accountCloseCode === 4403 &&
                        !revoked &&
                        !log.enqueued
                      )
                        return;
                      failed(error, log);
                    })
                    .finally(() => {
                      delivering.delete(delivery);
                      if (streamId) {
                        const remaining = streamBacklog.get(streamId) - 1;
                        if (remaining) streamBacklog.set(streamId, remaining);
                        else streamBacklog.delete(streamId);
                        if (streamDeliveries.get(streamId) === delivery)
                          streamDeliveries.delete(streamId);
                      }
                      if (
                        accessRelease &&
                        streamDeliveries.get(releasedId) === delivery
                      )
                        streamDeliveries.delete(releasedId);
                      if (firstSeatAnnouncement)
                        seatAnnouncementPending = false;
                      offerReadyClaims();
                    });
                  delivering.add(delivery);
                  if (history) historyDelivery = delivery;
                  if (firstSeatAnnouncement)
                    seatAnnouncementDelivery = delivery;
                  if (streamId) streamDeliveries.set(streamId, delivery);
                  // Sequence later access frames after the guarded release.
                  if (accessRelease) streamDeliveries.set(releasedId, delivery);
                }
              } catch (error) {
                failure ??= error;
              }
              await Promise.allSettled(delivering);
              if (failure) throw failure;
            }
            const [, downlink] = await Promise.allSettled([
              forward(messages(peer), worker).finally(() => {
                // The Worker can close while an uplink is in flight. Let the
                // account downlink finish delivering its typed Host close.
                if (
                  !account ||
                  worker.readyState < WebSocket.CLOSING ||
                  peer.readyState !== WebSocket.OPEN
                )
                  stop();
              }),
              (accountDownlink
                ? forwardAccount()
                : forward(messages(worker), peer)
              )
                .then(async () => {
                  if (!account || abort.signal.aborted) return;
                  closeAccountPeer(accountCloseCode, accountCloseLogin);
                  await browserClosed;
                })
                .catch(async (error) => {
                  if (!account) {
                    if (
                      !abort.signal.aborted &&
                      error instanceof IdentityError &&
                      error.code === 'account_disabled'
                    ) {
                      closeAccountPeer(
                        accountDisabledSocketCode,
                        error.loginSessionId,
                      );
                      await browserClosed;
                    }
                    throw error;
                  }
                  if (abort.signal.aborted) {
                    if (
                      error !== abort.signal.reason &&
                      error !== publicationSignal.reason &&
                      error?.cause !== abort.signal.reason
                    )
                      noteDownlinkFailure(error, false);
                    throw error;
                  }
                  noteClose('downlink');
                  noteDownlinkFailure(error, false);
                  const accessClose = accountAccessFailureCloseCode(error);
                  if (
                    accessClose === accountDisabledSocketCode ||
                    accountCloseCode === accountDisabledSocketCode
                  )
                    closeAccountPeer(
                      accountDisabledSocketCode,
                      accountCloseLogin ?? error?.loginSessionId,
                    );
                  else if (accountCloseCode === 4401 || accessClose === 4401)
                    closeAccountPeer(4401);
                  else if (accountCloseCode === 4403 || accessClose === 4403)
                    closeAccountPeer(4403);
                  else if (accountCloseCode === 1012) closeAccountPeer(1012);
                  else closeAccountPeer(1011);
                  await browserClosed;
                })
                .finally(stop),
            ]);
            if (page && !input.scopeId && downlink.status === 'fulfilled') {
              // Follow the actual delivered native frames with the normal
              // browser socket handshake. Terminate would make even an exact
              // closed/end look like an incomplete local transport.
              peer.close(1000);
              await browserClosed;
            }
          } finally {
            worker.off('message', receiveAccountFrame);
            worker.off('close', closeAccountFrames);
            await accountDownlink?.return();
            abort.signal.removeEventListener('abort', terminateWorker);
          }
        } catch {
          if (!peer && !socket.destroyed && !socket.writableEnded)
            await rejectHttp(rejection, rejectedLogin);
        } finally {
          abort.abort();
          if (closingBrowserForWorkerFailure) await browserClosed;
          peer?.terminate();
          socket.destroy();
          worker?.terminate();
          const results = await Promise.allSettled([
            workerClosed,
            browserClosed,
            response && !response.bodyUsed
              ? response.body?.cancel()
              : undefined,
          ]);
          cleanupErrors.push(
            ...results.flatMap((result) =>
              result.status === 'rejected' ? [result.reason] : [],
            ),
          );
          socket.off('close', stop);
          socket.off('error', stop);
          clearTimeout(closeDeadline);
          owners.delete(socket);
        }
      });
    },
    close() {
      if (closing) return closing;
      stopping = true;
      for (const owner of owners.values()) owner.notify();
      const cleanup = setTimeout(() => {
        for (const owner of owners.values()) owner.terminate();
      }, 500).unref();
      closing = (async () => {
        await work.drain();
        await new Promise((resolve, reject) =>
          wss.close((error) => (error ? reject(error) : resolve())),
        );
        if (cleanupErrors.length)
          throw new AggregateError(
            cleanupErrors,
            'D entry Web transport close is unknown',
          );
      })().finally(() => clearTimeout(cleanup));
      return closing;
    },
  };
}
