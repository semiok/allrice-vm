import { recordThreadDiagnostic } from '@allrice/database/thread-diagnostics';
import { closeUpgradeTransports } from '../worker-shutdown.js';
import { randomUUID } from 'node:crypto';
import { on } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { z } from 'zod';
import { WebSocket, WebSocketServer } from 'ws';
import {
  REMOTE_EVENT_STREAM_PAYLOAD,
  parseRemoteStreamClientMessage,
  type RemoteStreamServerMessage,
} from '@deepseek-ai/dsh-api-gateway/stream-protocol';
import {
  RemoteError,
  isRemoteJsonValue,
} from '@deepseek-ai/dsh-typert-protocol';
import {
  DEntryPageMuxQuerySchema,
  DEntryModelDisclosureSchema,
  UuidSchema,
  dEntryDirectoryProtocol,
  dEntryDirectoryProtocolHeader,
  dEntryPageReconnectHeader,
  dEntryPageReconnectProtocol,
  DEntryPageReconnectSchema,
  DEntryPageRpcRequestSchema,
  DEntryPageUnarySchema,
  DEntryPageSwitchSchema,
  DEntryPageSkillRefreshSchema,
  sameDEntryIdentity,
  type DEntrySelectionInput,
  type DEntryPageReconnect,
} from '@allrice/contracts';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import {
  D_ENTRY_PAGE_UPLINK_BYTES,
  type DEntryPageInput,
} from '@allrice/d-entry-principal/types';
import { DataAccessError, EmployeeInstanceError } from '@allrice/database';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import {
  dEntryBearer,
  dEntryHttpProblem,
  FollowPublicationUnavailable,
} from './http.js';
import { controlTitleTargets, snapshotTitleTarget } from './native-title.js';
import { subscribeScheduleChanges } from './schedule-changes.js';
import {
  DEntryNativeRootRejected,
  DEntryNativeUnavailable,
} from './native-owner.js';
import {
  DEntryPageSwitchUnavailable,
  DEntryPageAuthorityDenied,
  isDEntryPageAuthorityWithdrawal,
  readDEntryPageAuthority,
  type DEntryPageHandle,
  type createDEntryPageRequests,
} from './principal-requests.js';

const emptyPayload = z.object({ args: z.strictObject({}) }).strict();
const pageOpenPayload = z.strictObject({
  args: z.strictObject({
    reuseEmployee: z.literal(true).optional(),
    reconnect: DEntryPageReconnectSchema.optional(),
  }),
});
const denied = () => new DataAccessError('authorization_denied');
type Frame = ReturnType<typeof parseRemoteStreamClientMessage>;
type Send = (value: RemoteStreamServerMessage) => Promise<void>;

function followedSessionId(frame: Frame) {
  if (frame.type !== 'open' || frame.endpoint !== 'session/follow') return;
  try {
    const { request } = TYPERT_REMOTE.methods['session/follow']
      .input({ strict: true })
      .create()
      .parse(
        DEntryPageRpcRequestSchema.shape.payload.parse(frame.payload).args,
      );
    const { address } = request;
    return address.kind === 'session'
      ? address.sessionId
      : address.childSessionId;
  } catch {
    // Malformed opens follow the normal per-stream error path.
  }
}

export function pageRemoteFailure(error: unknown) {
  if (error instanceof DEntryPageAuthorityDenied)
    return pageRemoteFailure(error.reason);
  if (error instanceof FollowPublicationUnavailable)
    return {
      code: 'gateway/unavailable',
      message: error.message,
      details: {
        stage: error.stage,
        ...(error.claimTiming && { claimTiming: error.claimTiming }),
      },
    };
  if (error instanceof DEntryNativeRootRejected)
    return {
      code: 'gateway/unavailable',
      message: 'ENTRY_ACTION_UNAVAILABLE',
      details: {},
    };
  if (error instanceof RemoteError)
    return { code: error.code, message: error.message, details: error.details };
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string' &&
    'message' in error &&
    typeof error.message === 'string' &&
    'details' in error &&
    isRemoteJsonValue(error.details)
  )
    return { code: error.code, message: error.message, details: error.details };
  const status = dEntryHttpProblem(error).status;
  if (status === 409)
    return {
      code: 'gateway/unavailable',
      message: 'ENTRY_ACTION_UNAVAILABLE',
      details: { status },
    };
  if (status === 401 || status === 403 || status === 404 || status === 400)
    return {
      code:
        status === 401
          ? 'gateway/unauthorized'
          : status === 400
            ? 'gateway/protocol'
            : 'gateway/forbidden',
      message: 'ENTRY_ACTION_UNAVAILABLE',
      details: {},
    };
  return {
    code: 'gateway/internal',
    message: 'PRINCIPAL_JOIN_UNKNOWN',
    details: {},
  };
}

type DroppedPage = { root: string; login: string; vmId: string; at: number };
const reconnectWindowMs = 120_000;
const followedRootSnapshot = z.object({
  type: z.literal('snapshot'),
  header: z.object({ id: z.string() }),
});
function sendTo(peer: WebSocket): Send {
  return (value) =>
    new Promise((resolve, reject) =>
      peer.send(JSON.stringify(value), (error) =>
        error ? reject(error) : resolve(),
      ),
    );
}

function openPeer(
  wss: WebSocketServer,
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
) {
  return new Promise<WebSocket>((resolve, reject) => {
    const disconnected = () => reject(new DEntryNativeUnavailable());
    socket.once('close', disconnected);
    try {
      wss.handleUpgrade(request, socket, head, (peer) => {
        socket.off('close', disconnected);
        resolve(peer);
      });
    } catch (error) {
      socket.off('close', disconnected);
      reject(error);
    }
  });
}

type OwnedPage = {
  setup: AbortController;
  stop: AbortController;
  page?: DEntryPageHandle;
  resources?: ReturnType<typeof pageStreams>;
  stopSkillChanges?: () => void;
  stopDirectoryChanges?: () => void;
  skillsChanged?: boolean;
  retired?: boolean;
  withdrawal?: { reason: unknown };
  operation: Promise<void>;
};

// These are employee-wide read streams in the existing rc.2 page profile.
// Session follow and every other stream stay with the currently issued page.
const employeeStreams = new Set([
  '$events',
  'remoteAccess/follow',
  'session/control',
  'workspace/follow',
]);

async function runOwner(
  pages: ReturnType<typeof createDEntryPageRequests>,
  token: string,
  input: {
    organizationId: string;
    selection: DEntrySelectionInput;
  },
  peer: WebSocket,
  connected: AbortSignal,
  directoryUpdates: boolean,
  reconnectAware: boolean,
  ownerScopes: Set<string>,
  reconnectingOwners: Set<string>,
  droppedPages: Map<string, DroppedPage>,
  service: AbortSignal,
) {
  const send = sendTo(peer);
  let streamId: string | undefined;
  let publishedScopeId: string | undefined;
  let firstScopeId: string | undefined;
  let reconnect: DEntryPageReconnect | undefined;
  let reconnectKey: string | undefined;
  let current: OwnedPage | undefined;
  let staged: OwnedPage | undefined;
  let transport: OwnedPage | undefined;
  let shared: ReturnType<typeof pageStreams> | undefined;
  let handoff: Promise<void> | undefined;
  let restarting: Map<string, Frame> | undefined;
  let followHandoff:
    { previousScopeId: string; targetRoot: string } | undefined;
  let terminal: Promise<void> | undefined;
  let requestedClose = false;
  const withdrawal = new AbortController();
  let revokedScopeId: string | undefined;
  let revokedStatus: 401 | 403 | undefined;
  peer.once('close', (code) => {
    const page = current?.page;
    if (
      !page?.root ||
      !publishedScopeId ||
      requestedClose ||
      revokedScopeId ||
      service.aborted ||
      (code !== 1006 && code !== 1011)
    )
      return;
    if (droppedPages.size >= 256)
      droppedPages.delete(droppedPages.keys().next().value!);
    droppedPages.set(publishedScopeId, {
      root: page.root.rootNativeSessionId,
      login: page.sessionId,
      vmId: page.vmBinding.vmId,
      at: performance.now(),
    });
    recordThreadDiagnostic({
      key: publishedScopeId,
      scope: { ...page.identity, vmId: page.vmBinding.vmId },
      source: 'ws',
      status: 'observed',
      code: 'WS_TRANSPORT_CLOSED',
    });
  });
  const notify = (error: unknown) => {
    if (!streamId || terminal || connected.aborted) return;
    const reason =
      error instanceof DEntryPageAuthorityDenied ? error.reason : error;
    terminal = send({
      type: 'error',
      streamId,
      error:
        reconnect &&
        (dEntryHttpProblem(reason).status === 401 ||
          (reason instanceof EmployeeInstanceError &&
            reason.code === 'instance_archived'))
          ? {
              code: 'gateway/forbidden',
              message:
                dEntryHttpProblem(reason).status === 401
                  ? 'ENTRY_LOGIN_REQUIRED'
                  : 'ENTRY_ACTION_UNAVAILABLE',
              details: {},
            }
          : pageRemoteFailure(error),
    });
    return terminal;
  };
  const fail = (error: unknown) => {
    if (revokedScopeId) return;
    void notify(error)
      ?.finally(() => peer.close())
      .catch(() => peer.terminate());
  };

  function withdraw(generation: OwnedPage, reason: unknown) {
    const scopeId = publishedScopeId;
    if (
      !scopeId ||
      terminal ||
      (generation !== current &&
        generation !== staged &&
        generation !== transport) ||
      !isDEntryPageAuthorityWithdrawal(reason)
    )
      return false;
    generation.withdrawal = { reason };
    if (!revokedScopeId) {
      revokedScopeId = scopeId;
      const cause =
        reason instanceof DEntryPageAuthorityDenied ? reason.reason : reason;
      const status = dEntryHttpProblem(cause).status;
      if (
        status === 401 ||
        status === 404 ||
        (cause instanceof EmployeeInstanceError &&
          cause.code === 'instance_archived')
      )
        revokedStatus = status === 401 ? 401 : 403;
      stopPages(reason);
      if (!requestedClose) withdrawal.abort();
    }
    return true;
  }

  function begin(
    selection: DEntrySelectionInput,
    publish: (generation: OwnedPage, page: DEntryPageHandle) => Promise<void>,
    previous?: DEntryPageHandle,
    borrowable = true,
  ) {
    const setup = new AbortController();
    const stop = new AbortController();
    const signal = AbortSignal.any([connected, setup.signal]);
    const generation: OwnedPage = {
      setup,
      stop,
      operation: pages.own(
        token,
        { organizationId: input.organizationId, selection },
        signal,
        stop.signal,
        async (page) => {
          stop.signal.throwIfAborted();
          page.signal.throwIfAborted();
          generation.page = page;
          await publish(generation, page);
        },
        (error) => {
          if (stop.signal.aborted) return;
          if (!withdraw(generation, error) && !requestedClose) fail(error);
        },
        previous,
        (requestId, threadId) => {
          if (current !== generation || !streamId || requestedClose) return;
          void Promise.resolve()
            .then(() =>
              switchThread(
                { type: 'switch', requestId, threadId },
                streamId!,
                true,
              ),
            )
            .catch(fail);
        },
        borrowable,
        reconnect && {
          ...reconnect,
          priorScopeIsActive: () => {
            if (!reconnect || reconnectKey) return false;
            const key = reconnect.sessionId + '/' + reconnect.scopeId;
            if (
              ownerScopes.has(reconnect.scopeId) ||
              reconnectingOwners.has(key)
            )
              return true;
            // Keep owning the attempt even if its opened reply never got to
            // the browser. The sibling employee/root opens share this claim.
            reconnectKey = key;
            reconnectingOwners.add(key);
            return false;
          },
        },
        () => {
          generation.retired = true;
        },
      ),
    };
    return generation;
  }

  function endPage(generation: OwnedPage | undefined, reason?: unknown) {
    generation?.stopSkillChanges?.();
    generation?.stopDirectoryChanges?.();
    generation?.stop.abort(reason);
    if (!generation?.page) generation?.setup.abort(reason);
  }

  function stopPages(reason: unknown) {
    endPage(current, reason);
    endPage(staged, reason);
    endPage(transport, reason);
  }

  async function join(generation: OwnedPage | undefined, retiring = false) {
    if (!generation) return;
    const [streams, scope] = await Promise.allSettled([
      generation.resources?.close(),
      generation.operation,
    ]);
    if (streams.status === 'rejected') throw streams.reason;
    if (scope.status === 'rejected') {
      const intentional =
        (generation.setup.signal.aborted &&
          scope.reason === generation.setup.signal.reason) ||
        (generation.stop.signal.aborted &&
          scope.reason === generation.stop.signal.reason);
      const revoked =
        (generation.withdrawal &&
          scope.reason === generation.withdrawal.reason) ||
        (generation.stop.signal.aborted &&
          scope.reason instanceof DEntryPageAuthorityDenied);
      if (!intentional && !revoked && !(retiring && generation.retired))
        throw scope.reason;
    }
  }

  function mount(generation: OwnedPage, page: DEntryPageHandle) {
    generation.resources = pageStreams(
      page,
      send,
      AbortSignal.any([connected, generation.stop.signal, page.signal]),
      Boolean(shared),
      undefined,
      () => {
        if (!reconnectKey || !reconnect || generation !== current) return;
        const prior = droppedPages.get(reconnect.scopeId);
        if (!prior) return;
        const durationMs = performance.now() - prior.at;
        if (durationMs > reconnectWindowMs) {
          droppedPages.delete(reconnect.scopeId);
          return;
        }
        if (
          connected.aborted ||
          page.signal.aborted ||
          prior.root !== page.root?.rootNativeSessionId ||
          prior.login !== page.sessionId ||
          prior.vmId !== page.vmBinding.vmId
        )
          return;
        droppedPages.delete(reconnect.scopeId);
        recordThreadDiagnostic({
          key: reconnect.scopeId,
          scope: { ...page.identity, vmId: page.vmBinding.vmId },
          source: 'ws',
          status: 'recovered',
          code: 'WS_RECONNECTED',
          durationMs,
        });
      },
    );
    current = generation;
    if (directoryUpdates)
      generation.stopDirectoryChanges = page.subscribeDirectoryChanges?.(() => {
        const scopeId = page.scope.opened.scopeId;
        if (
          !streamId ||
          generation !== current ||
          scopeId !== publishedScopeId ||
          requestedClose ||
          generation.stop.signal.aborted
        )
          return;
        // Directory refresh is advisory and never tears down the page carrier.
        void send({
          type: 'item',
          streamId,
          value: { type: 'directory-changed', scopeId },
        }).catch(() => {});
      });
    generation.stopSkillChanges = page.scope.subscribeSkillChanges?.(() => {
      if (
        !streamId ||
        generation !== current ||
        requestedClose ||
        generation.stop.signal.aborted ||
        generation.skillsChanged
      )
        return;
      generation.skillsChanged = true;
      void send({
        type: 'item',
        streamId,
        value: { type: 'skills-changed', scopeId: page.scope.opened.scopeId },
      }).catch(fail);
    });
  }

  function sharedStreams(employee: DEntryPageHandle) {
    return pageStreams(
      employee,
      send,
      AbortSignal.any([connected, employee.signal]),
      false,
      // Control events cross thread handoffs. Project titles only through
      // the live thread's guarded root lookup.
      (id) => current?.page?.requestNativeTitle(id),
    );
  }

  function switchThread(
    command: ReturnType<typeof DEntryPageSwitchSchema.parse>,
    id: string,
    direct = false,
  ) {
    const previous = current;
    const previousPage = previous?.page;
    if (!previousPage || staged || requestedClose) throw denied();
    previousPage.signal.throwIfAborted();
    const decline = () => {
      recordThreadDiagnostic({
        key: command.requestId,
        scope: {
          ...previousPage.identity,
          threadId: null,
          vmId: previousPage.vmBinding.vmId,
        },
        source: 'entry',
        status: 'failed',
        code: 'NATIVE_SESSION_CHANGE_FAILED',
      });
      return send({
        type: 'item',
        streamId: id,
        value: { type: 'switch-unavailable', requestId: command.requestId },
      });
    };
    if (command.threadId === previousPage.identity.threadId) return decline();
    const reserved = previousPage.reserveThreadSwitch(
      command.requestId,
      command.threadId,
      direct,
    );
    if (!reserved) return decline();
    staged = begin(
      { ...input.selection, threadId: command.threadId },
      async (generation, page) => {
        const root = page.root;
        if (!root) throw denied();
        // A normal handoff must not abort a native create/fork after dispatch.
        await reserved.drained;
        // New authority is watching before the old registration is fenced.
        // No stream or unary from the old document can use this new scope ID.
        await readDEntryPageAuthority(() =>
          previousPage.assertCurrent(
            AbortSignal.any([connected, generation.stop.signal]),
          ),
        );
        generation.stop.signal.throwIfAborted();
        page.signal.throwIfAborted();
        const retiring = shared
          ? previous.resources?.retire(root.rootNativeSessionId)
          : undefined;
        restarting = new Map(
          retiring?.pending.map((opening) => [opening.streamId, opening]),
        );
        if (shared)
          followHandoff = {
            previousScopeId: previousPage.scope.opened.scopeId,
            targetRoot: root.rootNativeSessionId,
          };
        endPage(previous);
        try {
          await join(previous);
        } catch (error) {
          // The new page's admission result cannot attest the previous join.
          throw new AggregateError([error], 'PRINCIPAL_JOIN_UNKNOWN', {
            cause: error,
          });
        }
        generation.stop.signal.throwIfAborted();
        await readDEntryPageAuthority(() => page.assertCurrent(page.signal));
        page.signal.throwIfAborted();
        generation.stop.signal.throwIfAborted();
        connected.throwIfAborted();
        mount(generation, page);
        staged = undefined;
        const published = send({
          type: 'item',
          streamId: id,
          value: {
            type: 'switched',
            requestId: command.requestId,
            threadId: command.threadId,
            scopeId: page.scope.opened.scopeId,
            nativeSessionId: root.rootNativeSessionId,
            ...(retiring?.end.length && { retiredStreams: retiring.end }),
          },
        });
        for (const opening of restarting.values())
          generation.resources?.accept(opening);
        restarting = undefined;
        publishedScopeId = page.scope.opened.scopeId;
        await published;
      },
      previousPage,
    );
    // Wait only for publication. The stage operation itself stays owned until
    // its authorization is revoked or the next generation joins it.
    const generation = staged;
    handoff = generation.operation
      .catch(async (error: unknown) => {
        if (requestedClose || connected.aborted) return;
        if (
          error instanceof DEntryPageSwitchUnavailable &&
          staged === generation
        ) {
          staged = undefined;
          handoff = undefined;
          await decline();
        } else if (
          !generation.stop.signal.aborted &&
          (!(error instanceof DEntryPageAuthorityDenied) ||
            !withdraw(generation, error))
        )
          fail(error);
      })
      .finally(reserved.release);
    void handoff.catch(fail);
    // Publication marks completion below at the mount; handoff owns a
    // rejection listener until the generation itself terminates.
  }

  async function joinPages(retiring = false) {
    const generations = new Set([transport, current, staged]);
    const results = await Promise.allSettled([
      shared?.close(),
      ...[...generations].map((generation) => join(generation, retiring)),
    ]);
    for (const result of results)
      if (result.status === 'rejected') throw result.reason;
  }

  try {
    for await (const [message, binary] of on(peer, 'message', {
      signal: AbortSignal.any([connected, withdrawal.signal]),
      close: ['close'],
      highWaterMark: 1,
      lowWaterMark: 1,
    })) {
      if (binary) throw denied();
      const decoded: unknown = JSON.parse(String(message));
      const pageScopeId =
        decoded && typeof decoded === 'object' && 'pageScopeId' in decoded
          ? decoded.pageScopeId
          : undefined;
      if (decoded && typeof decoded === 'object' && 'pageScopeId' in decoded)
        delete decoded.pageScopeId;
      const frame = parseRemoteStreamClientMessage(JSON.stringify(decoded));
      if (
        !streamId &&
        frame.type === 'open' &&
        frame.endpoint === '$d-entry/page'
      ) {
        const { args } = pageOpenPayload.parse(frame.payload);
        const id = (streamId = frame.streamId);
        reconnect = args.reconnect;
        if (reconnect) {
          if (
            !input.selection.threadId ||
            reconnect.identity.threadId !== input.selection.threadId
          )
            throw denied();
        }
        const sharedPage = args.reuseEmployee
          ? new Promise<DEntryPageHandle>((resolve, reject) => {
              transport = begin(
                {
                  workspaceId: input.selection.workspaceId,
                  employeeInstanceId: input.selection.employeeInstanceId,
                },
                async (_generation, page) => {
                  resolve(page);
                },
                undefined,
                false,
              );
              void transport.operation.then(() => reject(denied()), reject);
            })
          : undefined;
        void sharedPage?.catch((error: unknown) => {
          if (!requestedClose) fail(error);
        });
        current = begin(input.selection, async (generation, page) => {
          if (sharedPage) {
            const employee = await sharedPage;
            if (
              !sameDEntryIdentity(employee.identity, {
                ...page.identity,
                threadId: null,
              }) ||
              employee.sessionId !== page.sessionId ||
              employee.bindingRef !== page.bindingRef
            )
              throw denied();
            employee.signal.throwIfAborted();
            shared = sharedStreams(employee);
          }
          generation.stop.signal.throwIfAborted();
          page.signal.throwIfAborted();
          mount(generation, page);
          firstScopeId = page.scope.opened.scopeId;
          ownerScopes.add(firstScopeId);
          const opened = send({
            type: 'item',
            streamId: id,
            value: {
              type: 'opened',
              scopeReference: { scopeId: page.scope.opened.scopeId },
              bindingRef: page.bindingRef,
            },
          });
          publishedScopeId = page.scope.opened.scopeId;
          await opened;
        });
        void current.operation.catch((error) => {
          if (!requestedClose) fail(error);
        });
      } else if (frame.streamId !== streamId) {
        if (revokedScopeId) continue;
        if (!current?.resources || requestedClose) throw denied();
        const local = current.resources;
        const id = frame.streamId;
        if (frame.type === 'cancel') restarting?.delete(id);
        const stable =
          shared &&
          (frame.type === 'open'
            ? employeeStreams.has(frame.endpoint)
            : shared.has(id));
        if (
          frame.type === 'open' &&
          (local.has(id) || shared?.has(id) || restarting?.has(id))
        )
          throw denied();
        // A native selection may dispatch its journal open just as the
        // old scope retires. Only its exact new root can enter the new scope.
        const followsTarget =
          followHandoff &&
          pageScopeId === followHandoff.previousScopeId &&
          followedSessionId(frame) === followHandoff.targetRoot;
        if (followsTarget && restarting) {
          restarting.set(id, frame);
          continue;
        }
        const resources = stable ? shared : local;
        const replaced =
          frame.type === 'open' &&
          !stable &&
          !followsTarget &&
          (pageScopeId !== undefined || Boolean(shared)) &&
          pageScopeId !== current.page?.scope.opened.scopeId;
        if (resources && !resources.signal.aborted && !replaced)
          resources.accept(frame);
        else if (frame.type === 'open')
          await send({
            type: 'error',
            streamId: id,
            error: {
              code: 'gateway/cancelled',
              message: 'Native session selection changed',
              details: {},
            },
          });
      } else if (
        frame.type === 'item' &&
        frame.value === 'close' &&
        !requestedClose
      ) {
        requestedClose = true;
        const reason = new DOMException('Page closed', 'AbortError');
        stopPages(reason);
      } else if (frame.type === 'item' && !requestedClose) {
        if (frame.value === 'ping') {
          if (!current?.page) throw denied();
          // This is only a transport round-trip. All data and writes still
          // go through the current page's authority checks.
          await send({ type: 'item', streamId: frame.streamId, value: 'pong' });
          continue;
        }
        const refresh = DEntryPageSkillRefreshSchema.safeParse(frame.value);
        if (refresh.success && refresh.data.type === 'refresh-skills') {
          const generation = current;
          const page = generation?.page;
          if (
            !generation?.skillsChanged ||
            !page ||
            refresh.data.scopeId !== page.scope.opened.scopeId
          )
            continue; // An in-place thread handoff can supersede the notice.
          const employee = transport?.page;
          await Promise.all([generation.resources?.close(), shared?.close()]);
          if (generation !== current || generation.stop.signal.aborted)
            continue;
          page.signal.throwIfAborted();
          if (employee) {
            employee.signal.throwIfAborted();
            shared = sharedStreams(employee);
          }
          generation.skillsChanged = false;
          generation.resources = pageStreams(
            page,
            send,
            AbortSignal.any([connected, generation.stop.signal, page.signal]),
            Boolean(shared),
          );
          await send({
            type: 'item',
            streamId: frame.streamId,
            value: { type: 'skills-refreshed', scopeId: refresh.data.scopeId },
          });
          continue;
        }
        await switchThread(
          DEntryPageSwitchSchema.parse(frame.value),
          frame.streamId,
        );
      } else if (frame.type === 'end') {
        if (!requestedClose) break;
        try {
          await joinPages();
          connected.throwIfAborted();
          const scopeId = publishedScopeId;
          if (!scopeId) {
            await send({
              type: 'error',
              streamId: frame.streamId,
              error: {
                code: 'gateway/cancelled',
                message: 'Page closed during setup',
                details: {},
              },
            });
          } else if (!terminal) {
            await send({
              type: 'item',
              streamId: frame.streamId,
              value: { type: 'closed', scopeId },
            });
            await send({ type: 'end', streamId: frame.streamId });
          }
        } catch (error) {
          await notify(error);
        }
        break;
      } else if (frame.type === 'cancel') {
        break;
      } else {
        throw denied();
      }
    }
  } catch (error) {
    if (
      revokedScopeId &&
      withdrawal.signal.aborted &&
      streamId &&
      !connected.aborted
    ) {
      // The original page already fenced its authority. Only receipt of the
      // exact close below confirms that its streams, principal and permit joined.
      const scopeId = revokedScopeId;
      try {
        await send({
          type: 'item',
          streamId,
          value: {
            type: 'revoked',
            scopeId,
            ...(reconnectAware && revokedStatus && { status: revokedStatus }),
          },
        });
        await joinPages();
        connected.throwIfAborted();
        await send({
          type: 'item',
          streamId,
          value: { type: 'closed', scopeId },
        });
        await send({ type: 'end', streamId });
      } catch (cleanupError) {
        await notify(cleanupError);
      }
    } else {
      stopPages(error);
      await notify(error);
    }
  } finally {
    stopPages(connected.reason);
    const [retired] = await Promise.allSettled([
      joinPages(true),
      handoff,
      terminal,
    ]);
    if (retired.status === 'fulfilled') {
      if (firstScopeId) ownerScopes.delete(firstScopeId);
      if (reconnectKey) reconnectingOwners.delete(reconnectKey);
    }
  }
}

function pageStreams(
  page: DEntryPageHandle,
  send: Send,
  signal: AbortSignal,
  exactRoot = false,
  requestNativeTitle = (id: string) => page.requestNativeTitle(id),
  didFollowRoot?: () => void,
) {
  const streams = new Map<
    string,
    {
      cancel(): void;
      sendInput(input: DEntryPageInput): void;
      work: Promise<void>;
      isOpen(): boolean;
      beforeSnapshot(nativeId: string): Frame | undefined;
    }
  >();
  const scopeId = page.scope.opened.scopeId;
  const stop = new AbortController();
  const active = AbortSignal.any([signal, stop.signal]);
  function open(frame: Extract<Frame, { type: 'open' }>) {
    const controller = new AbortController();
    const child = AbortSignal.any([active, controller.signal]);
    const id = frame.streamId;
    let settled = false;
    let follow: Awaited<ReturnType<DEntryPageHandle['watchFollow']>>;
    let verifyRegistration: (() => Promise<void>) | undefined;
    const followId =
      frame.endpoint === 'session/follow' ? randomUUID() : undefined;
    const followedId = exactRoot ? followedSessionId(frame) : undefined;
    let openingSent = false;
    let scheduleNotification: Promise<void> | undefined;
    let scheduleReady = false;
    let anotherScheduleChange = false;
    function forwardScheduleChange() {
      if (
        !scheduleReady ||
        scheduleNotification ||
        !anotherScheduleChange ||
        settled ||
        child.aborted
      )
        return;
      scheduleNotification = (async () => {
        do {
          anotherScheduleChange = false;
          await page.assertCurrent(child);
          child.throwIfAborted();
          await send({
            type: 'item',
            streamId: id,
            value: { type: 'emit', event: 'schedule/changed', args: [] },
          });
        } while (anotherScheduleChange && !settled && !child.aborted);
      })()
        .catch((error: unknown) => {
          if (!child.aborted) stop.abort(error);
        })
        .finally(() => {
          scheduleNotification = undefined;
          forwardScheduleChange();
        });
    }
    const unsubscribeSchedule =
      frame.endpoint === '$events'
        ? subscribeScheduleChanges(page.vmBinding, (employeeId) => {
            if (employeeId === page.identity.employeeInstanceId) return;
            anotherScheduleChange = true;
            forwardScheduleChange();
          })
        : undefined;
    let buffered = 0;
    let input = Promise.resolve();
    let inputError = Promise.resolve();

    function failInput(error: unknown) {
      if (settled || child.aborted) return;
      settled = true;
      controller.abort();
      inputError = page.assertCurrent(active).then(async () => {
        active.throwIfAborted();
        await send({
          type: 'error',
          streamId: id,
          error: pageRemoteFailure(error),
        });
      });
      void inputError.catch((error: unknown) => stop.abort(error));
    }
    const source = page.use(child, async (child) => {
      if (frame.endpoint === 'session/follow') {
        if (exactRoot) {
          if (!followedId) throw denied();
          verifyRegistration = await page.authorizeFollow(followedId, child);
        }
        follow = await page.watchFollow(child);
      }
      if (follow) {
        if (!page.scope.opened.followWithdrawals)
          throw new RemoteError(
            'remote-access/denied',
            'Native follow continuity unavailable',
            { action: 'session/follow', reason: 'continuity-unavailable' },
          );
        let pending;
        while ((pending = follow.pending())) await pending;
        follow.signal.throwIfAborted();
      } else await page.assertCurrent(child);
      child.throwIfAborted();
      if (frame.endpoint === '$events') {
        emptyPayload.parse(frame.payload);
        return page.scope.stream(
          { kind: 'events', scopeId, payload: REMOTE_EVENT_STREAM_PAYLOAD },
          child,
        );
      }
      const endpoint = DEntryPageUnarySchema.parse(frame.endpoint);
      const { args } = DEntryPageRpcRequestSchema.shape.payload.parse(
        frame.payload,
      );
      if (!isRemoteJsonValue(args)) throw denied();
      return page.scope.streamPage(
        {
          kind: 'page',
          scopeId,
          endpoint,
          args: {
            ...(args as Record<string, JsonValue>),
            ...(followId && { allriceFollowPublication: true }),
          },
          ...(followId && { followId }),
        },
        follow?.signal ?? child,
      );
    });
    const work = page
      .use(child, async (child) => {
        const stream = await source;
        const confirmDelivery =
          'confirmDelivery' in stream ? stream.confirmDelivery : undefined;
        if (follow && !confirmDelivery) throw denied();
        let rootDelivered = false;
        for await (const item of stream) {
          if (item.scopeId !== scopeId || !isRemoteJsonValue(item.value))
            throw denied();
          // The Page carrier can only publish data that has no confidential
          // Account disclosure proof. Claim a pinned opening at the Guest so
          // the publication hold and the original follow stay joined.
          if ('modelDisclosure' in item && item.modelDisclosure) throw denied();
          let value = item.value;
          let deadline: number | undefined;
          if (
            followId &&
            value !== null &&
            typeof value === 'object' &&
            'allriceFollowFrame' in value
          ) {
            const pinned = z
              .strictObject({ allriceFollowFrame: UuidSchema })
              .parse(value);
            const started = performance.now();
            const receipt = await page.scope.invokePage(
              {
                kind: 'page',
                scopeId,
                endpoint: 'allrice/follow-publication',
                args: { followId, frameId: pinned.allriceFollowFrame },
              },
              follow?.signal ?? child,
            );
            if (
              receipt.endpoint !== 'allrice/follow-publication' ||
              receipt.attachments.length
            )
              throw denied();
            const claim = z
              .strictObject({
                observedMs: z.int().nonnegative(),
                validForMs: z.int().positive().max(750),
                value: z.json(),
                history: DEntryModelDisclosureSchema.optional(),
              })
              .parse(receipt.value);
            if (claim.history) throw denied();
            value = claim.value;
            // Anchor the Guest hold before the request crossed the transport.
            deadline = started + claim.observedMs + claim.validForMs;
          }
          if (!follow) await page.assertCurrent(child);
          // A notification can start and finish during a registered root read.
          let revision: number | undefined;
          do {
            let pending;
            let waitedForAuthority = !!verifyRegistration;
            while ((pending = follow?.pending())) {
              waitedForAuthority = true;
              await pending;
            }
            follow?.signal.throwIfAborted();
            revision = follow?.revision();
            if (verifyRegistration) await verifyRegistration();
            if ('revoked' in stream) stream.revoked?.throwIfAborted();
            const confirmed = confirmDelivery?.(waitedForAuthority);
            if (confirmed) await confirmed;
          } while (revision !== follow?.revision());
          follow?.signal.throwIfAborted();
          if ('revoked' in stream) stream.revoked?.throwIfAborted();
          child.throwIfAborted();
          if (deadline !== undefined && performance.now() >= deadline)
            throw denied();
          openingSent = true;
          await send({ type: 'item', streamId: id, value });
          if (followId && didFollowRoot && page.root && !rootDelivered) {
            const snapshot = followedRootSnapshot.safeParse(value);
            if (
              snapshot.success &&
              snapshot.data.header.id === page.root.rootNativeSessionId
            ) {
              rootDelivered = true;
              didFollowRoot();
            }
          }
          if (unsubscribeSchedule && !scheduleReady) {
            scheduleReady = true;
            forwardScheduleChange();
          }
          if (frame.endpoint === 'session/control') {
            for (const nativeId of controlTitleTargets(value))
              requestNativeTitle(nativeId);
          } else if (frame.endpoint === 'session/follow') {
            const nativeId = snapshotTitleTarget(value);
            if (nativeId) requestNativeTitle(nativeId);
          }
        }
        follow?.signal.throwIfAborted();
        if ('revoked' in stream) stream.revoked?.throwIfAborted();
        await page.assertCurrent(child);
        if (follow) {
          let pending;
          while ((pending = follow.pending())) await pending;
        }
        follow?.signal.throwIfAborted();
        if ('revoked' in stream) stream.revoked?.throwIfAborted();
        child.throwIfAborted();
        settled = true;
        await send({ type: 'end', streamId: id });
      })
      .catch(async (error) => {
        if (child.aborted) return;
        if (settled) throw error;
        try {
          await page.assertCurrent(child);
          child.throwIfAborted();
          settled = true;
          await send({
            type: 'error',
            streamId: id,
            error: pageRemoteFailure(error),
          });
        } catch (failure) {
          if (!child.aborted) throw failure;
        }
      })
      .finally(async () => {
        settled = true;
        controller.abort();
        unsubscribeSchedule?.();
        await Promise.allSettled([
          input,
          inputError,
          follow?.close(),
          scheduleNotification,
        ]);
        streams.delete(id);
      });
    streams.set(id, {
      work,
      cancel: () => controller.abort(),
      isOpen: () => !settled && !child.aborted,
      beforeSnapshot: (nativeId) =>
        !openingSent && followedId === nativeId ? frame : undefined,
      sendInput(command) {
        if (settled || child.aborted) return;
        if (frame.endpoint === 'session/follow' && command.type === 'input') {
          failInput(
            new RemoteError(
              'gateway/protocol',
              'Native stream does not accept input',
              {
                endpoint: frame.endpoint,
              },
            ),
          );
          return;
        }
        const bytes = Buffer.byteLength(JSON.stringify(command));
        if (buffered + bytes > D_ENTRY_PAGE_UPLINK_BYTES) {
          failInput(
            new RemoteError('gateway/uplink-overflow', 'Native input is full', {
              endpoint: frame.endpoint,
            }),
          );
          return;
        }
        buffered += bytes;
        input = input
          .then(async () => {
            if (settled || child.aborted) return;
            const stream = await source.catch(() => undefined);
            if (!stream || settled || child.aborted) return;
            if (!('send' in stream)) {
              if (command.type === 'input') throw denied();
              controller.abort();
              return;
            }
            await page.assertCurrent(child);
            if (!settled && !child.aborted) stream.send(command);
          })
          .catch(failInput)
          .finally(() => {
            buffered -= bytes;
          });
      },
    });
    void work.catch((error) => stop.abort(error));
  }
  async function close() {
    stop.abort();
    await Promise.allSettled([...streams.values()].map(({ work }) => work));
  }
  return {
    signal: active,
    has: (id: string) => streams.has(id),
    retire(nativeId: string) {
      const end: string[] = [];
      const pending: Frame[] = [];
      for (const [id, entry] of streams) {
        if (!entry.isOpen()) continue;
        // rc.2 treats EOF before its first snapshot as terminal. Resume an
        // opening follow of the target on the new scope with the same id.
        const opening = entry.beforeSnapshot(nativeId);
        if (opening) pending.push(opening);
        else end.push(id);
      }
      return { end, pending };
    },
    accept(frame: Frame) {
      active.throwIfAborted();
      const prior = streams.get(frame.streamId);
      if (frame.type === 'open') {
        if (prior) throw denied();
        open(frame);
      } else if (frame.type === 'cancel') {
        prior?.cancel();
      } else if (frame.type === 'end') {
        prior?.sendInput({ type: 'input-end' });
      } else {
        if (frame.value !== undefined && !isRemoteJsonValue(frame.value))
          throw denied();
        prior?.sendInput({
          type: 'input',
          value: frame.value as JsonValue | undefined,
        });
      }
    },
    close,
  };
}

async function runStreams(
  page: DEntryPageHandle,
  peer: WebSocket,
  signal: AbortSignal,
) {
  const resources = pageStreams(page, sendTo(peer), signal);
  try {
    for await (const [message, binary] of on(peer, 'message', {
      signal: resources.signal,
      close: ['close'],
      highWaterMark: 1,
      lowWaterMark: 1,
    })) {
      if (binary) throw denied();
      resources.accept(parseRemoteStreamClientMessage(String(message)));
    }
  } finally {
    await resources.close();
  }
}

export function createDEntryPageMux(
  pages: ReturnType<typeof createDEntryPageRequests>,
  serviceSignal: AbortSignal,
) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const sockets = new Set<Duplex>();
  const supportsReconnect = (request: IncomingMessage) =>
    request.headers[dEntryPageReconnectHeader] === dEntryPageReconnectProtocol;
  wss.on('headers', (headers, request) => {
    if (supportsReconnect(request))
      headers.push(
        dEntryPageReconnectHeader + ': ' + dEntryPageReconnectProtocol,
      );
  });
  const lifetime = new AbortController();
  const pending = new Set<Promise<void>>();
  const ownerScopes = new Set<string>();
  const reconnectingOwners = new Set<string>();
  const droppedPages = new Map<string, DroppedPage>();
  let closing: Promise<void> | undefined;
  const matches = (request: IncomingMessage) =>
    request.url?.split('?')[0] === '/internal/d-entry/native-mux' &&
    new URL(request.url, 'http://worker.invalid').searchParams.has('carrier');
  return {
    matches,
    upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
      if (lifetime.signal.aborted) {
        socket.destroy();
        return Promise.resolve();
      }
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      const disconnected = new AbortController();
      const closed = new Promise<void>((resolve) =>
        socket.once('close', resolve),
      );
      const stop = (reason?: unknown) => disconnected.abort(reason);
      socket.once('close', stop);
      socket.on('error', stop);
      let peer: WebSocket | undefined;
      const connected = AbortSignal.any([
        lifetime.signal,
        serviceSignal,
        disconnected.signal,
      ]);
      const operation = Promise.resolve()
        .then(async () => {
          connected.throwIfAborted();
          if (
            request.method !== 'GET' ||
            request.headers.origin ||
            !matches(request)
          )
            throw denied();
          const { searchParams } = new URL(
            request.url!,
            'http://worker.invalid',
          );
          if (
            [...searchParams.keys()].some(
              (key) => searchParams.getAll(key).length !== 1,
            )
          )
            throw new SyntaxError('Entry selectors must be unique');
          const {
            organizationId,
            scopeId,
            warm,
            workspaceId,
            employeeInstanceId,
            threadId,
          } = DEntryPageMuxQuerySchema.parse(Object.fromEntries(searchParams));
          const input = {
            organizationId,
            selection: {
              workspaceId,
              employeeInstanceId,
              ...(threadId && { threadId }),
            },
          };
          const token = dEntryBearer(request);
          const accept = async () => {
            connected.throwIfAborted();
            peer = await openPeer(wss, request, socket, head);
            peer.on('error', stop);
            return peer;
          };
          if (warm && (scopeId || !threadId)) throw denied();
          if (scopeId) {
            await pages.borrow(
              token,
              input,
              scopeId,
              connected,
              async (page, active) => {
                const childPeer = await accept();
                try {
                  await runStreams(page, childPeer, active);
                } finally {
                  if (!page.signal.aborted)
                    page.invalidate(new DEntryNativeUnavailable());
                }
              },
            );
          } else {
            await pages.authorizeUpgrade(token, input, connected, warm === '1');
            await runOwner(
              pages,
              token,
              input,
              await accept(),
              connected,
              request.headers[dEntryDirectoryProtocolHeader] ===
                dEntryDirectoryProtocol,
              supportsReconnect(request),
              ownerScopes,
              reconnectingOwners,
              droppedPages,
              AbortSignal.any([serviceSignal, lifetime.signal]),
            );
          }
        })
        .catch(async (error) => {
          if (!peer && !socket.destroyed) {
            await Promise.race([
              new Promise<void>((resolve) =>
                socket.end(
                  `HTTP/1.1 ${dEntryHttpProblem(error).status} Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
                  resolve,
                ),
              ),
              closed,
            ]);
          }
        })
        .finally(async () => {
          if (peer?.readyState === WebSocket.OPEN && !connected.aborted)
            peer.close();
          else socket.destroy();
          await closed;
          socket.off('error', stop);
        });
      pending.add(operation);
      void operation.then(
        () => pending.delete(operation),
        () => pending.delete(operation),
      );
      return operation;
    },
    close() {
      if (closing) return closing;
      const clear = closeUpgradeTransports(wss, sockets);
      lifetime.abort();
      closing = (async () => {
        await Promise.allSettled([...pending]);
        await new Promise<void>((resolve, reject) =>
          wss.close((error) => (error ? reject(error) : resolve())),
        );
      })().finally(clear);
      return closing;
    },
  };
}
