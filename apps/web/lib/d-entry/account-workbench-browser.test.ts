import { createWorkbenchQueryDocument } from '@allrice/ui/workbench';
import {
  accountDraftModelCatalogEndpoint,
  accountDraftSkillRevisionsKey,
  accountModelSelectionRevisionHeader,
  accountMuxSeatStream,
  brandMediaRelease,
  loginLandingSessionParam,
  type RequestContext,
} from '@allrice/contracts';
import { PLATFORM_MODEL_DEFAULT_EFFORT } from '@allrice/contracts/platform-model-api';
import { IdentityError } from '@allrice/database';
import { pluginCarrierFixture } from '../../../../packages/dsh-web-composition/tests/fixtures/employee-plugin-carrier';
import { createAccountReadLifetime } from '../../../../packages/dsh-web-composition/src/employee-account-read-lifetime';
import {
  readDraftCheckpoint,
  readDraftModelSelection,
  readDraftStorageBaseline,
  writeDraftCheckpoint,
} from '../../../../packages/dsh-web-composition/src/employee-draft-storage';
import {
  createBrandMediaReads,
  prefetchBrandMediaReads,
  brandMediaInitialCalendar,
} from '../../../../packages/dsh-web-composition/src/employee-brand-media-reads';
import { createEmployeeBrandMediaClient } from '../../../../packages/dsh-web-composition/src/employee-brand-media-client';
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  parseRemoteStreamClientMessage,
  parseRemoteStreamServerMessage,
} from '@deepseek-ai/dsh-api-gateway/stream-protocol';
import {
  createAccountBlankIntents,
  createAccountMuxSeats,
  createAccountWorkbenchBrowser,
} from './account-workbench-browser';
import {
  AccountPreviousDraftPending,
  AccountThreadDataUnavailable,
} from './account-workbench';
import {
  accountIntentStore,
  accountNativeDraftPrefix,
  captureAccountDraftStorage,
  clearLoginDraftHandoffs,
  consumeAccountDraftHandoff,
  openAccountIntentDatabase,
  readAccountDraftContinuation,
  readAccountDraftHandoffs,
  readLegacyAccountDraftHandoff,
  saveAccountDraftHandoffs,
} from './account-draft-handoff';
import { createAccountSessionHistoryCache } from './account-session-history-cache';
import {
  AUTH_AUTHORITY_CHANNEL,
  AUTH_AUTHORITY_STORAGE_KEY,
  broadcastAuthEpoch,
  finishFallbackLoginDraftCleanup,
} from './auth-authority-broadcast';
import {
  accountAttachmentUploadPath,
  dEntrySavedThreadUnavailable,
  type BrandMediaWorkspaceBootstrapResult,
} from '@allrice/contracts';
import {
  accountFramePrefix,
  type AccountBootstrap,
} from './account-workbench-wire';
import {
  getScheduleDirectory,
  getScheduleSnapshot,
  registerScheduleManager,
  subscribeScheduleDirectory,
} from './schedule-directory';
import { createAccountWorkbenchTiming } from './account-workbench-timing';
import { controlAccountWorkbench } from './account-workbench-http';
import * as sessionIdentity from '../identity/session';

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => ({ value: 'draft-withdrawal-fixture' }) }),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function stubDraftViewLocks() {
  const held = new Set<string>();
  vi.stubGlobal('navigator', {
    locks: {
      async request(
        key: string,
        _options: unknown,
        use: (lock: { name: string } | null) => Promise<void> | void,
      ) {
        if (held.has(key)) return use(null);
        held.add(key);
        try {
          await use({ name: key });
        } finally {
          held.delete(key);
        }
      },
    },
  });
  return held;
}

let blockDeferredWrites = false;
let heldDraftCommit: ((abort: () => void) => Promise<void>) | undefined;

beforeEach(() => {
  // Auth broadcast tests install a channel they own. Node's channel can
  // deliver a previous fixture's logout after the next test has started.
  vi.stubGlobal('BroadcastChannel', undefined);
  blockDeferredWrites = false;
  heldDraftCommit = undefined;
  const records = new Map<string, unknown>();
  let tail = Promise.resolve();
  const database = {
    close() {},
    transaction() {
      let aborted = false;
      const reads: (() => void)[] = [];
      const writes: (() => void)[] = [];
      const transaction = {
        onabort: undefined as (() => void) | undefined,
        oncomplete: undefined as (() => void) | undefined,
        abort() {
          aborted = true;
          transaction.error = new DOMException(
            'Draft transaction aborted',
            'AbortError',
          );
          queueMicrotask(() => transaction.onabort?.());
        },
        error: null as DOMException | null,
        objectStore() {
          return {
            transaction,
            get(key: string) {
              const read = {
                result: undefined as unknown,
                onsuccess: undefined as (() => void) | undefined,
              };
              reads.push(() => {
                read.result = records.get(key);
                read.onsuccess?.();
              });
              return read;
            },
            openCursor(range: { lower: string; upper: string }) {
              const read = {
                result: undefined as
                  | { value: unknown; continue(): void; delete(): void }
                  | undefined,
                onsuccess: undefined as (() => void) | undefined,
              };
              reads.push(() => {
                for (const [key, value] of records) {
                  if (key < range.lower || key > range.upper) continue;
                  read.result = {
                    value,
                    continue() {},
                    delete: () => {
                      writes.push(() => records.delete(key));
                    },
                  };
                  read.onsuccess?.();
                }
                read.result = undefined;
                read.onsuccess?.();
              });
              return read;
            },
            put(value: unknown, key: string) {
              if (
                blockDeferredWrites &&
                (value as { deferred?: boolean })?.deferred
              )
                throw new DOMException(
                  'Attachment quota exceeded',
                  'QuotaExceededError',
                );
              writes.push(() => records.set(key, value));
            },
            delete(key: string | { lower: string; upper: string }) {
              writes.push(() => {
                if (typeof key === 'string') records.delete(key);
                else
                  for (const record of records.keys())
                    if (record >= key.lower && record <= key.upper)
                      records.delete(record);
              });
            },
          };
        },
      };
      tail = tail.then(async () => {
        for (const read of reads) {
          if (aborted) return;
          read();
        }
        if (aborted) return;
        if (writes.length && heldDraftCommit)
          await heldDraftCommit(() => transaction.abort());
        if (aborted) return;
        for (const write of writes) write();
        transaction.oncomplete?.();
      });
      return transaction;
    },
  };
  vi.stubGlobal('indexedDB', {
    open() {
      const request = {
        result: database,
        onsuccess: undefined as (() => void) | undefined,
      };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    },
  });
  vi.stubGlobal('IDBKeyRange', {
    bound: (lower: string, upper: string) => ({ lower, upper }),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function fixture(
  hasInitialRoot = true,
  hasNextRoot = true,
  admit = true,
  startupMode?: 'draft',
  openedThread?: {
    type: 'navigate' | 'reload' | 'back_forward';
    sameLogin: boolean;
  },
) {
  const organizationId = crypto.randomUUID();
  const viewerId = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  const vmId = crypto.randomUUID();
  const employeeInstanceId = crypto.randomUUID();
  const target = (nativeSessionId: string) => ({
    organizationId,
    personId: viewerId,
    workspaceId,
    vmId,
    employeeInstanceId,
    threadId: crypto.randomUUID(),
    nativeSessionId,
    nativeWorkspaceId: 'native-workspace',
  });
  const first = target('native-first');
  const next = target('native-next');
  const employeeVersionId = crypto.randomUUID();
  const selection = ({ threadId }: typeof first) => ({
    workspaceId,
    employeeInstanceId,
    threadId,
  });
  const entry = { id: 'fixture', url: 'plugins/??fixture', rev: '1' };
  const bootstrap: AccountBootstrap = {
    accountId: crypto.randomUUID(),
    vmId,
    initial: startupMode
      ? { workspaceId, employeeInstanceId, mode: startupMode }
      : selection(first),
    profile: {
      manifestSha256: 'a'.repeat(64),
      graph: {
        rev: entry.rev,
        release: { version: '0.2.1-rc.2' },
        entries: [entry],
        batches: [
          {
            url: entry.url,
            rev: entry.rev,
            phase: 'bootstrap',
            entries: [entry.id],
          },
        ],
      },
      injections: [{ kind: 'global', name: '__DSH_BOOT__', value: true }],
    },
    directory: {
      revision: 1,
      workspace: {
        organizationId,
        viewerId,
        workspaceId,
        employees: [
          {
            id: employeeInstanceId,
            instanceId: employeeInstanceId,
            employeeId: crypto.randomUUID(),
            isDefault: true,
            currentVersion: {
              id: employeeVersionId,
              manifest: { name: '策划' },
            },
            versions: [],
          },
        ],
        sessions: [first, next].map(({ threadId }) => ({
          id: threadId,
          title: '会话',
          ownerId: viewerId,
          employeeAssignmentId: employeeInstanceId,
          employeeVersionId,
          visibility: 'private' as const,
          archivedAt: null,
          updatedAt: '2026-12-04T00:00:00Z',
        })),
      },
      roots: [
        ...(hasInitialRoot ? [first] : []),
        ...(hasNextRoot ? [next] : []),
      ],
    },
  };
  const requests: {
    path: string;
    body: Record<string, unknown>;
    headers: Headers;
  }[] = [];
  const openings: ((reply: Response) => void)[] = [];
  const pending: {
    threadId: string;
    operationId?: string;
    signal: AbortSignal;
    deny(status?: 403 | 404): void;
    loseReceipt(): void;
    acknowledge(
      threadId?: string,
      revision?: number,
      roots?: AccountBootstrap['directory']['roots'],
    ): void;
  }[] = [];
  const reads: string[] = [];
  const delegationBatches: {
    ids: string[];
    signal: AbortSignal;
    reply(response: Response): void;
  }[] = [];
  const readSignals: AbortSignal[] = [];
  const modelReads: string[] = [];
  const historyScopes: (string | undefined)[] = [];
  const frames: unknown[] = [];
  const state = { epoch: crypto.randomUUID() };
  let latestDirectory = bootstrap.directory;
  const directoryAt = (
    revision: number,
    roots = bootstrap.directory.roots,
  ): AccountBootstrap['directory'] => ({
    ...bootstrap.directory,
    revision,
    roots,
    workspace: {
      ...bootstrap.directory.workspace,
      sessions: [
        ...bootstrap.directory.workspace.sessions,
        ...roots
          .filter(
            ({ threadId }) =>
              threadId !== first.threadId && threadId !== next.threadId,
          )
          .map(({ threadId }) => ({
            ...bootstrap.directory.workspace.sessions[1]!,
            id: threadId,
          })),
      ],
    },
  });
  const login = crypto.randomUUID();
  const address = new URL('https://example.test/');
  if (openedThread)
    address.search = new URLSearchParams(selection(first)).toString();
  vi.stubGlobal('location', address);
  vi.stubGlobal('history', {
    replaceState: vi.fn(),
    pushState: vi.fn(),
    ...(openedThread && {
      state: {
        allriceOpenedThread: JSON.stringify([
          openedThread.sameLogin ? login : crypto.randomUUID(),
          workspaceId,
          employeeInstanceId,
          first.threadId,
        ]),
      },
    }),
  });
  if (openedThread) {
    const { timeOrigin } = performance;
    const now = performance.now.bind(performance);
    vi.stubGlobal('performance', {
      timeOrigin,
      now,
      getEntriesByType: (type: string) =>
        type === 'navigation' ? [{ type: openedThread.type }] : [],
    });
  }
  vi.stubGlobal(
    'document',
    Object.assign(new EventTarget(), {
      cookie: '',
      baseURI: 'https://example.test/',
      body: { children: [], append() {} },
      createElement: () => ({ setAttribute() {}, remove() {} }),
    }),
  );
  const socketUrls: URL[] = [];
  vi.stubGlobal(
    'WebSocket',
    class extends EventTarget {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 1;

      readonly url: string;
      constructor(url: string | URL) {
        super();
        this.url = String(url);
        socketUrls.push(new URL(this.url));
      }

      close(code?: number) {
        this.readyState = 3;
        this.dispatchEvent(Object.assign(new Event('close'), { code }));
      }
      send(data: string) {
        frames.push(parseRemoteStreamClientMessage(data));
      }
    },
  );
  vi.stubGlobal(
    'MutationObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (!path.endsWith('/rpc'))
      requests.push({ path, body, headers: new Headers(init.headers) });
    if (path.includes('/brand-media/workspace?'))
      return new Promise<Response>((resolve) => openings.push(resolve));
    if (path.endsWith('/status')) return Response.json(latestDirectory);
    if (path.endsWith('/delegation') && body.statusIds)
      return new Promise<Response>((reply) => {
        delegationBatches.push({
          ids: body.statusIds,
          signal: init.signal!,
          reply,
        });
      });
    if (path.endsWith('/select')) {
      const threadId = (body.selection.threadId ?? body.operationId) as string;
      return new Promise<Response>((resolve) => {
        pending.push({
          threadId,
          operationId: body.operationId as string | undefined,
          signal: init.signal!,
          deny(status = 403) {
            resolve(
              status === 404
                ? Response.json(
                    { error: { code: dEntrySavedThreadUnavailable } },
                    { status },
                  )
                : new Response(null, { status }),
            );
          },
          loseReceipt() {
            resolve(new Response(null, { status: 503 }));
          },
          acknowledge(
            confirmed = threadId,
            revision = bootstrap.directory.revision,
            roots = bootstrap.directory.roots,
          ) {
            resolve(
              Response.json({
                threadId: confirmed,
                directory: directoryAt(revision, roots),
              }),
            );
          },
        });
      });
    }
    expect(path).toBe('/api/v1/d-entry/account/rpc');
    if (body.endpoint === 'models/catalog') {
      modelReads.push(path);
      return Response.json({ models: [] });
    }
    const envelope = JSON.parse(body.envelope);
    if (body.endpoint === 'session/prompt') {
      requests.push({ path, body, headers: new Headers(init.headers) });
      return Response.json({ rpcId: envelope.rpcId, result: { ok: true } });
    }
    if (
      body.endpoint === 'session/events' ||
      body.endpoint === 'session/attachment'
    ) {
      historyScopes.push(body.teamThreadId);
      expect(envelope.payload).not.toHaveProperty('teamThreadId');
      return Response.json({
        rpcId: envelope.rpcId,
        result: { ok: true, value: {} },
      });
    }
    expect(body.endpoint).toBe('allrice-delegation/access');
    reads.push(envelope.payload.args.sessionId);
    readSignals.push(init.signal!);
    return Response.json({
      rpcId: envelope.rpcId,
      result: { ok: true, value: state },
    });
  });
  const { workbench, profileTransport, draftCleanup } =
    createAccountWorkbenchBrowser(bootstrap, login, { root: '', bundles: [] });
  const brandCalendar = { month: '2026-12', timezone: 'UTC' };
  const connectionId = crypto.randomUUID();
  function mux() {
    const socket = profileTransport.transport.createWebSocket(
      'wss://example.test/api/remote.mux',
    );
    if (!(socket instanceof WebSocket)) throw Error('Missing browser socket');
    return socket;
  }
  function publishMux(
    socket: WebSocket,
    id = connectionId,
    snapshot = latestDirectory,
    hostGeneration?: string,
  ) {
    socket.dispatchEvent(
      new MessageEvent('message', {
        data:
          accountFramePrefix +
          JSON.stringify({
            type: 'directory',
            directory: snapshot,
            brandMediaConnectionId: id,
            hostGeneration,
          }),
      }),
    );
  }
  const initialSocket = admit ? mux() : undefined;
  if (initialSocket) publishMux(initialSocket);
  function result(root = next): BrandMediaWorkspaceBootstrapResult {
    return {
      root,
      identity: {
        organizationId,
        workspaceId,
        personId: viewerId,
        employeeInstanceId,
        threadId: root.threadId,
        employeeVersionId,
        employeeRevision: 1,
      },
      bindingRevision: 1,
      context: {
        brands: [],
        truncated: false,
        publicationPlatforms: ['wechat'],
      },
      calendar: { view: 'calendar', complete: true, items: [] },
    };
  }

  return {
    workbench,
    draftCleanup,
    close: profileTransport.close,
    socketUrls,
    bootstrap,
    cancel: profileTransport.cancel,
    first,
    next,
    pending,
    reads,
    delegationBatches,
    readSignals,
    modelReads,
    historyScopes,
    frames,
    transport: profileTransport.transport,
    uploadAttachment: profileTransport.uploadAttachment,
    socket: () => initialSocket ?? mux(),
    mux,
    publishMux,
    requests,
    openings,
    connectionId,
    result,
    initialProjection: bootstrap.directory,
    projectOnStatus(roots: AccountBootstrap['directory']['roots']) {
      latestDirectory = directoryAt(latestDirectory.revision + 1, roots);
    },
    brandCalendar,
    brand: (
      target = next,
      signal = new AbortController().signal,
      focused?: true,
    ) =>
      workbench.openBrandMedia!(selection(target), {
        calendar: brandCalendar,
        signal,
        focused,
      }),
    retainTeamHistory: workbench.retainTeamHistory!,
    state,
    start: (signal: AbortSignal) => workbench.onSelectionStarted!(signal),
    create: (signal: AbortSignal) =>
      workbench.openThread(
        { workspaceId, employeeInstanceId },
        { create: true, signal },
      ),
    async publishDirectory(
      roots: AccountBootstrap['directory']['roots'],
      hiddenThread?: string,
      nextCursor?: string,
    ) {
      latestDirectory = {
        ...directoryAt(latestDirectory.revision + 1, roots),
        nextCursor,
      };
      if (hiddenThread)
        latestDirectory.workspace.sessions =
          latestDirectory.workspace.sessions.filter(
            ({ id }) => id !== hiddenThread,
          );
      let notified = false;
      const off = workbench.subscribeDirectory(() => {
        notified = true;
      });
      workbench.sidebar.management!.onSessionChanged({
        id: next.threadId,
        ownerId: viewerId,
        title: 'New session',
        employeeAssignmentId: employeeInstanceId,
        employeeVersionId: crypto.randomUUID(),
        visibility: 'private',
        updatedAt: new Date().toISOString(),
        archivedAt: null,
      });
      try {
        await vi.waitFor(() => expect(notified).toBe(true));
        const now = workbench.getDirectory();
        expect(now?.roots.map(({ target }) => target)).toEqual(roots);
        expect(now?.workspace.sessions).toEqual(
          latestDirectory.workspace.sessions,
        );
      } finally {
        off();
      }
    },
    directoryRoots: () =>
      workbench.getDirectory()?.roots.map(({ target }) => target),
    open: (target: typeof first, signal: AbortSignal, create = true) =>
      workbench.openThread(selection(target), { create, signal }),
    modelCatalog: (signal?: AbortSignal) =>
      profileTransport.transport.fetch('api/models/catalog', {
        method: 'POST',
        body: '{}',
        signal,
      }),
    focus: (target: typeof first) =>
      workbench.onSelectionFocused!(selection(target)),
    commit: (target: typeof first) =>
      workbench.onSelectionCommitted!(selection(target), false),
    read: (target: typeof first, signal = new AbortController().signal) =>
      workbench.readTeamAccess!(target, signal),
  };
}

it('silently repairs two transient history follows and keeps the next failure readable', () => {
  const f = fixture();
  const socket = f.socket();
  const visible: unknown[] = [];
  socket.addEventListener('message', (event) =>
    visible.push(JSON.parse(event.data)),
  );
  const send = (frame: object) =>
    socket.dispatchEvent(
      new MessageEvent('message', { data: JSON.stringify(frame) }),
    );
  const failure = (stage: string) => ({
    code: 'gateway/unavailable',
    message: 'ENTRY_ACTION_UNAVAILABLE',
    details: { stage },
  });
  const open = (id: string) =>
    socket.send(
      JSON.stringify({
        type: 'open',
        endpoint: 'session/follow',
        streamId: id,
        payload: {
          args: {
            request: {
              address: { kind: 'session', sessionId: f.first.nativeSessionId },
            },
          },
        },
      }),
    );
  for (const id of ['one', 'two', 'three']) {
    open(id);
    send({ type: 'item', streamId: id, value: { type: 'snapshot' } });
    send({
      type: 'error',
      streamId: id,
      error: failure('follow-claim-timeout'),
    });
  }
  expect(
    visible.filter((frame) => (frame as { type: string }).type !== 'item'),
  ).toEqual([
    { type: 'end', streamId: 'one' },
    { type: 'end', streamId: 'two' },
    {
      type: 'error',
      streamId: 'three',
      error: failure('follow-claim-timeout'),
    },
  ]);
  open('revoked');
  send({
    type: 'error',
    streamId: 'revoked',
    error: { code: 'remote-access/denied', message: 'revoked', details: {} },
  });
  expect(visible.at(-1)).toMatchObject({
    type: 'error',
    error: { code: 'remote-access/denied' },
  });
  expect(socket.readyState).toBe(WebSocket.OPEN);
});

it.each(['session/follow', '$events'])(
  'reopens the %s read on its released seat and leaves its sibling open',
  (endpoint) => {
    const f = fixture();
    const socket = f.socket();
    const visible = vi.fn();
    socket.addEventListener('message', visible);
    const receive = (frame: object) =>
      socket.dispatchEvent(
        new MessageEvent('message', { data: JSON.stringify(frame) }),
      );
    const control = (value: object) =>
      receive({ type: 'item', streamId: accountMuxSeatStream, value });
    control({ type: 'mux-seats', limit: 64 });
    const open = (streamId: string) => ({
      type: 'open',
      endpoint: 'session/follow',
      streamId,
      payload: {
        args: {
          request: {
            address: { kind: 'session', sessionId: f.first.nativeSessionId },
          },
        },
      },
    });
    const opening = { ...open('opening'), endpoint };
    const sibling = open('sibling');
    socket.send(JSON.stringify(opening));
    socket.send(JSON.stringify(sibling));
    if (endpoint === '$events') {
      receive({
        type: 'item',
        streamId: opening.streamId,
        value: { type: 'ready' },
      });
      expect(visible).toHaveBeenCalledOnce();
      visible.mockClear();
    }
    const failure = (streamId: string) =>
      receive({
        type: 'error',
        streamId,
        error: {
          code: 'gateway/unavailable',
          message: 'ENTRY_ACTION_UNAVAILABLE',
          details: { stage: 'publication-read-unavailable' },
        },
      });
    failure(opening.streamId);
    expect(visible).not.toHaveBeenCalled();
    expect(f.frames).toEqual([opening, sibling]);
    control({ type: 'stream-released', streamId: opening.streamId });
    expect(f.frames).toEqual([opening, sibling, opening]);
    failure(opening.streamId);
    socket.send(JSON.stringify({ type: 'cancel', streamId: opening.streamId }));
    control({ type: 'stream-released', streamId: opening.streamId });
    expect(f.frames).toEqual([
      opening,
      sibling,
      opening,
      { type: 'cancel', streamId: opening.streamId },
    ]);
    receive({
      type: 'item',
      streamId: sibling.streamId,
      value: { stillOpen: true },
    });
    expect(visible).toHaveBeenCalledOnce();
    expect(socket.readyState).toBe(WebSocket.OPEN);
  },
);

it('retries an unavailable settings refresh after the first read and returns authority errors directly', async () => {
  vi.useFakeTimers();
  const { transport } = fixture();
  const cutOffBody = new Response(
    new ReadableStream({
      start(controller) {
        controller.error(new TypeError('settings response disconnected'));
      },
    }),
  );
  const upstream = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ revision: 1 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(cutOffBody)
    .mockResolvedValueOnce(Response.json({ revision: 2 }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  vi.stubGlobal('fetch', upstream);
  const read = () =>
    transport.fetch('api/settings/describe', { method: 'POST', body: '{}' });
  expect(await (await read()).json()).toEqual({ revision: 1 });
  const refresh = read();
  await vi.advanceTimersByTimeAsync(750);
  expect(await (await refresh).json()).toEqual({ revision: 2 });
  expect((await read()).status).toBe(403);
  expect(upstream).toHaveBeenCalledTimes(5);
});

describe('account workbench browser focus', () => {
  it.each([1, 8, 20])(
    'joins %i terminal receipts for one focused root',
    async (count) => {
      const { workbench, first, delegationBatches } = fixture();
      const ids = Array.from({ length: count }, () => crypto.randomUUID());
      const read = workbench.readDelegation!;
      const requests = ids.map((id) => read(id, new AbortController().signal));
      const sibling = new AbortController();
      const cancelled = expect(
        read(ids[0]!.toUpperCase(), sibling.signal),
      ).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() => expect(delegationBatches).toHaveLength(1));
      const batch = delegationBatches[0]!;
      sibling.abort();
      await cancelled;
      expect(batch.signal.aborted).toBe(false);
      expect(batch.ids).toEqual(ids);
      const statuses = ids.map((id) => ({
        id,
        workspaceId: first.workspaceId,
        employeeInstanceId: first.employeeInstanceId,
        threadId: first.threadId,
        state: 'succeeded',
      }));
      batch.reply(Response.json({ statuses }));
      expect(await Promise.all(requests)).toEqual(statuses);
    },
  );

  it.each([403, 404])(
    'ignores a late %i from an abandoned selection and keeps a current batch through directory updates',
    async (status) => {
      const { workbench, delegationBatches, start, first, publishDirectory } =
        fixture();
      const id = crypto.randomUUID();
      const read = () =>
        workbench.readDelegation!(id, new AbortController().signal);
      const old = expect(read()).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() => expect(delegationBatches).toHaveLength(1));
      const navigating = new AbortController();
      start(navigating.signal);
      await old;
      expect(delegationBatches[0]!.signal.aborted).toBe(true);
      navigating.abort();
      await Promise.resolve();
      const fresh = read();
      await vi.waitFor(() => expect(delegationBatches).toHaveLength(2));
      await publishDirectory([first]);
      expect(delegationBatches[1]!.signal.aborted).toBe(false);
      delegationBatches[0]!.reply(new Response(null, { status }));
      const current = {
        id,
        state: 'succeeded',
        threadId: first.threadId,
        workspaceId: first.workspaceId,
        employeeInstanceId: first.employeeInstanceId,
      };
      delegationBatches[1]!.reply(Response.json({ statuses: [current] }));
      await expect(fresh).resolves.toEqual(current);

      const denied = expect(read()).rejects.toMatchObject({
        name: 'DelegationStatusUnavailable',
      });
      await vi.waitFor(() => expect(delegationBatches).toHaveLength(3));
      delegationBatches[2]!.reply(new Response(null, { status: 404 }));
      await denied;
      await publishDirectory([first]);
      await expect(read()).rejects.toMatchObject({
        name: 'DelegationStatusUnavailable',
      });
      expect(delegationBatches).toHaveLength(3);
    },
  );

  it('starts a new batch for a receipt whose only waiter cancelled before dispatch', async () => {
    const { workbench, first, delegationBatches } = fixture();
    const abandoned = new AbortController();
    const read = workbench.readDelegation!;
    const missing = crypto.randomUUID();
    const sibling = crypto.randomUUID();
    const lost = expect(read(missing, abandoned.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    const retained = read(sibling, new AbortController().signal);
    abandoned.abort();
    await lost;
    await vi.waitFor(() => expect(delegationBatches).toHaveLength(1));
    expect(delegationBatches[0]!.ids).toEqual([sibling]);
    const returning = read(missing, new AbortController().signal);
    await vi.waitFor(() => expect(delegationBatches).toHaveLength(2));
    expect(delegationBatches[1]!.ids).toEqual([missing]);
    for (const batch of delegationBatches)
      batch.reply(
        Response.json({
          statuses: batch.ids.map((id) => ({
            id,
            workspaceId: first.workspaceId,
            employeeInstanceId: first.employeeInstanceId,
            threadId: first.threadId,
            state: 'succeeded',
          })),
        }),
      );
    expect((await retained).id).toBe(sibling);
    expect((await returning).id).toBe(missing);
  });

  it('withdraws all copies of one receipt and allows a temporarily unavailable sibling to retry', async () => {
    const { workbench, first, delegationBatches } = fixture();
    const read = workbench.readDelegation! as NonNullable<
      typeof workbench.readDelegation
    > & {
      getSnapshot(id: string): AbortSignal;
      subscribe(listener: () => void): () => void;
    };
    const shared = crypto.randomUUID();
    const sibling = crypto.randomUUID();
    const readCard = (id: string) => read(id, new AbortController().signal);
    const status = (id: string) => ({
      id,
      workspaceId: first.workspaceId,
      employeeInstanceId: first.employeeInstanceId,
      threadId: first.threadId,
      state: 'succeeded',
    });
    const loaded = readCard(shared);
    const retry = expect(readCard(sibling)).rejects.toThrow(
      'Delegation result unavailable',
    );
    await vi.waitFor(() => expect(delegationBatches).toHaveLength(1));
    delegationBatches[0]!.reply(
      Response.json({ statuses: [status(shared)], retryableIds: [sibling] }),
    );
    await expect(loaded).resolves.toEqual(status(shared));
    await retry;
    const copies = [
      vi.fn(() => read.getSnapshot(shared)),
      vi.fn(() => read.getSnapshot(shared)),
    ];
    const mounted = read.getSnapshot(shared);
    const unsubscribe = copies.map((copy) => read.subscribe(copy));
    const withdrawn = expect(readCard(shared)).rejects.toMatchObject({
      name: 'DelegationStatusUnavailable',
    });
    await vi.waitFor(() => expect(delegationBatches).toHaveLength(2));
    delegationBatches[1]!.reply(new Response(null, { status: 404 }));
    await withdrawn;
    expect(mounted.aborted).toBe(true);
    for (const copy of copies)
      expect(copy.mock.results[0]?.value.aborted).toBe(true);
    expect(read.getSnapshot(sibling).aborted).toBe(false);
    const recovered = readCard(sibling);
    await vi.waitFor(() => expect(delegationBatches).toHaveLength(3));
    delegationBatches[2]!.reply(Response.json({ statuses: [status(sibling)] }));
    await expect(recovered).resolves.toEqual(status(sibling));
    unsubscribe.forEach((off) => off());
  });

  it('withdraws only the removed artifact and rejects an older positive status', async () => {
    const { workbench, first, delegationBatches } = fixture();
    const read = workbench.readDelegation!;
    const id = crypto.randomUUID();
    const artifact = (fileName: string) => ({
      kind: 'delegated-artifact' as const,
      id: crypto.randomUUID(),
      fileName,
      format: 'text' as const,
    });
    const withdrawn = artifact('withdrawn.txt');
    const sibling = artifact('current.txt');
    const status = {
      id,
      workspaceId: first.workspaceId,
      employeeInstanceId: first.employeeInstanceId,
      threadId: first.threadId,
      state: 'succeeded' as const,
      delegatedArtifacts: [withdrawn, sibling],
    };
    const signal = new AbortController().signal;
    const delegated = read(id, signal);
    await vi.waitFor(() => expect(delegationBatches).toHaveLength(1));
    delegationBatches[0]!.reply(Response.json({ statuses: [status] }));
    await delegated;
    const grants = read.getArtifactsSnapshot!(id)!;
    const removed = grants.get(withdrawn.id)!.signal;
    const retained = grants.get(sibling.id)!.signal;
    const receipt = read.getSnapshot!(id);

    const stale = read(id, signal);
    await vi.waitFor(() => expect(delegationBatches).toHaveLength(2));
    read.withdrawArtifact!(id, withdrawn.id);
    expect(removed.aborted).toBe(true);
    expect(retained.aborted).toBe(false);
    delegationBatches[1]!.reply(Response.json({ statuses: [status] }));
    expect((await stale).delegatedArtifacts).toEqual([sibling]);
    const remaining = read.getArtifactsSnapshot!(id)!;
    expect(remaining.has(withdrawn.id)).toBe(false);
    expect(remaining.get(sibling.id)!.signal).toBe(retained);
    expect(receipt.aborted).toBe(false);

    const empty = read(id, signal);
    await vi.waitFor(() => expect(delegationBatches).toHaveLength(3));
    delegationBatches[2]!.reply(
      Response.json({ statuses: [{ ...status, delegatedArtifacts: [] }] }),
    );
    await empty;
    expect(retained.aborted).toBe(true);
    expect(receipt.aborted).toBe(false);
  });

  it('refreshes a denied publication batch and keeps the files that can still publish', async () => {
    const { workbench, first, delegationBatches } = fixture();
    const read = workbench.readDelegation!;
    const artifact = () => ({
      kind: 'delegated-artifact' as const,
      id: crypto.randomUUID(),
      fileName: 'proof.txt',
      format: 'text' as const,
    });
    const withdrawn = artifact();
    const sibling = artifact();
    const other = artifact();
    const receipt = (files: (typeof withdrawn)[]) => ({
      id: crypto.randomUUID(),
      workspaceId: first.workspaceId,
      employeeInstanceId: first.employeeInstanceId,
      threadId: first.threadId,
      state: 'succeeded' as const,
      delegatedArtifacts: files,
    });
    const lead = receipt([withdrawn, sibling]);
    const peer = receipt([other]);
    const active = new AbortController().signal;
    const initial = [read(lead.id, active), read(peer.id, active)];
    await vi.waitFor(() => expect(delegationBatches).toHaveLength(1));
    delegationBatches[0]!.reply(Response.json({ statuses: [lead, peer] }));
    await Promise.all(initial);
    const before = [
      ...read.getArtifactsSnapshot!(lead.id)!.values(),
      ...read.getArtifactsSnapshot!(peer.id)!.values(),
    ];

    const current = [read(lead.id, active), read(peer.id, active)];
    await vi.waitFor(() => expect(delegationBatches).toHaveLength(2));
    delegationBatches[1]!.reply(new Response(null, { status: 403 }));
    await vi.waitFor(() => expect(delegationBatches).toHaveLength(3));
    expect(before.every(({ signal }) => signal.aborted)).toBe(true);
    expect(read.getArtifactsSnapshot!(lead.id)).toBeUndefined();
    expect(read.getArtifactsSnapshot!(peer.id)).toBeUndefined();

    const surviving = { ...lead, delegatedArtifacts: [sibling] };
    delegationBatches[2]!.reply(Response.json({ statuses: [surviving, peer] }));
    await expect(Promise.all(current)).resolves.toEqual([surviving, peer]);
    expect(read.getArtifactsSnapshot!(lead.id)?.has(withdrawn.id)).toBe(false);
    expect(
      read.getArtifactsSnapshot!(lead.id)?.get(sibling.id)?.signal.aborted,
    ).toBe(false);
    expect(
      read.getArtifactsSnapshot!(peer.id)?.get(other.id)?.signal.aborted,
    ).toBe(false);
  });

  it('withdraws previously displayed receipts and in-flight reads omitted by the first roster', async () => {
    const { workbench, first, delegationBatches, transport, cancel } =
      fixture();
    const read = workbench.readDelegation! as NonNullable<
      typeof workbench.readDelegation
    > & {
      getSnapshot(id: string): AbortSignal;
      subscribe(listener: () => void): () => void;
    };
    const signal = new AbortController().signal;
    const member = (id: string) => ({
      id,
      workspaceId: crypto.randomUUID(),
      threadId: crypto.randomUUID(),
      employeeInstanceId: crypto.randomUUID(),
    });
    const removed = member(crypto.randomUUID());
    const remaining = member(crypto.randomUUID());
    const statuses = [removed, remaining].map((task) => ({
      ...task,
      state: 'succeeded',
    }));
    let requestRoster!: () => void;
    const rosterRequested = new Promise<void>((resolve) => {
      requestRoster = resolve;
    });
    let releaseRoster!: () => void;
    const heldRoster = new Promise<void>((resolve) => {
      releaseRoster = resolve;
    });
    let attachmentSignal: AbortSignal | undefined;
    const memberSession = 'removed-member';
    const upstream = fetch;
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      if (
        path.endsWith('/rpc') &&
        JSON.parse(String(init.body)).endpoint === 'session/attachment'
      ) {
        attachmentSignal = init.signal!;
        return new Promise<Response>((_, reject) => {
          const active = attachmentSignal!;
          active.addEventListener('abort', () => reject(active.reason), {
            once: true,
          });
        });
      }
      if (!path.endsWith('/delegation?metrics=1')) return upstream(path, init);
      requestRoster();
      await heldRoster;
      return Response.json({
        lead: {
          workspaceId: first.workspaceId,
          threadId: first.threadId,
          employeeInstanceId: first.employeeInstanceId,
          nativeSessionId: first.nativeSessionId,
          employeeName: '负责人',
        },
        leadRunning: false,
        tasks: [
          {
            ...remaining,
            state: 'succeeded',
            description: '保留授权',
            nativeSessionId: 'remaining-member',
            employeeName: '同事',
          },
        ],
      });
    });
    try {
      const results = Promise.all(statuses.map(({ id }) => read(id, signal)));
      await vi.waitFor(() => expect(delegationBatches).toHaveLength(1));
      delegationBatches[0]!.reply(Response.json({ statuses }));
      await expect(results).resolves.toEqual(statuses);
      const copies = Array.from({ length: 2 }, () =>
        vi.fn(() => read.getSnapshot(removed.id).aborted),
      );
      const unsubscribe = copies.map((notify) => read.subscribe(notify));
      expect(read.getSnapshot(removed.id).aborted).toBe(false);
      workbench.retainTeamHistory!(
        first,
        memberSession,
        read.getSnapshot(removed.id),
      );
      const attachment = expect(
        transport.fetch('api/session/attachment', {
          method: 'POST',
          body: JSON.stringify({
            type: 'client-request',
            rpcId: 'member-attachment',
            method: 'session/attachment',
            payload: {
              args: {
                request: {
                  sessionId: memberSession,
                  attachmentId: 'attachment',
                },
              },
            },
          }),
        }),
      ).rejects.toMatchObject({ name: 'DelegationStatusUnavailable' });
      void attachment.catch(() => {});
      await vi.waitFor(() => expect(attachmentSignal?.aborted).toBe(false));
      const roster = workbench.readDelegationTeam!(first, signal);
      void roster.catch(() => {});
      await rosterRequested;
      const delivered = vi.fn();
      const late = expect(
        read(removed.id, signal).then(delivered),
      ).rejects.toMatchObject({
        name: 'DelegationStatusUnavailable',
      });
      void late.catch(() => {});
      await vi.waitFor(() => expect(delegationBatches).toHaveLength(2));
      const statusResponse = Response.json({ statuses: [statuses[0]] });
      const decoded = vi.spyOn(statusResponse, 'json');
      delegationBatches[1]!.reply(statusResponse);
      await vi.waitFor(() => expect(decoded).toHaveBeenCalledOnce());
      expect(delivered).not.toHaveBeenCalled();
      releaseRoster();
      await roster;
      for (const notify of copies) expect(notify).toHaveReturnedWith(true);
      expect(read.getSnapshot(remaining.id).aborted).toBe(false);
      await late;
      await attachment;
      expect(attachmentSignal?.aborted).toBe(true);
      unsubscribe.forEach((off) => off());
    } finally {
      releaseRoster();
      cancel();
    }
  });

  it.each([false, true])(
    'covers a member in the next page after the same cursor changes authority (held root %s)',
    async (held) => {
      const {
        workbench,
        initialProjection,
        first,
        next,
        socket,
        connectionId,
        publishMux,
        cancel,
      } = fixture(true, held);
      const read = workbench.readDelegation! as NonNullable<
        typeof workbench.readDelegation
      > & {
        holdTarget(
          target: typeof next,
          signal: AbortSignal,
        ): AbortSignal | undefined;
        coverTarget(target: typeof next, signal: AbortSignal): Promise<void>;
      };
      const caller = new AbortController();
      const retained = held ? read.holdTarget(next, caller.signal) : undefined;
      if (held) expect(retained).toBeDefined();
      const page = (
        root: typeof first,
        revision: number,
        nextCursor: string | null,
      ) => ({
        ...initialProjection,
        revision,
        nextCursor,
        roots: [root],
        workspace: {
          ...initialProjection.workspace,
          sessions: initialProjection.workspace.sessions.filter(
            ({ id }) => id === root.threadId,
          ),
        },
      });
      const pending: {
        signal: AbortSignal;
        reply(response: Response): void;
      }[] = [];
      const upstream = fetch;
      vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
        if (
          !path.endsWith('/status') ||
          JSON.parse(String(init.body)).cursor !== 'members-page'
        )
          return upstream(path, init);
        return new Promise<Response>((reply) =>
          pending.push({ signal: init.signal!, reply }),
        );
      });
      try {
        publishMux(socket(), connectionId, page(first, 2, 'members-page'));
        const left = read.coverTarget(next, caller.signal);
        const right = read.coverTarget(next, caller.signal);
        void Promise.allSettled([left, right]);
        await vi.waitFor(() => expect(pending).toHaveLength(1));
        publishMux(socket(), connectionId, page(first, 3, 'members-page'));
        pending[0]!.reply(Response.json(page(next, 2, null)));
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        expect(
          workbench.getDirectory()?.roots.map(({ target }) => target),
        ).toEqual([first]);
        pending[1]!.reply(Response.json(page(next, 3, null)));
        await Promise.all([left, right]);
        const member = workbench
          .getDirectory()
          ?.roots.find(({ target }) => target.threadId === next.threadId);
        expect(member?.target).toEqual(next);
        if (held) expect(member?.signal).toBe(retained);
      } finally {
        caller.abort();
        cancel();
      }
    },
  );

  it.each([
    'unchanged',
    'paged',
    'unrelated-removed',
    'member-replaced',
    'paged-then-replaced',
  ] as const)(
    'fences an overlapping new receipt and first roster with %s directory authority',
    async (authority) => {
      const {
        workbench,
        first,
        next,
        delegationBatches,
        publishDirectory,
        cancel,
      } = fixture();
      const signal = new AbortController().signal;
      let enter!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      let reply!: (response: Response) => void;
      const response = new Promise<Response>((resolve) => {
        reply = resolve;
      });
      const upstream = fetch;
      vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
        if (!path.endsWith('/delegation?metrics=1'))
          return upstream(path, init);
        enter();
        return response.then((reply) => reply.clone());
      });
      const member = (root: typeof first) => ({
        workspaceId: root.workspaceId,
        employeeInstanceId: root.employeeInstanceId,
        threadId: root.threadId,
        nativeSessionId: root.nativeSessionId,
        employeeName: '同事',
      });
      const roster = {
        lead: member(first),
        leadRunning: false,
        tasks: [
          {
            ...member(next),
            id: crypto.randomUUID(),
            state: 'running',
            description: '原授权',
          },
        ],
      };
      try {
        const removed =
          authority === 'member-replaced' ||
          authority === 'paged-then-replaced';
        const paged =
          authority === 'paged' || authority === 'paged-then-replaced';
        if (authority === 'unrelated-removed')
          await publishDirectory([
            first,
            next,
            {
              ...next,
              threadId: crypto.randomUUID(),
              nativeSessionId: 'unrelated-member',
            },
          ]);
        const old = workbench
          .getDirectory()!
          .roots.find(({ target }) => target.threadId === next.threadId)!;
        const initial = workbench.readDelegationTeam!(first, signal);
        const verified = removed
          ? expect(initial).rejects.toThrow(
              'Team membership changed during roster read',
            )
          : expect(initial).resolves.toEqual(roster);
        await entered;
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const newTask = {
          id: crypto.randomUUID(),
          workspaceId: crypto.randomUUID(),
          employeeInstanceId: crypto.randomUUID(),
          threadId: crypto.randomUUID(),
          state: 'succeeded',
        };
        const fresh = workbench.readDelegation!(newTask.id, signal);
        await vi.advanceTimersByTimeAsync(20);
        expect(delegationBatches).toHaveLength(0);
        vi.useRealTimers();
        if (paged) {
          await publishDirectory([first], next.threadId, 'next-page');
          expect(old.signal.aborted).toBe(false);
          expect(workbench.isDirectoryRootUncovered!(old)).toBe(false);
        }
        if (removed) {
          await publishDirectory([first], next.threadId);
          expect(old.signal.aborted).toBe(true);
        }
        await publishDirectory([first, next]);
        if (!removed) expect(workbench.getDirectory()!.roots).toContain(old);
        reply(Response.json(roster));
        await verified;
        await vi.waitFor(() => expect(delegationBatches).toHaveLength(1));
        expect(delegationBatches[0]!.ids).toEqual([newTask.id]);
        delegationBatches[0]!.reply(Response.json({ statuses: [newTask] }));
        await expect(fresh).resolves.toEqual(newTask);
        if (removed)
          await expect(
            workbench.readDelegationTeam!(first, signal),
          ).resolves.toEqual(roster);
      } finally {
        vi.useRealTimers();
        cancel();
      }
    },
  );

  it.each([
    'accepted-pending',
    'response-lost',
    'proxy-timeout',
    'tracked-first-prompt',
  ] as const)(
    'recovers a %s prompt receipt by requestId without posting the input again',
    async (result) => {
      const { first, transport, workbench } = fixture();
      const taskId = crypto.randomUUID();
      const requestId = crypto.randomUUID();
      const root = workbench.getDirectory()!.roots[0]!;
      const tracked = result === 'tracked-first-prompt';
      if (tracked)
        expect(workbench.firstPrompt!.begin(root, requestId, '原始请求')).toBe(
          true,
        );
      const request = {
        sessionId: first.nativeSessionId,
        requestId,
        content: [{ type: 'text', text: '原始请求' }],
      };
      const send = vi.fn(async (_path: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        if (!body.promptReceipt) {
          if (result === 'response-lost')
            throw new TypeError('fixture response lost');
          if (result === 'proxy-timeout')
            return new Response(null, { status: 524 });
          return Response.json({ taskId, requestId }, { status: 202 });
        }
        expect(body.promptReceipt.taskId).toBe(
          result === 'accepted-pending' || tracked ? taskId : undefined,
        );
        expect(JSON.parse(body.envelope).payload.args).toEqual({
          request: { requestId, sessionId: request.sessionId },
        });
        return Response.json({
          type: 'server-response',
          rpcId: 'prompt-rpc',
          result: { ok: true, value: { accepted: true } },
        });
      });
      vi.stubGlobal('fetch', send);
      const timers = vi.spyOn(globalThis, 'setTimeout');
      try {
        const response = await transport.fetch('api/session/prompt', {
          method: 'POST',
          body: JSON.stringify({
            type: 'client-request',
            method: 'session/prompt',
            rpcId: 'prompt-rpc',
            payload: { args: { request } },
          }),
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          result: { value: { accepted: true } },
        });
        if (tracked)
          expect(workbench.firstPrompt!.read(root)).toMatchObject({
            requestId,
            phase: 'accepted',
          });
        expect(send).toHaveBeenCalledTimes(2);
        expect(
          JSON.parse(JSON.parse(String(send.mock.calls[0]![1].body)).envelope)
            .payload.args.request,
        ).toEqual(request);
        expect(timers.mock.calls.some(([, ms]) => ms === 1_000)).toBe(
          result === 'response-lost' || result === 'proxy-timeout',
        );
      } finally {
        timers.mockRestore();
      }
    },
  );

  it('rejects prompts during opening and detached prompts after commit', async () => {
    const { first, next, transport, requests, start, pending, commit } =
      fixture();
    const prompt = (sessionId: string) =>
      transport.fetch('api/session/prompt', {
        method: 'POST',
        body: JSON.stringify({
          type: 'client-request',
          method: 'session/prompt',
          rpcId: 'test-prompt',
          payload: { args: { request: { sessionId } } },
        }),
      });
    const intent = new AbortController();
    start(intent.signal);
    expect((await prompt(first.nativeSessionId)).status).toBe(409);
    expect(requests).toHaveLength(0);
    const committed = commit(next);
    pending[0]!.acknowledge();
    await committed;
    intent.abort();
    await Promise.resolve();
    expect((await prompt(first.nativeSessionId)).status).toBe(409);
    expect((await prompt(next.nativeSessionId)).status).toBe(200);
    expect(requests.filter(({ path }) => path.endsWith('/rpc'))).toHaveLength(
      1,
    );
  });

  it('labels only the retained peer history on the account HTTP and native mux', async () => {
    const {
      first,
      next,
      transport,
      socket,
      retainTeamHistory,
      historyScopes,
      frames,
    } = fixture();
    const history = (nativeSessionId: string) => {
      const payload = {
        args: {
          request: { address: { kind: 'session', sessionId: nativeSessionId } },
        },
      };
      socket().send(
        JSON.stringify({
          type: 'open',
          streamId: 'history',
          endpoint: 'session/follow',
          payload,
        }),
      );
      return transport.fetch('api/session/events', {
        method: 'POST',
        body: JSON.stringify({
          type: 'client-request',
          rpcId: 'page',
          method: 'session/events',
          payload,
        }),
      });
    };
    const stop = new AbortController();
    await history(next.nativeSessionId);
    retainTeamHistory(first, next.nativeSessionId, stop.signal);
    await history(next.nativeSessionId);
    await history(first.nativeSessionId);
    stop.abort();
    await history(next.nativeSessionId);
    expect(historyScopes).toEqual([
      undefined,
      first.threadId,
      undefined,
      undefined,
    ]);
    expect(
      frames.map(
        (frame) =>
          (frame as { payload: { teamThreadId?: string } }).payload
            .teamThreadId,
      ),
    ).toEqual(historyScopes);
  });

  it('retires reads only for the exact login on a successful logout', () => {
    const { workbench } = fixture();
    const reads = workbench.queryReadAuthority!();
    expect(workbench.confirmLogout!(crypto.randomUUID())).toBe(false);
    expect(reads.aborted).toBe(false);
    expect(workbench.signal.aborted).toBe(false);
    expect(workbench.confirmLogout!(workbench.loginSessionId!)).toBe(true);
    expect(reads.aborted).toBe(true);
    expect(workbench.signal.reason).toBe('sign-in');
    expect(workbench.confirmLogout!(workbench.loginSessionId!)).toBe(false);
  });

  it('focuses a plugin root on the Host before recording browser history', async () => {
    const { first, next, pending, reads, state, open, focus, commit, read } =
      fixture();
    const navigation = new AbortController();
    const opened = open(next, navigation.signal, false);
    expect(pending.map(({ threadId }) => threadId)).toEqual([next.threadId]);
    expect(history.pushState).not.toHaveBeenCalled();
    expect(history.replaceState).not.toHaveBeenCalled();
    pending[0]!.acknowledge();
    await expect(opened).resolves.toBe(next.threadId);
    focus(next);
    navigation.abort();
    await expect(read(next)).resolves.toEqual(state);
    expect(reads).toEqual([next.nativeSessionId]);
    await expect(read(first)).rejects.toThrow('Session unavailable');
    commit(next);
    expect(pending).toHaveLength(1);
    expect(history.pushState).toHaveBeenCalledOnce();
  });

  it('holds selected-root reads through the select receipt and native commit', async () => {
    const {
      first,
      next,
      pending,
      reads,
      modelReads,
      open,
      read,
      modelCatalog,
      commit,
    } = fixture();
    const navigation = new AbortController();
    const opened = open(next, navigation.signal);
    await expect(read(first)).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Session unavailable',
    });
    const catalog = modelCatalog();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    expect(reads).toEqual([]);
    expect(modelReads).toEqual([]);

    pending[0]!.acknowledge(next.threadId);
    await expect(opened).resolves.toBe(next.threadId);
    expect(reads).toEqual([]);
    expect(modelReads).toEqual([]);
    expect(pending).toHaveLength(1);

    commit(next);
    navigation.abort();
    await expect(catalog).resolves.toMatchObject({ status: 200 });
    await read(next);
    expect(modelReads).toHaveLength(1);
    expect(reads).toEqual([next.nativeSessionId]);
    expect(pending).toHaveLength(1);
  });

  it.each([true, false])(
    'cancels an in-flight model catalog when selection changes (canonical request %s)',
    async (canonical) => {
      const f = fixture();
      let reportSent!: (scope: AbortSignal) => void;
      const sent = new Promise<AbortSignal>((resolve) => {
        reportSent = resolve;
      });
      let replyLate!: (reply: Response) => void;
      const lateReply = new Promise<Response>((resolve) => {
        replyLate = resolve;
      });
      const original = fetch;
      const rpcId = crypto.randomUUID();
      let firstRead = true;
      vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
        if (
          firstRead &&
          url.endsWith('/rpc') &&
          JSON.parse(String(init.body)).endpoint === 'models/catalog'
        ) {
          firstRead = false;
          reportSent(init.signal!);
          return lateReply;
        }
        return original(url, init);
      });
      try {
        const catalog = f.transport.fetch('api/models/catalog', {
          method: 'POST',
          body: canonical
            ? JSON.stringify({
                type: 'client-request',
                rpcId,
                method: 'models/catalog',
                payload: { args: {} },
              })
            : '{}',
        });
        const cancelled = expect(catalog).rejects.toMatchObject({
          name: 'AbortError',
        });
        const scope = await sent;
        const selected = f.commit(f.next);
        expect(scope.aborted).toBe(true);
        f.pending[0]!.acknowledge();
        replyLate(
          Response.json({
            type: 'server-response',
            rpcId,
            result: { ok: true, value: [] },
          }),
        );
        await cancelled;
        await selected;
        await expect(f.modelCatalog()).resolves.toMatchObject({ status: 200 });
      } finally {
        f.cancel();
      }
    },
  );

  it.each(['complete', 'cancel'] as const)(
    'shares a hot Host receipt with the model catalog when the plugin can %s',
    async (outcome) => {
      const { next, pending, modelReads, commit, open, modelCatalog } =
        fixture();
      commit(next);
      const catalog = modelCatalog();
      const navigation = new AbortController();
      const plugin = open(next, navigation.signal, false);
      expect(pending.map(({ threadId }) => threadId)).toEqual([next.threadId]);
      expect(modelReads).toEqual([]);
      if (outcome === 'cancel') {
        navigation.abort();
        await expect(plugin).rejects.toMatchObject({ name: 'AbortError' });
        expect(pending[0]!.signal.aborted).toBe(false);
        pending[0]!.acknowledge();
      } else {
        pending[0]!.acknowledge();
        await expect(plugin).resolves.toBe(next.threadId);
        navigation.abort();
      }
      await expect(catalog).resolves.toMatchObject({ status: 200 });
      expect(modelReads).toHaveLength(1);
      expect(pending).toHaveLength(1);
    },
  );
  it('fences the old root while waiting for a locally known target to mount', async () => {
    const {
      first,
      next,
      pending,
      reads,
      modelReads,
      start,
      read,
      modelCatalog,
      commit,
    } = fixture();
    const navigation = new AbortController();
    start(navigation.signal);
    const stale = expect(read(first)).rejects.toThrow('Session unavailable');
    const catalog = modelCatalog();
    expect(pending).toEqual([]);
    expect(reads).toEqual([]);
    expect(modelReads).toEqual([]);

    commit(next);
    navigation.abort();
    await stale;
    expect(pending.map(({ threadId }) => threadId)).toEqual([next.threadId]);
    expect(modelReads).toEqual([]);
    pending[0]!.acknowledge();
    await expect(catalog).resolves.toMatchObject({ status: 200 });
    expect(modelReads).toHaveLength(1);
    expect(reads).toEqual([]);
  });

  it('cancels exact-root Team access on navigation', async () => {
    const { first, start, read, readSignals } = fixture();
    const stale = expect(read(first)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(readSignals).toHaveLength(1);
    const navigation = new AbortController();
    start(navigation.signal);
    expect(readSignals[0]!.aborted).toBe(true);
    await stale;
    navigation.abort();
  });

  it('rejects a different thread or employee before joining pending focus', async () => {
    const { first, next, pending, reads, commit, read } = fixture();
    commit(next);
    await expect(read(first)).rejects.toThrow('Session unavailable');
    await expect(
      read({ ...next, employeeInstanceId: crypto.randomUUID() }),
    ).rejects.toThrow('Session unavailable');
    expect(pending.map(({ threadId }) => threadId)).toEqual([next.threadId]);
    expect(pending[0]!.signal.aborted).toBe(false);
    expect(reads).toEqual([]);
    pending[0]!.acknowledge();
  });

  it('keeps a current request on its exact acknowledgement across the same commit', async () => {
    const { first, next, pending, reads, state, commit, read } = fixture();
    commit(next);
    commit(first);
    const result = read(first);
    commit(first);
    expect(pending.map(({ threadId }) => threadId)).toEqual([
      next.threadId,
      first.threadId,
    ]);
    expect(pending[0]!.signal.aborted).toBe(true);
    expect(pending[1]!.signal.aborted).toBe(false);
    expect(reads).toEqual([]);
    pending[1]!.acknowledge();
    await expect(result).resolves.toEqual(state);
    expect(reads).toEqual([first.nativeSessionId]);
    pending[0]!.acknowledge();
  });

  it('fences a response that acknowledges the wrong thread', async () => {
    const { first, next, pending, reads, commit, read } = fixture();
    commit(next);
    const result = expect(read(next)).rejects.toThrow('Session unavailable');
    pending[0]!.acknowledge(first.threadId);
    await result;
    expect(reads).toEqual([]);
  });

  it('shares an invalid selection receipt with scoped reads until explicit retry', async () => {
    const { first, next, pending, commit, modelCatalog, open } = fixture();
    const selected = commit(next);
    pending[0]!.acknowledge(first.threadId);
    await expect(selected).rejects.toThrow('Session unavailable');
    const departed = new AbortController();
    const cancelled = modelCatalog(departed.signal);
    departed.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    await expect(modelCatalog()).resolves.toMatchObject({ status: 503 });
    expect(pending).toHaveLength(1);
    const navigation = new AbortController();
    const retry = open(next, navigation.signal, false);
    expect(pending).toHaveLength(2);
    pending[1]!.acknowledge();
    await expect(retry).resolves.toBe(next.threadId);
    navigation.abort();
  });

  it('keeps scoped reads closed when the selected root is absent', async () => {
    const { first, pending, modelCatalog, read } = fixture(false);
    await expect(modelCatalog()).resolves.toMatchObject({ status: 503 });
    await expect(modelCatalog(AbortSignal.abort())).rejects.toMatchObject({
      name: 'AbortError',
    });
    await expect(read(first)).rejects.toThrow('Session unavailable');
    expect(pending).toEqual([]);
  });

  it('rejects a selection receipt predating the admitted account directory', async () => {
    const { next, pending, open } = fixture();
    const navigation = new AbortController();
    const plugin = open(next, navigation.signal, false);
    expect(pending).toHaveLength(1);
    pending[0]!.acknowledge(undefined, 0);
    await expect(plugin).rejects.toThrow('Session unavailable');
    navigation.abort();
  });

  it.each(['current', 'withdrawn', 'replaced'] as const)(
    'joins the Host receipt against the newer directory with a %s root',
    async (state) => {
      const { next, first, pending, open, publishDirectory, directoryRoots } =
        fixture();
      const navigation = new AbortController();
      const selecting = open(next, navigation.signal, false);
      const outcome =
        state === 'current'
          ? expect(selecting).resolves.toBe(next.threadId)
          : expect(selecting).rejects.toThrow('Session unavailable');
      const roots =
        state === 'current'
          ? [first, next]
          : state === 'withdrawn'
            ? [first]
            : [
                first,
                { ...next, nativeSessionId: 'replacement-native-session' },
              ];
      await publishDirectory(roots);
      pending[0]!.acknowledge();
      if (state === 'current') {
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        pending[1]!.acknowledge(next.threadId, 3, roots);
      }
      await outcome;
      expect(directoryRoots()).toEqual(roots);
      navigation.abort();
    },
  );

  it.each([false, true])(
    'dispatches the durable warm draft without a click-time write (other tab takes the lost draft=%s)',
    async (taken) => {
      stubDraftViewLocks();
      const preparing = deferred<void>();
      const releasePreparation = deferred<void>();
      heldDraftCommit = () => {
        heldDraftCommit = undefined;
        preparing.resolve();
        return releasePreparation.promise;
      };
      const f = fixture();
      const { workspaceId, employeeInstanceId, personId, organizationId } =
        f.first;
      const employeeVersionId =
        f.bootstrap.directory.workspace.employees[0]!.currentVersion.id;
      const scope = JSON.stringify([
        f.workbench.loginSessionId,
        personId,
        organizationId,
        workspaceId,
        employeeInstanceId,
        'draft-first-prompt',
      ]);
      const otherDocument = new AbortController();
      const navigation = new AbortController();
      const retry = new AbortController();
      const releaseClickWrites = deferred<void>();
      let db: IDBDatabase | undefined;
      try {
        await preparing.promise;
        expect(f.pending).toEqual([]);
        releasePreparation.resolve();
        db = await openAccountIntentDatabase();
        const read = db
          .transaction(accountIntentStore)
          .objectStore(accountIntentStore)
          .get('allrice:account-new:' + scope);
        const [claim] = await new Promise<
          { id: string; viewOwners: unknown[] }[]
        >((resolve) => {
          read.onsuccess = () => resolve(read.result);
        });
        assert(claim);
        expect(claim.viewOwners).toHaveLength(1);
        const other = createAccountBlankIntents(false, otherDocument.signal);
        const otherPreparation = await other.prepareFresh(
          scope,
          f.first.threadId,
          employeeVersionId,
          otherDocument.signal,
          () => true,
        );
        assert(otherPreparation && otherPreparation.id !== claim.id);
        await other.discardPrepared(
          scope,
          otherPreparation,
          otherDocument.signal,
        );
        await expect(
          other.claim(
            scope,
            f.first.threadId,
            false,
            otherDocument.signal,
            () => true,
            undefined,
            crypto.randomUUID(),
            { employeeVersionId, preferred: claim.id, restoreOnly: true },
          ),
        ).resolves.toBeUndefined();

        const laterWrites = vi.fn(() => releaseClickWrites.promise);
        heldDraftCommit = laterWrites;
        const opening = f.workbench.openThread(
          { workspaceId, employeeInstanceId },
          {
            create: true,
            draft: true,
            signal: navigation.signal,
            onDraftViewLease() {},
          },
        );
        void opening.catch(() => {});
        await vi.waitFor(() => expect(f.pending).toHaveLength(1));
        expect(laterWrites).not.toHaveBeenCalled();
        expect(f.pending[0]!.operationId).toBe(claim.id);
        f.pending[0]!.loseReceipt();
        await vi.waitFor(() => expect(f.pending).toHaveLength(2));
        expect(f.pending[1]!.operationId).toBe(claim.id);
        expect(laterWrites).not.toHaveBeenCalled();
        f.pending[1]!.loseReceipt();
        releaseClickWrites.resolve();
        await expect(opening).rejects.toThrow('Session unavailable');
        if (taken) navigation.abort();
        const otherLease = crypto.randomUUID();
        const competing = await other.claim(
          scope,
          f.first.threadId,
          false,
          otherDocument.signal,
          () => true,
          undefined,
          otherLease,
          { employeeVersionId },
        );
        assert(competing && competing !== 'checking');
        if (taken) {
          expect(competing).toBe(claim.id);
        } else {
          expect(competing).not.toBe(claim.id);
          await other.occupy(
            scope,
            competing,
            otherLease,
            false,
            otherDocument.signal,
          );
          navigation.abort();
        }

        const resumed = f.workbench.openThread(
          { workspaceId, employeeInstanceId },
          {
            create: true,
            draft: true,
            signal: retry.signal,
            onDraftViewLease() {},
          },
        );
        void resumed.catch(() => {});
        await vi.waitFor(() => expect(f.pending).toHaveLength(3));
        const operationId = f.pending[2]!.operationId;
        assert(operationId);
        if (taken) expect(operationId).not.toBe(claim.id);
        else expect(operationId).toBe(claim.id);
        f.pending[2]!.acknowledge(operationId, 2, [
          f.first,
          f.next,
          {
            ...f.next,
            threadId: operationId,
            nativeSessionId: 'native-prepared',
          },
        ]);
        await expect(resumed).resolves.toBe(operationId);
      } finally {
        releasePreparation.resolve();
        releaseClickWrites.resolve();
        heldDraftCommit = undefined;
        navigation.abort();
        retry.abort();
        otherDocument.abort();
        f.cancel();
        db?.close();
      }
    },
  );

  it.each([404, 403] as const)(
    'releases the failed creation ID after a terminal %s reply',
    async (status) => {
      stubDraftViewLocks();
      const f = fixture();
      const { workspaceId, employeeInstanceId, personId, organizationId } =
        f.first;
      const key =
        'allrice:account-new:' +
        JSON.stringify([
          f.workbench.loginSessionId,
          personId,
          organizationId,
          workspaceId,
          employeeInstanceId,
          'draft-first-prompt',
        ]);
      const db = await openAccountIntentDatabase();
      const first = new AbortController();
      const next = new AbortController();
      const read = () =>
        new Promise<unknown>((resolve) => {
          const request = db
            .transaction(accountIntentStore)
            .objectStore(accountIntentStore)
            .get(key);
          request.onsuccess = () => resolve(request.result);
        });
      const open = (signal: AbortSignal) =>
        f.workbench.openThread(
          { workspaceId, employeeInstanceId },
          { create: true, draft: true, signal, onDraftViewLease() {} },
        );
      try {
        await vi.waitFor(async () =>
          expect(await read()).toEqual([
            expect.objectContaining({ preclaimed: true }),
          ]),
        );
        const opening = open(first.signal);
        void opening.catch(() => {});
        await vi.waitFor(() => expect(f.pending).toHaveLength(1));
        const failedId = f.pending[0]!.operationId;
        assert(failedId);
        expect(
          f.requests.find(({ path }) => path.endsWith('/select'))?.body
            .selection,
        ).not.toHaveProperty('threadId');
        f.pending[0]!.deny(status);
        if (status === 404)
          await expect(opening).rejects.toBeInstanceOf(
            AccountThreadDataUnavailable,
          );
        else
          await expect(opening).rejects.toMatchObject({
            name: 'NotAllowedError',
          });
        expect(await read()).toEqual([
          expect.objectContaining({
            id: failedId,
            phase: 'retired',
            unavailable: true,
          }),
        ]);

        first.abort();
        // Clear the ledger so a surviving in-memory retry would replay the old UUID.
        await new Promise<void>((resolve) => {
          const transaction = db.transaction(accountIntentStore, 'readwrite');
          transaction.objectStore(accountIntentStore).delete(key);
          transaction.oncomplete = () => resolve();
        });
        const reopened = open(next.signal);
        void reopened.catch(() => {});
        await vi.waitFor(() => expect(f.pending).toHaveLength(2));
        const operationId = f.pending[1]!.operationId;
        assert(operationId && operationId !== failedId);
        f.pending[1]!.acknowledge(operationId, 2, [
          f.first,
          f.next,
          {
            ...f.next,
            threadId: operationId,
            nativeSessionId: 'native-after-create-rejection',
          },
        ]);
        await expect(reopened).resolves.toBe(operationId);
      } finally {
        first.abort();
        next.abort();
        f.cancel();
        await f.draftCleanup();
        db.close();
      }
    },
  );

  it.each(['another draft', 'erased storage'] as const)(
    'declines a preclaim that no longer matches the ledger after %s',
    async (state) => {
      stubDraftViewLocks();
      const author = new AbortController();
      const otherDocument = new AbortController();
      const scope = crypto.randomUUID();
      const anchor = crypto.randomUUID();
      const version = crypto.randomUUID();
      const store = createAccountBlankIntents(false, author.signal);
      try {
        const claim = await store.prepareFresh(
          scope,
          anchor,
          version,
          author.signal,
          () => true,
        );
        assert(claim);
        await expect(
          store.validatePrepared(
            scope,
            claim,
            version,
            author.signal,
            () => true,
          ),
        ).resolves.toBe(true);
        if (state === 'another draft') {
          const other = createAccountBlankIntents(false, otherDocument.signal);
          const id = await other.claim(
            scope,
            anchor,
            false,
            otherDocument.signal,
            () => 'unpublished',
            undefined,
            crypto.randomUUID(),
            { employeeVersionId: version },
          );
          assert(id && id !== 'checking' && id !== claim.id);
          await expect(
            store.validatePrepared(
              scope,
              claim,
              version,
              author.signal,
              () => true,
            ),
          ).resolves.toBe(false);
          await store.discardPrepared(scope, claim, author.signal);
          expect(
            await store.readIntent(scope, claim.id, author.signal),
          ).toBeUndefined();
          expect(
            await other.readIntent(scope, id, otherDocument.signal),
          ).toMatchObject({ id });
        } else {
          const db = await openAccountIntentDatabase();
          const transaction = db.transaction(accountIntentStore, 'readwrite');
          transaction
            .objectStore(accountIntentStore)
            .delete('allrice:account-new:' + scope);
          await new Promise<void>((resolve) => {
            transaction.oncomplete = () => resolve();
          });
          db.close();
          await expect(
            store.validatePrepared(
              scope,
              claim,
              version,
              author.signal,
              () => true,
            ),
          ).resolves.toBe(false);
        }
      } finally {
        author.abort();
        otherDocument.abort();
      }
    },
  );

  it.each([
    'accepted',
    'evicted after archive',
    'empty ledger',
    'unusable',
    'historical',
    'checking',
  ] as const)(
    'retries a dispatched preclaim according to its ledger when %s',
    async (state) => {
      stubDraftViewLocks();
      const owner = new AbortController();
      const { signal } = owner;
      const store = createAccountBlankIntents(false, signal);
      const scope = crypto.randomUUID();
      const anchor = crypto.randomUUID();
      const employeeVersionId = crypto.randomUUID();
      try {
        const claim = await store.prepareFresh(
          scope,
          anchor,
          employeeVersionId,
          signal,
          () => true,
        );
        assert(claim);
        if (state === 'accepted') {
          await store.change(scope, claim.id, 'accepted', signal);
        } else if (state === 'evicted after archive') {
          const other = createAccountBlankIntents(false, signal);
          await other.change(scope, claim.id, 'retire-empty', signal);
          const replacement = await other.prepareFresh(
            scope,
            anchor,
            employeeVersionId,
            signal,
            () => true,
          );
          assert(replacement && replacement.id !== claim.id);
        } else {
          await store.discardPrepared(scope, claim, signal);
        }
        const onRetryResolved = vi.fn();
        const usable = vi.fn(() =>
          state === 'unusable'
            ? false
            : state === 'checking'
              ? ('checking' as const)
              : ('unpublished' as const),
        );
        const next = await store.claim(
          scope,
          anchor,
          false,
          signal,
          usable,
          state === 'historical' ? claim.id : undefined,
          crypto.randomUUID(),
          { employeeVersionId, retryCreationId: claim.id, onRetryResolved },
        );
        if (state === 'checking' || state === 'empty ledger') {
          expect(next).toBe(state === 'checking' ? 'checking' : claim.id);
          expect(onRetryResolved).not.toHaveBeenCalled();
        } else {
          expect(next).toEqual(expect.any(String));
          expect(next).not.toBe(claim.id);
          expect(onRetryResolved).toHaveBeenCalledExactlyOnceWith(claim.id);
        }
        if (['empty ledger', 'unusable', 'checking'].includes(state))
          expect(usable).toHaveBeenCalledExactlyOnceWith(
            claim.id,
            false,
            false,
          );
        else expect(usable).not.toHaveBeenCalledWith(claim.id, false, false);
      } finally {
        owner.abort();
      }
    },
  );

  it.each([
    'preparation',
    'ordinary claim',
    'published ordinary claim',
    'retired prompt ordinary claim',
  ] as const)(
    'recovers a dead document’s possible creation receipt through %s',
    async (method) => {
      const held = stubDraftViewLocks();
      const first = new AbortController();
      const second = new AbortController();
      const scope = crypto.randomUUID();
      const anchor = crypto.randomUUID();
      const version = crypto.randomUUID();
      const store = createAccountBlankIntents(false, first.signal);
      const recovery = createAccountBlankIntents(false, second.signal);
      try {
        const original = await store.prepareFresh(
          scope,
          anchor,
          version,
          first.signal,
          () => true,
        );
        assert(original);
        const retiredPrompt = method === 'retired prompt ordinary claim';
        const listed = retiredPrompt || method === 'published ordinary claim';
        const requestId = 'rejected-first-prompt';
        if (listed)
          await expect(
            store.confirmPublication(
              scope,
              original.id,
              original.lease,
              first.signal,
            ),
          ).resolves.toBe(true);
        if (retiredPrompt) {
          await store.change(
            scope,
            original.id,
            'sending',
            first.signal,
            requestId,
          );
          await store.change(
            scope,
            original.id,
            'retired',
            first.signal,
            requestId,
          );
        }
        first.abort();
        await vi.waitFor(() => expect(held.size).toBe(1));
        if (method === 'preparation') {
          const claimed = await recovery.prepareFresh(
            scope,
            anchor,
            version,
            second.signal,
            () => true,
          );
          assert(claimed);
          expect(claimed).toMatchObject({ id: original.id, recovered: true });
          expect(claimed.lease).not.toBe(original.lease);
          await recovery.discardPrepared(scope, claimed, second.signal);
        } else {
          const lease = crypto.randomUUID();
          await expect(
            recovery.claim(
              scope,
              anchor,
              false,
              second.signal,
              () => 'unpublished',
              undefined,
              lease,
              {
                employeeVersionId: version,
                isListed: () => listed,
              },
            ),
          ).resolves.toBe(original.id);
          await recovery.occupy(
            scope,
            original.id,
            lease,
            false,
            second.signal,
          );
        }
        expect(
          await recovery.readIntent(
            scope,
            original.id,
            second.signal,
            retiredPrompt,
          ),
        ).toMatchObject({
          id: original.id,
          viewOwners: [],
          ...(retiredPrompt && { phase: 'retired', requestId }),
        });
      } finally {
        first.abort();
        second.abort();
      }
    },
  );

  it('keeps the prepared UUID when a prior root is withdrawn after a same-employee switch', async () => {
    stubDraftViewLocks();
    const prepared = deferred<void>();
    heldDraftCommit = () => {
      heldDraftCommit = undefined;
      prepared.resolve();
      return Promise.resolve();
    };
    const f = fixture();
    const db = await openAccountIntentDatabase();
    const { workspaceId, employeeInstanceId, personId, organizationId } =
      f.first;
    const scope = JSON.stringify([
      f.workbench.loginSessionId,
      personId,
      organizationId,
      workspaceId,
      employeeInstanceId,
      'draft-first-prompt',
    ]);
    const read = () =>
      new Promise<{ id: string }[]>((resolve) => {
        const request = db
          .transaction(accountIntentStore)
          .objectStore(accountIntentStore)
          .get('allrice:account-new:' + scope);
        request.onsuccess = () => resolve(request.result);
      });
    try {
      await prepared.promise;
      const [original] = await read();
      assert(original);
      const focused = f.focus(f.next);
      f.pending[0]!.acknowledge(f.next.threadId, 2);
      await focused;
      const directory = f.bootstrap.directory;
      f.publishMux(f.socket(), f.connectionId, {
        ...directory,
        revision: 3,
        roots: [f.next],
        workspace: {
          ...directory.workspace,
          sessions: directory.workspace.sessions.filter(
            ({ id }) => id !== f.first.threadId,
          ),
        },
      });
      expect(f.directoryRoots()).toEqual([f.next]);
      expect(await read()).toEqual([original]);
    } finally {
      heldDraftCommit = undefined;
      f.cancel();
      await f.draftCleanup();
      db.close();
    }
  });

  it('drops the unused reservation and retry when the directory withdraws write access', async () => {
    stubDraftViewLocks();
    const f = fixture();
    const db = await openAccountIntentDatabase();
    const { workspaceId, employeeInstanceId, personId, organizationId } =
      f.first;
    const directory = f.bootstrap.directory;
    directory.workspace.writable = true;
    const key =
      'allrice:account-new:' +
      JSON.stringify([
        f.workbench.loginSessionId,
        personId,
        organizationId,
        workspaceId,
        employeeInstanceId,
        'draft-first-prompt',
      ]);
    const project = (revision: number, writable: boolean) =>
      f.publishMux(f.socket(), f.connectionId, {
        ...directory,
        revision,
        workspace: { ...directory.workspace, writable },
      });
    const read = () =>
      new Promise<unknown>((resolve) => {
        const request = db
          .transaction(accountIntentStore)
          .objectStore(accountIntentStore)
          .get(key);
        request.onsuccess = () => resolve(request.result);
      });
    const open = (signal: AbortSignal) =>
      f.workbench.openThread(
        { workspaceId, employeeInstanceId },
        { create: true, draft: true, signal, onDraftViewLease() {} },
      );
    const first = new AbortController();
    const next = new AbortController();
    try {
      project(2, true);
      await vi.waitFor(async () =>
        expect(await read()).toEqual([
          expect.objectContaining({ preclaimed: true }),
        ]),
      );
      const failed = expect(open(first.signal)).rejects.toThrow(
        'Session unavailable',
      );
      await vi.waitFor(() => expect(f.pending).toHaveLength(1));
      const lostId = f.pending[0]!.operationId;
      assert(lostId);
      f.pending[0]!.loseReceipt();
      await vi.waitFor(() => expect(f.pending).toHaveLength(2));
      f.pending[1]!.loseReceipt();
      await failed;
      first.abort();
      await new Promise<void>((resolve) => {
        const tx = db.transaction(accountIntentStore, 'readwrite');
        tx.objectStore(accountIntentStore).delete(key);
        tx.oncomplete = () => resolve();
      });
      const focused = f.focus(f.next);
      f.pending[2]!.acknowledge(f.next.threadId, 3);
      await focused;
      await vi.waitFor(async () =>
        expect(await read()).toEqual([
          expect.objectContaining({ preclaimed: true }),
        ]),
      );
      project(4, false);
      expect(f.workbench.getDirectory()?.workspace.writable).toBe(false);
      await vi.waitFor(async () => expect(await read()).toBeUndefined());
      project(5, true);
      const reopened = open(next.signal);
      void reopened.catch(() => {});
      await vi.waitFor(() => expect(f.pending).toHaveLength(4));
      const operationId = f.pending[3]!.operationId;
      assert(operationId && operationId !== lostId);
      f.pending[3]!.acknowledge(operationId, 6, [
        f.first,
        f.next,
        {
          ...f.next,
          threadId: operationId,
          nativeSessionId: 'native-after-write-access',
        },
      ]);
      await expect(reopened).resolves.toBe(operationId);
    } finally {
      first.abort();
      next.abort();
      f.cancel();
      await f.draftCleanup();
      db.close();
    }
  });

  it('waits for the unused reservation to be deleted before closing a denied document', async () => {
    stubDraftViewLocks();
    const prepared = deferred<void>();
    heldDraftCommit = () => {
      heldDraftCommit = undefined;
      prepared.resolve();
      return Promise.resolve();
    };
    const f = fixture();
    const releasing = deferred<void>();
    const release = deferred<void>();
    const db = await openAccountIntentDatabase();
    const { workspaceId, employeeInstanceId, personId, organizationId } =
      f.first;
    const key =
      'allrice:account-new:' +
      JSON.stringify([
        f.workbench.loginSessionId,
        personId,
        organizationId,
        workspaceId,
        employeeInstanceId,
        'draft-first-prompt',
      ]);
    const readLedger = () =>
      new Promise<unknown>((resolve) => {
        const request = db
          .transaction(accountIntentStore)
          .objectStore(accountIntentStore)
          .get(key);
        request.onsuccess = () => resolve(request.result);
      });
    try {
      await prepared.promise;
      expect(await readLedger()).toEqual([
        expect.objectContaining({ preclaimed: true }),
      ]);
      heldDraftCommit = () => {
        heldDraftCommit = undefined;
        releasing.resolve();
        return release.promise;
      };
      f.socket().dispatchEvent(
        new MessageEvent('message', {
          data: accountFramePrefix + JSON.stringify({ type: 'revoked' }),
        }),
      );
      expect(f.workbench.signal.reason).toBe('denied');
      const closed = vi.fn();
      const cleaned = vi.fn();
      const closing = f.close().then(closed);
      const cleanup = f.draftCleanup().then(cleaned);
      await releasing.promise;
      expect(closed).not.toHaveBeenCalled();
      expect(cleaned).not.toHaveBeenCalled();
      release.resolve();
      await Promise.all([closing, cleanup]);
      expect(closed).toHaveBeenCalledOnce();
      expect(cleaned).toHaveBeenCalledExactlyOnceWith(true);
      expect(await readLedger()).toBeUndefined();
    } finally {
      release.resolve();
      heldDraftCommit = undefined;
      f.cancel();
      db.close();
    }
  });

  it.each([
    {
      outcome: 'exact readback still awaits the first prompt',
      readback: true,
      awaitingFirstPrompt: true,
      duringLease: false,
      fresh: undefined,
    },
    {
      outcome: 'exact readback confirms the first prompt',
      readback: true,
      awaitingFirstPrompt: false,
      duringLease: false,
      fresh: undefined,
    },
    {
      outcome: 'the directory advances while recording the new draft lease',
      readback: true,
      awaitingFirstPrompt: true,
      duringLease: true,
      fresh: undefined,
    },
    {
      outcome: 'lease-time readback reports the new draft unavailable',
      readback: true,
      awaitingFirstPrompt: true,
      duringLease: true,
      fresh: undefined,
    },
    {
      outcome: 'a task update confirms the prompt before creation finishes',
      readback: false,
      awaitingFirstPrompt: false,
      duringLease: false,
      fresh: undefined,
    },
    {
      outcome: 'publication aborts and the current draft retries',
      readback: false,
      awaitingFirstPrompt: true,
      duringLease: false,
      fresh: 'retry',
    },
    {
      outcome:
        'Forward restores the draft before a pending Back releases its view',
      readback: false,
      awaitingFirstPrompt: true,
      duringLease: false,
      fresh: 'return',
    },
    {
      outcome: 'the view releases its lease while publication is pending',
      readback: false,
      awaitingFirstPrompt: true,
      duringLease: false,
      fresh: 'released',
    },
    {
      outcome: 'the directory revokes a root while publication is pending',
      readback: false,
      awaitingFirstPrompt: true,
      duringLease: false,
      fresh: 'withdrawn',
    },
  ])(
    'reconciles the native draft when $outcome',
    async ({ outcome, readback, awaitingFirstPrompt, duringLease, fresh }) => {
      const unavailable =
        outcome === 'lease-time readback reports the new draft unavailable';
      const f = fixture();
      const socket = f.socket();
      const original = fetch;
      const select = vi.fn();
      const {
        workspaceId,
        employeeInstanceId,
        nativeWorkspaceId,
        nativeSessionId,
      } = f.next;
      const nativeDraft = {
        session: {
          sessionId: nativeSessionId,
          updatedAt: 0,
          agentAvailable: true,
          blank: true,
          running: false,
        },
        workspace: {
          workspaceId: nativeWorkspaceId,
          path: '/work',
          title: 'Workspace',
          createdAt: '2026-12-04T00:00:00Z',
          updatedAt: '2026-12-04T00:00:00Z',
        },
      };
      let confirmed: AccountBootstrap['directory'] | undefined;
      const writing = deferred<void>();
      const releaseWrite = deferred<void>();
      const leaving = deferred<void>();
      const ownView = new AbortController();
      const returnedView = new AbortController();
      let confirmPublication: (() => Promise<boolean>) | undefined;
      const onDraftViewLease: NonNullable<
        Parameters<typeof f.workbench.openThread>[1]['onDraftViewLease']
      > = (root, adopt) => {
        const view = AbortSignal.any([ownView.signal, root.signal]);
        confirmPublication = adopt(view, () => !view.aborted);
      };
      vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
        if (!url.endsWith('/select')) return original(url, init);
        const request = JSON.parse(String(init.body));
        select(request);
        if (!request.operationId) {
          if (
            fresh === 'return' &&
            request.selection.threadId === f.first.threadId
          ) {
            return new Promise<Response>((_, reject) => {
              leaving.resolve();
              init.signal?.addEventListener(
                'abort',
                () => reject(init.signal?.reason),
                {
                  once: true,
                },
              );
            });
          }
          assert(confirmed);
          if (unavailable)
            return Promise.resolve(
              Response.json(
                { error: { code: dEntrySavedThreadUnavailable } },
                { status: 404 },
              ),
            );
          return Promise.resolve(
            Response.json({
              threadId: request.selection.threadId,
              directory: confirmed,
            }),
          );
        }
        const threadId: string = request.operationId;
        const directory = {
          ...f.initialProjection,
          revision: 2,
          roots: [
            ...f.initialProjection.roots.filter((root) => root !== f.next),
            { ...f.next, threadId },
          ],
          workspace: {
            ...f.initialProjection.workspace,
            sessions: [
              f.initialProjection.workspace.sessions[0]!,
              {
                ...f.initialProjection.workspace.sessions[1]!,
                id: threadId,
                awaitingFirstPrompt: true as const,
              },
            ],
          },
        };
        const confirmedWorkspace = {
          ...directory.workspace,
          sessions: directory.workspace.sessions.map((row) =>
            row.id === threadId && !awaitingFirstPrompt
              ? { ...row, awaitingFirstPrompt: undefined }
              : row,
          ),
        };
        if (readback) {
          const advance = () =>
            f.publishMux(socket, f.connectionId, { ...directory, revision: 3 });
          if (duringLease)
            heldDraftCommit = async () => {
              heldDraftCommit = undefined;
              advance();
            };
          else advance();
          confirmed = {
            ...directory,
            revision: 4,
            workspace: confirmedWorkspace,
          };
        } else if (fresh) {
          confirmed = directory;
          heldDraftCommit = async (abort) => {
            heldDraftCommit = undefined;
            writing.resolve();
            await releaseWrite.promise;
            if (fresh === 'retry' || fresh === 'return') abort();
          };
        } else {
          f.publishMux(socket, f.connectionId, {
            ...directory,
            workspace: confirmedWorkspace,
            taskStatusFor: [nativeSessionId],
          });
        }
        return Promise.resolve(
          Response.json({ threadId, directory, nativeDraft }),
        );
      });
      const readNativeDraftCatalog = vi.fn(() => ({
        workspace: undefined,
        hasSession: false,
      }));
      const navigation = new AbortController();
      try {
        const opening = f.workbench.openThread(
          { workspaceId, employeeInstanceId },
          {
            create: true,
            draft: true,
            signal: navigation.signal,
            readNativeDraftCatalog,
            ...(fresh && { onDraftViewLease }),
          },
        );
        if (unavailable) {
          await expect(opening).rejects.toBeInstanceOf(
            AccountThreadDataUnavailable,
          );
          navigation.abort();
          const created = select.mock.calls[0]![0].operationId;
          expect(select).toHaveBeenCalledTimes(2);
          expect(select.mock.calls[1]?.[0]).toEqual(
            expect.objectContaining({
              selection: { workspaceId, employeeInstanceId, threadId: created },
            }),
          );
          expect(select.mock.calls[1]?.[0]).not.toHaveProperty('operationId');
          expect(readNativeDraftCatalog).not.toHaveBeenCalled();
          expect(
            f.workbench.isHostSelectionCurrent?.({
              ...f.next,
              threadId: created,
            }),
          ).toBe(false);
          const scope = JSON.stringify([
            f.workbench.loginSessionId,
            f.next.personId,
            f.next.organizationId,
            workspaceId,
            employeeInstanceId,
            'draft-first-prompt',
          ]);
          const storage = await openAccountIntentDatabase();
          const saved = storage
            .transaction(accountIntentStore)
            .objectStore(accountIntentStore)
            .get('allrice:account-new:' + scope);
          const intents = await new Promise<unknown>((resolve) => {
            saved.onsuccess = () => resolve(saved.result);
          });
          expect(intents).toEqual([
            expect.objectContaining({ id: created, unavailable: true }),
          ]);
          storage.close();
          return;
        }
        const threadId = await opening;
        expect(select).toHaveBeenCalledTimes(readback ? 2 : 1);
        expect(select.mock.calls[0]?.[0]).toMatchObject({
          operationId: threadId,
          draft: true,
        });
        if (readback) {
          expect(select.mock.calls[1]?.[0]).not.toHaveProperty('operationId');
          expect(select.mock.calls[1]?.[0]).toMatchObject({
            selection: { workspaceId, employeeInstanceId, threadId },
          });
        }
        expect(
          f.workbench
            .getDirectory()
            ?.workspace.sessions.find(({ id }) => id === threadId)
            ?.awaitingFirstPrompt === true,
        ).toBe(awaitingFirstPrompt);
        if (awaitingFirstPrompt)
          expect(readNativeDraftCatalog).toHaveBeenCalledExactlyOnceWith(
            nativeDraft,
          );
        else expect(readNativeDraftCatalog).not.toHaveBeenCalled();
        if (fresh) {
          await writing.promise;
          assert(confirmPublication);
          const target = { ...f.next, threadId };
          await f.workbench.onSelectionCommitted!(target, false);
          navigation.abort();
          const first = confirmPublication();
          const directPrompt = () =>
            f.transport.fetch('api/session/prompt', {
              method: 'POST',
              body: rpcEnvelope('session/prompt', crypto.randomUUID(), {
                request: {
                  sessionId: nativeSessionId,
                  requestId: crypto.randomUUID(),
                },
              }),
            });
          await expect(directPrompt()).resolves.toMatchObject({ status: 409 });
          if (fresh === 'released') ownView.abort();
          else if (fresh === 'withdrawn') {
            assert(confirmed);
            f.publishMux(socket, f.connectionId, {
              ...confirmed,
              revision: 3,
              roots: [f.first],
              workspace: {
                ...confirmed.workspace,
                sessions: [confirmed.workspace.sessions[0]!],
              },
            });
          }
          releaseWrite.resolve();
          if (fresh === 'return') {
            await expect(first).resolves.toBe(false);
            const departure = f.workbench.openThread(f.first, {
              create: false,
              signal: ownView.signal,
            });
            void departure.catch(() => {});
            await leaving.promise;
            const restoration = new AbortController();
            let acknowledge: (() => Promise<boolean>) | undefined;
            const reused = vi.fn<typeof onDraftViewLease>((root, adopt) => {
              const view = AbortSignal.any([returnedView.signal, root.signal]);
              acknowledge = adopt(view, () => !view.aborted);
            });
            await expect(
              f.workbench.openThread(target, {
                create: true,
                restoreOnly: true,
                draft: true,
                signal: restoration.signal,
                onDraftViewLease: reused,
              }),
            ).resolves.toBe(threadId);
            await expect(departure).rejects.toMatchObject({
              name: 'AbortError',
            });
            expect(reused).toHaveBeenCalledWith(
              expect.objectContaining({
                target: expect.objectContaining({ threadId }),
              }),
              expect.any(Function),
              'restored',
            );
            restoration.abort();
            ownView.abort();
            await expect(confirmPublication()).resolves.toBe(false);
            assert(acknowledge);
            await expect(acknowledge()).resolves.toBe(true);
          } else if (fresh === 'retry') {
            await expect(first).resolves.toBe(false);
            await expect(confirmPublication()).resolves.toBe(true);
            await expect(confirmPublication()).resolves.toBe(true);
          } else {
            await expect(first).resolves.toBe(false);
            await expect(confirmPublication()).resolves.toBe(false);
            await expect(directPrompt()).resolves.toMatchObject({
              status: 409,
            });
          }
          expect(select).toHaveBeenCalledTimes(fresh === 'return' ? 3 : 1);
          const scope = JSON.stringify([
            f.workbench.loginSessionId,
            f.next.personId,
            f.next.organizationId,
            workspaceId,
            employeeInstanceId,
            'draft-first-prompt',
          ]);
          const storage = await openAccountIntentDatabase();
          const saved = storage
            .transaction(accountIntentStore)
            .objectStore(accountIntentStore)
            .get('allrice:account-new:' + scope);
          const intents = await new Promise<unknown>((resolve) => {
            saved.onsuccess = () => resolve(saved.result);
          });
          storage.close();
          expect(intents).toEqual([
            expect.objectContaining({
              id: threadId,
              published: true,
              viewOwners:
                fresh === 'retry' || fresh === 'return'
                  ? [expect.any(Object)]
                  : [],
            }),
          ]);
        }
      } finally {
        releaseWrite.resolve();
        ownView.abort();
        returnedView.abort();
        navigation.abort();
        f.cancel();
      }
    },
  );

  it('never writes native identifiers or a withdrawn selection into browser history', async () => {
    const { first, next, pending, workbench, publishDirectory } = fixture();
    const focused = workbench.onSelectionCommitted!(next, false);
    pending[0]!.acknowledge();
    await focused;
    expect(history.pushState).toHaveBeenCalledWith(
      undefined,
      '',
      expect.objectContaining({
        search:
          '?' +
          new URLSearchParams({
            workspaceId: next.workspaceId,
            employeeInstanceId: next.employeeInstanceId,
            threadId: next.threadId,
          }),
      }),
    );
    await publishDirectory([first]);
    await expect(workbench.onSelectionCommitted!(next, false)).rejects.toThrow(
      'Session unavailable',
    );
    expect(history.pushState).toHaveBeenCalledOnce();
  });

  it('leaves history and the saved selection untouched until the Host confirms', async () => {
    const { first, next, pending, commit } = fixture();
    const cookie = document.cookie;
    const rejected = expect(commit(next)).rejects.toThrow(
      'Session unavailable',
    );
    expect(history.pushState).not.toHaveBeenCalled();
    expect(document.cookie).toBe(cookie);
    pending[0]!.acknowledge(first.threadId);
    await rejected;
    expect(history.pushState).not.toHaveBeenCalled();
    expect(document.cookie).toBe(cookie);
  });

  it('records a confirmed address after another caller focuses the same root', async () => {
    const { next, pending, commit, focus } = fixture();
    const committed = commit(next);
    const focused = focus(next);
    expect(pending).toHaveLength(1);
    expect(history.pushState).not.toHaveBeenCalled();
    pending[0]!.acknowledge();
    await Promise.all([committed, focused]);
    expect(history.pushState).toHaveBeenCalledOnce();
    expect(
      vi.mocked(history.pushState).mock.calls[0]?.[2]?.toString(),
    ).toContain('threadId=' + next.threadId);
    expect(document.cookie).toBe('');
  });

  it.each(['accepted', 'denied'] as const)(
    'rechecks focus after an account reconnect and handles a %s receipt',
    async (outcome) => {
      const {
        next,
        pending,
        commit,
        socket,
        mux,
        publishMux,
        modelCatalog,
        workbench,
      } = fixture();
      const connection = socket();
      const reads = workbench.queryReadAuthority!();
      const first = expect(commit(next)).rejects.toMatchObject({
        name: 'AbortError',
      });
      connection.close(1006);
      pending[0]!.acknowledge();
      await first;
      expect(history.pushState).not.toHaveBeenCalled();
      expect(workbench.queryReadAuthority?.()).toBe(reads);
      expect(reads.aborted).toBe(false);
      const replacement = mux();
      publishMux(replacement, crypto.randomUUID());
      expect(reads.aborted).toBe(false);
      expect(workbench.queryReadAuthority?.()).toBe(reads);
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      const models = modelCatalog();
      const denied = vi.fn();
      const off = workbench.subscribeFocusFailure?.(denied);
      if (outcome === 'denied') {
        pending[1]!.deny();
        await expect(models).resolves.toMatchObject({ status: 503 });
        expect(denied).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ target: next }),
        );
        expect(history.pushState).not.toHaveBeenCalled();
        off?.();
        return;
      }
      pending[1]!.acknowledge();
      await expect(models).resolves.toMatchObject({ status: 200 });
      expect(history.pushState).toHaveBeenCalledOnce();
      expect(
        vi.mocked(history.pushState).mock.calls[0]?.[2]?.toString(),
      ).toContain('threadId=' + next.threadId);
      expect(document.cookie).toBe('');
      expect(denied).not.toHaveBeenCalled();
      off?.();
    },
  );

  it('does not retry an interrupted selection after the address moves', async () => {
    const f = fixture();
    const interrupted = expect(f.commit(f.next)).rejects.toMatchObject({
      name: 'AbortError',
    });
    f.socket().close(1006);
    f.pending[0]!.acknowledge();
    await interrupted;
    location.hash = 'newer-address';
    f.publishMux(f.mux(), crypto.randomUUID());
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.pending).toHaveLength(1);
    expect(f.workbench.isHostSelectionCurrent?.(f.next)).toBe(false);
    expect(history.pushState).not.toHaveBeenCalled();
    expect(history.replaceState).not.toHaveBeenCalled();
  });

  it('rejects a previous selection after archive and restore before its first native projection', async () => {
    const { first, next, pending, workbench, open, publishDirectory } = fixture(
      true,
      false,
    );
    const navigation = new AbortController();
    const denied = expect(open(next, navigation.signal, false)).rejects.toThrow(
      'Session unavailable',
    );
    await publishDirectory([first], next.threadId);
    await publishDirectory([first, next]);
    pending[0]!.acknowledge(next.threadId, 2, [first, next]);
    await denied;
    expect(workbench.isHostSelectionCurrent!(next)).toBe(false);
    navigation.abort();
  });

  it('does not credit an unseen root with an acknowledgement from before withdrawal', async () => {
    const { first, next, pending, workbench, open, publishDirectory } = fixture(
      true,
      false,
    );
    const navigation = new AbortController();
    const opened = open(next, navigation.signal, false);
    const denied = expect(opened).rejects.toThrow('Session unavailable');
    await publishDirectory([first, next]);
    const granted = workbench
      .getDirectory()
      ?.roots.find(({ target }) => target.threadId === next.threadId);
    await publishDirectory([first]);
    expect(granted?.signal.aborted).toBe(true);
    await publishDirectory([first, next]);
    pending[0]!.acknowledge(next.threadId, 2, [first, next]);
    await denied;
    expect(workbench.isHostSelectionCurrent!(next)).toBe(false);
    navigation.abort();
  });

  it('requires a new Host confirmation if a newer projection first reveals the selected root', async () => {
    const { first, next, pending, workbench, open, publishDirectory } = fixture(
      true,
      false,
    );
    const navigation = new AbortController();
    const selected = open(next, navigation.signal, false);
    await publishDirectory([first, next]);
    pending[0]!.acknowledge(next.threadId, 1, [first, next]);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(workbench.isHostSelectionCurrent!(next)).toBe(false);
    pending[1]!.acknowledge(next.threadId, 3, [first, next]);
    await expect(selected).resolves.toBe(next.threadId);
    expect(workbench.isHostSelectionCurrent!(next)).toBe(true);
    navigation.abort();
  });

  it('retires the document read lifetime with the account transport', () => {
    const { workbench, cancel } = fixture();
    const authorization = workbench.queryReadAuthority!();
    expect(authorization.aborted).toBe(false);
    cancel();
    expect(authorization.aborted).toBe(true);
    expect(workbench.signal.aborted).toBe(true);
    expect(workbench.getDirectory()).toBeNull();
  });

  it.each(['preserved', 'withdrawn', 'replaced'] as const)(
    'checks the latest directory when a new session receipt was delayed: %s',
    async (authority) => {
      const { first, next, pending, create, publishDirectory, directoryRoots } =
        fixture();
      const navigation = new AbortController();
      const opened = create(navigation.signal);
      await vi.waitFor(() => expect(pending).toHaveLength(1));
      const created = { ...next, threadId: pending[0]!.threadId };
      const result =
        authority === 'preserved'
          ? expect(opened).resolves.toBe(created.threadId)
          : expect(opened).rejects.toThrow('Session unavailable');
      const roots =
        authority === 'preserved'
          ? [created]
          : authority === 'withdrawn'
            ? [first]
            : [{ ...created, nativeSessionId: 'replacement-native-session' }];
      await publishDirectory(roots);
      pending[0]!.acknowledge(created.threadId, 1, [first, created]);
      if (authority === 'preserved') {
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        expect(pending[0]!.operationId).toBe(created.threadId);
        expect(pending[1]!.operationId).toBeUndefined();
        expect(pending[1]!.threadId).toBe(created.threadId);
        pending[1]!.acknowledge(created.threadId, 3, roots);
      }
      await result;
      expect(directoryRoots()).toEqual(roots);
      navigation.abort();
    },
  );

  it('restarts the request after the last navigation waiter cancels', async () => {
    const { next, pending, open } = fixture();
    const cancelled = new AbortController();
    const first = open(next, cancelled.signal, false);
    cancelled.abort();
    expect(pending[0]!.signal.aborted).toBe(true);
    const navigation = new AbortController();
    const second = open(next, navigation.signal, false);
    expect(pending).toHaveLength(2);
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    pending[0]!.acknowledge();
    pending[1]!.acknowledge();
    await expect(second).resolves.toBe(next.threadId);
    navigation.abort();
  });

  it('reuses an unknown creation until its exact archive receipt retires the ID', async () => {
    const {
      first,
      next,
      pending,
      create,
      publishDirectory,
      workbench,
      bootstrap,
    } = fixture();
    const attempt = () => create(new AbortController().signal);
    const firstTry = expect(attempt()).rejects.toThrow('Session unavailable');
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    const created = { ...next, threadId: pending[0]!.operationId! };
    await publishDirectory([first, created]);
    pending[0]!.loseReceipt();
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[1]!.operationId).toBe(created.threadId);
    pending[1]!.loseReceipt();
    await firstTry;

    const secondTry = expect(attempt()).rejects.toThrow('Session unavailable');
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    expect(pending[2]!.operationId).toBe(created.threadId);
    pending[2]!.loseReceipt();
    await vi.waitFor(() => expect(pending).toHaveLength(4));
    expect(pending[3]!.operationId).toBe(created.threadId);
    pending[3]!.loseReceipt();
    await secondTry;
    const confirmArchive = workbench.sidebar.management!.captureSessionChange!(
      created.threadId,
    );
    expect(
      confirmArchive({
        ...bootstrap.directory.workspace.sessions[0]!,
        id: created.threadId,
        archivedAt: '2026-12-04T01:00:00Z',
      }),
    ).toBe(true);
    await publishDirectory([first]);

    const thirdTry = attempt();
    await vi.waitFor(() => expect(pending).toHaveLength(5));
    const replacement = pending[4]!.operationId!;
    expect(replacement).not.toBe(created.threadId);
    pending[4]!.acknowledge(replacement, 100, [
      first,
      { ...next, threadId: replacement },
    ]);
    await expect(thirdTry).resolves.toBe(replacement);
  });

  it('does not retire a restored root on a delayed archive receipt', async () => {
    const { first, next, bootstrap, workbench, publishDirectory } = fixture();
    const capture = workbench.sidebar.management!.captureSessionChange!;
    const confirm = capture(first.threadId);
    await publishDirectory([next], first.threadId);
    await publishDirectory([first, next]);
    const restored = workbench
      .getDirectory()!
      .roots.find(({ target }) => target.threadId === first.threadId);
    expect(restored).toBeDefined();
    expect(
      confirm({
        ...bootstrap.directory.workspace.sessions[0]!,
        archivedAt: new Date().toISOString(),
      }),
    ).toBe(false);
    expect(restored!.signal.aborted).toBe(false);
    expect(workbench.getDirectory()!.roots).toContain(restored);
  });

  it('retires the exact archived root even if a directory page no longer covers it', async () => {
    const { first, next, bootstrap, workbench, publishDirectory, cancel } =
      fixture();
    try {
      const member = workbench
        .getDirectory()!
        .roots.find(({ target }) => target.threadId === next.threadId)!;
      workbench.holdDirectoryRoot!(member, workbench.signal);
      const confirmArchive = workbench.sidebar.management!
        .captureSessionChange!(next.threadId);
      await publishDirectory([first], next.threadId, 'next-page');
      expect(workbench.isDirectoryRootUncovered!(member)).toBe(true);
      expect(member.signal.aborted).toBe(false);
      expect(
        confirmArchive({
          ...bootstrap.directory.workspace.sessions[1]!,
          archivedAt: '2026-12-04T01:00:00Z',
        }),
      ).toBe(true);
      expect(member.signal.aborted).toBe(true);
      expect(workbench.isDirectoryRootUncovered!(member)).toBe(false);
    } finally {
      cancel();
    }
  });

  it('lets a second caller finish when a sibling waiting for the same focus times out', async () => {
    const { next, pending, reads, state, commit, read } = fixture();
    commit(next);
    const impatient = new AbortController();
    const early = expect(read(next, impatient.signal)).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    const remaining = read(next);
    impatient.abort(new DOMException('Caller deadline', 'TimeoutError'));
    await early;
    expect(pending).toHaveLength(1);
    expect(pending[0]!.signal.aborted).toBe(false);
    expect(reads).toEqual([]);
    pending[0]!.acknowledge();
    await expect(remaining).resolves.toEqual(state);
    expect(reads).toEqual([next.nativeSessionId]);
  });

  it('keeps the committed selection confirmation after the team reader times out', async () => {
    const { next, pending, reads, state, commit, read } = fixture();
    const selection = commit(next);
    const caller = new AbortController();
    const stalled = expect(read(next, caller.signal)).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    caller.abort(new DOMException('Caller deadline', 'TimeoutError'));
    await stalled;
    expect(pending[0]!.signal.aborted).toBe(false);
    const later = read(next);
    expect(pending).toHaveLength(1);
    pending[0]!.acknowledge();
    await expect(selection).resolves.toBeUndefined();
    await expect(later).resolves.toEqual(state);
    expect(reads).toEqual([next.nativeSessionId]);
  });

  it('allows the model catalog to wait past a team deadline on the same focus', async () => {
    vi.useFakeTimers();
    const { next, pending, reads, commit, read, modelCatalog } = fixture();
    commit(next);
    const catalog = modelCatalog();
    await vi.advanceTimersByTimeAsync(9_000);
    const caller = new AbortController();
    const team = expect(read(next, caller.signal)).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    caller.abort(new DOMException('Caller deadline', 'TimeoutError'));
    await team;
    expect(pending).toHaveLength(1);
    expect(pending[0]!.signal.aborted).toBe(false);
    pending[0]!.acknowledge();
    await expect(catalog).resolves.toMatchObject({ status: 200 });
    expect(reads).toEqual([]);
  });

  it('does not dispatch a request after its focus is superseded', async () => {
    const { first, next, pending, reads, commit, read } = fixture();
    commit(next);
    const result = expect(read(next)).rejects.toMatchObject({
      name: 'AbortError',
    });
    commit(first);
    expect(pending[0]!.signal.aborted).toBe(true);
    pending[0]!.acknowledge();
    pending[1]!.acknowledge();
    await result;
    expect(reads).toEqual([]);
  });
});

it.each([
  [503, undefined],
  [401, 'sign-in'],
  [403, 'denied'],
] as const)(
  'preserves the HTTP status classification after a 1011 close (%s)',
  async (code, reason) => {
    const f = fixture();
    const original = globalThis.fetch;
    const status = vi.fn(async () => new Response(null, { status: code }));
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith('/status') ? status() : original(input, init),
    );
    f.socket().close(1011);
    await vi.waitFor(() => expect(status).toHaveBeenCalledOnce());
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.workbench.signal.aborted).toBe(reason !== undefined);
    expect(f.workbench.signal.reason).toBe(reason);
    expect(f.workbench.queryReadAuthority?.().aborted).toBe(
      reason !== undefined,
    );
    if (reason === undefined) {
      f.publishMux(f.mux(), crypto.randomUUID());
      expect(f.workbench.queryReadAuthority?.().aborted).toBe(false);
    }
  },
);

it('keeps the existing business read generation and pending HTTP reads on an admitted replacement mux', async () => {
  const f = fixture();
  const original = fetch;
  let reply!: (response: Response) => void;
  const oldRead = new Promise<Response>((resolve) => {
    reply = resolve;
  });
  let active: AbortSignal | null | undefined;
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
    if (!path.endsWith('/rpc')) return original(path, init);
    active = init.signal;
    return oldRead;
  });
  const before = f.workbench.queryReadAuthority!();
  const read = f.transport.fetch('api/session/events', {
    method: 'POST',
    body: JSON.stringify({
      type: 'client-request',
      method: 'session/events',
      rpcId: 'independent-read',
      payload: { args: {} },
    }),
  });
  const retired = f.socket();
  retired.close(1006);
  await vi.waitFor(() =>
    expect(f.requests.some(({ path }) => path.endsWith('/status'))).toBe(true),
  );
  const mux = f.mux();
  f.publishMux(retired);
  expect(f.workbench.queryReadAuthority!()).toBe(before);
  expect(active?.aborted).toBe(false);
  const ticket = crypto.randomUUID();
  f.publishMux(mux, ticket);
  f.publishMux(mux, ticket);
  expect(before.aborted).toBe(false);
  expect(f.workbench.queryReadAuthority!()).toBe(before);
  expect(active?.aborted).toBe(false);
  reply(
    Response.json({
      type: 'server-response',
      rpcId: 'independent-read',
      result: { ok: true, value: { current: true } },
    }),
  );
  await expect((await read).json()).resolves.toMatchObject({
    result: { value: { current: true } },
  });
});

it.each([
  [4401, 'sign-in'],
  [4403, 'denied'],
] as const)(
  'permanently fences the old document on close %s',
  (code, reason) => {
    const f = fixture();
    const reads = f.workbench.queryReadAuthority!();
    f.socket().close(code);
    expect(f.workbench.signal.reason).toBe(reason);
    expect(reads.aborted).toBe(true);
    expect(f.workbench.getDirectory()).toBeNull();
    expect(f.mux).toThrow();
  },
);

it.each([
  'status-401',
  'status-403',
  'status-organization-mismatch',
  'status-viewer-mismatch',
  'renew-410',
  'rpc-410',
  'ws-4403',
  'ws-4403-then-logout',
  'ws-terminal',
] as const)(
  'fences the document on %s and clears drafts only for the expired login',
  async (mode) => {
    const events = new EventTarget();
    vi.stubGlobal('window', events);
    const tab = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      get length() {
        return tab.size;
      },
      key: (index: number) => [...tab.keys()][index] ?? null,
      getItem: (key: string) => tab.get(key) ?? null,
      setItem: (key: string, value: string) => tab.set(key, value),
      removeItem: (key: string) => tab.delete(key),
    });
    const f = fixture();
    Object.defineProperty(document, 'visibilityState', { value: 'visible' });
    const loginSessionId = f.workbench.loginSessionId!;
    const pointers = [
      { ...f.first, loginSessionId },
      { ...f.first, loginSessionId, workspaceId: crypto.randomUUID() },
      { ...f.first, loginSessionId: crypto.randomUUID() },
    ].map((scope) => ({
      ...scope,
      id: crypto.randomUUID(),
      unpublished: true,
    }));
    await saveAccountDraftHandoffs(
      pointers.map((pointer) => ({
        pointer,
        payload: { files: [new File(['draft attachment'], 'draft.txt')] },
      })),
      () => true,
    );
    const nativeKeys = pointers.map(
      (pointer) =>
        accountNativeDraftPrefix +
        pointer.loginSessionId +
        '/' +
        pointer.workspaceId +
        '/dsh.sidebar',
    );
    for (const key of nativeKeys) tab.set(key, 'native draft');
    const db = await openAccountIntentDatabase();
    const orphan =
      'allrice:account-draft-handoff:v2:' + loginSessionId + ':orphan';
    await new Promise<void>((resolve) => {
      const tx = db.transaction(accountIntentStore, 'readwrite');
      tx.objectStore(accountIntentStore).put(
        { files: [], storedAt: Date.now() },
        orphan,
      );
      tx.oncomplete = () => resolve();
    });
    const original = fetch;
    const admitted = deferred<void>();
    const workerReply = deferred<Response>();
    const identity =
      mode === 'rpc-410'
        ? vi.spyOn(sessionIdentity, 'requireRequestContext').mockResolvedValue({
            sessionId: loginSessionId,
            actor: { type: 'user', id: f.first.personId },
            organizationId: f.first.organizationId,
            workspaceId: f.first.workspaceId,
          } as RequestContext)
        : undefined;
    vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit) => {
      const path = String(input);
      if (
        path.endsWith('/status') &&
        (mode === 'status-organization-mismatch' ||
          mode === 'status-viewer-mismatch')
      )
        return Response.json({
          ...f.bootstrap.directory,
          workspace: {
            ...f.bootstrap.directory.workspace,
            [mode === 'status-organization-mismatch'
              ? 'organizationId'
              : 'viewerId']: crypto.randomUUID(),
          },
        });
      if (path.endsWith('/status') && mode.startsWith('status-'))
        return new Response(null, {
          status: mode === 'status-401' ? 401 : 403,
        });
      if (path.endsWith('/renew') && mode === 'renew-410')
        return new Response(null, { status: 410 });
      if (path.endsWith('/rpc') && mode === 'rpc-410') {
        if (path.includes('/internal/d-entry/account/')) {
          admitted.resolve();
          return workerReply.promise;
        }
        const headers = new Headers(init.headers);
        headers.set('origin', location.origin);
        const response = await controlAccountWorkbench(
          new Request(new URL(path, location.origin), { ...init, headers }),
          'rpc',
        );
        expect(response.status).toBe(410);
        expect(response.headers.has('x-allrice-entry-draft-scope')).toBe(false);
        return response;
      }
      return original(path, init);
    });
    const writing = deferred<void>();
    const resolveWrite = deferred<void>();
    if (mode === 'ws-4403-then-logout') {
      f.workbench.bindDraftHandoff!(() => [
        {
          scope: { ...f.first, unpublished: true },
          files: [new File(['a late local change'], 'late.txt')],
        },
      ]);
      heldDraftCommit = () => {
        writing.resolve();
        return resolveWrite.promise;
      };
    }
    try {
      const socket = f.socket();
      if (mode === 'rpc-410') {
        const request = f.transport.fetch('api/session/events', {
          method: 'POST',
          body: rpcEnvelope('session/events', 'rpc-first', {}),
        });
        const rejected = expect(request).rejects.toBeDefined();
        await admitted.promise;
        expect(socket.readyState).toBe(WebSocket.OPEN);
        workerReply.resolve(new Response(null, { status: 410 }));
        await rejected;
        expect(socket.readyState).toBe(WebSocket.CLOSED);
      } else if (mode === 'ws-terminal')
        socket.dispatchEvent(
          new MessageEvent('message', {
            data: accountFramePrefix + JSON.stringify({ type: 'revoked' }),
          }),
        );
      else if (mode === 'ws-4403' || mode === 'ws-4403-then-logout')
        socket.close(4403);
      else if (mode === 'renew-410') socket.close(1012);
      else events.dispatchEvent(new Event('focus'));
      const expired = mode === 'status-401' || mode === 'ws-4403-then-logout';
      const needsSignIn =
        mode === 'status-401' || mode === 'status-viewer-mismatch';
      await vi.waitFor(() =>
        expect(f.workbench.signal.reason).toBe(
          needsSignIn ? 'sign-in' : 'denied',
        ),
      );
      expect(f.workbench.getDirectory()).toBeNull();
      const cleanup = f.draftCleanup();
      if (mode === 'ws-4403-then-logout') {
        await writing.promise;
        events.dispatchEvent(
          Object.assign(new Event('storage'), {
            key: AUTH_AUTHORITY_STORAGE_KEY,
            newValue: JSON.stringify({
              epoch: 'logout-during-save',
              kind: 'logout',
              sourceId: 'different-tab',
              revoked: loginSessionId,
            }),
          }),
        );
        heldDraftCommit = undefined;
        resolveWrite.resolve();
      }
      await expect(cleanup).resolves.toBe(true);
      const payload = await new Promise<unknown>((resolve) => {
        const read = db
          .transaction(accountIntentStore)
          .objectStore(accountIntentStore)
          .get(orphan);
        read.onsuccess = () => resolve(read.result);
      });
      expect(payload !== undefined).toBe(!expired);
      for (const [index, pointer] of pointers.entries()) {
        const present = !expired || index === 2;
        expect(tab.has(nativeKeys[index]!)).toBe(present);
        const handoff = await consumeAccountDraftHandoff(
          pointer,
          new AbortController().signal,
          false,
        );
        expect(await handoff?.files[0]?.text()).toBe(
          present ? 'draft attachment' : undefined,
        );
      }
      expect(readAccountDraftHandoffs().map(({ id }) => id)).toEqual(
        (expired ? pointers.slice(2) : pointers).map(({ id }) => id),
      );
    } finally {
      heldDraftCommit = undefined;
      resolveWrite.resolve();
      identity?.mockRestore();
      f.cancel();
      db.close();
    }
  },
);

it('clears fallback login attachments and each tab’s old drafts when tabs reopen in reverse order', async () => {
  const f = fixture();
  const oldLogin = crypto.randomUUID();
  const prefix = 'allrice:account-draft-handoff:v2:';
  const oldKey = prefix + oldLogin + ':orphan';
  const currentKey = prefix + f.workbench.loginSessionId + ':orphan';
  const pendingKey = AUTH_AUTHORITY_CHANNEL + ':' + oldLogin;
  const storage = new Map([
    [
      pendingKey,
      JSON.stringify({
        epoch: 'fallback-login',
        kind: 'login',
        sourceId: 'fb',
        revoked: oldLogin,
      }),
    ],
  ]);
  vi.stubGlobal('localStorage', {
    get length() {
      return storage.size;
    },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    removeItem: (key: string) => storage.delete(key),
  });
  const {
    organizationId,
    personId,
    workspaceId,
    employeeInstanceId,
    threadId,
  } = f.first;
  const suffix = [
    organizationId,
    personId,
    workspaceId,
    employeeInstanceId,
    threadId,
    f.bootstrap.directory.workspace.employees[0]!.currentVersion.id,
    'editor-checkpoint',
  ].join('/');
  const oldCheckpoint = accountNativeDraftPrefix + oldLogin + '/' + suffix;
  const currentCheckpoint =
    accountNativeDraftPrefix + f.workbench.loginSessionId + '/' + suffix;
  const oldTab = new Map([
    [oldCheckpoint, '旧草稿'],
    [currentCheckpoint, '新草稿'],
  ]);
  const newTab = new Map([[currentCheckpoint, '另一标签页草稿']]);
  const openTab = (drafts: Map<string, string>) =>
    vi.stubGlobal('sessionStorage', {
      get length() {
        return drafts.size;
      },
      key: (index: number) => [...drafts.keys()][index] ?? null,
      getItem: (key: string) => drafts.get(key) ?? null,
      removeItem: (key: string) => drafts.delete(key),
    });
  openTab(newTab);
  const db = await openAccountIntentDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(accountIntentStore, 'readwrite');
      const store = tx.objectStore(accountIntentStore);
      for (const key of [oldKey, currentKey]) store.put({ files: [] }, key);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    await finishFallbackLoginDraftCleanup(async () => false);
    expect(storage.has(pendingKey)).toBe(true);
    const next = createAccountWorkbenchBrowser(
      f.bootstrap,
      f.workbench.loginSessionId!,
      { root: '', bundles: [] },
    );
    try {
      await vi.waitFor(async () => {
        const read = db
          .transaction(accountIntentStore)
          .objectStore(accountIntentStore)
          .get(oldKey);
        await new Promise<void>((resolve) => {
          read.onsuccess = () => resolve();
        });
        expect(read.result).toBeUndefined();
      });
      expect(storage.has(pendingKey)).toBe(true);
      const read = (key: string) =>
        new Promise<unknown>((resolve, reject) => {
          const request = db
            .transaction(accountIntentStore)
            .objectStore(accountIntentStore)
            .get(key);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      await expect(read(oldKey)).resolves.toBeUndefined();
      await expect(read(currentKey)).resolves.toMatchObject({ files: [] });
      expect(newTab.get(currentCheckpoint)).toBe('另一标签页草稿');
      expect(oldTab.get(oldCheckpoint)).toBe('旧草稿');
    } finally {
      next.retire();
    }
    openTab(oldTab);
    const reopened = createAccountWorkbenchBrowser(
      f.bootstrap,
      f.workbench.loginSessionId!,
      { root: '', bundles: [] },
    );
    try {
      await vi.waitFor(() =>
        expect([...oldTab]).toEqual([[currentCheckpoint, '新草稿']]),
      );
    } finally {
      reopened.retire();
    }
  } finally {
    db.close();
    f.cancel();
  }
});

it('requires successful backing-store deletion before acknowledging login cleanup', async () => {
  const login = crypto.randomUUID();
  const native = accountNativeDraftPrefix + login + '/editor-checkpoint';
  const contents = new Map([[native, '待清理']]);
  let protectedStorage = true;
  class TabStorage {
    get length() {
      return contents.size;
    }
    key(index: number) {
      return [...contents.keys()][index] ?? null;
    }
    getItem(key: string) {
      return contents.get(key) ?? null;
    }
    removeItem(key: string) {
      if (protectedStorage)
        throw new DOMException('Storage cannot be written', 'SecurityError');
      contents.delete(key);
    }
  }
  vi.stubGlobal('Storage', TabStorage);
  vi.stubGlobal('sessionStorage', new TabStorage());
  const backing = captureAccountDraftStorage();
  const overlay = new Map([[native, '内存覆盖']]);
  vi.stubGlobal('sessionStorage', {
    get length() {
      return overlay.size;
    },
    key: (index: number) => [...overlay.keys()][index] ?? null,
    getItem: (key: string) => overlay.get(key) ?? null,
    removeItem: (key: string) => overlay.delete(key),
  });
  await expect(clearLoginDraftHandoffs(login, backing)).resolves.toBe(false);
  expect(contents.get(native)).toBe('待清理');
  expect(overlay.has(native)).toBe(false);
  protectedStorage = false;
  await expect(clearLoginDraftHandoffs(login, backing)).resolves.toBe(true);
  expect(contents.has(native)).toBe(false);
});

it('expires only the old IndexedDB handoff records during a draft read', async () => {
  const f = fixture();
  const db = await openAccountIntentDatabase();
  const now = Date.now() + 60_001;
  const time = vi.spyOn(Date, 'now').mockReturnValue(now);
  const pointer = {
    ...f.first,
    id: crypto.randomUUID(),
    loginSessionId: f.workbench.loginSessionId!,
    unpublished: true,
  };
  const prefix =
    'allrice:account-draft-handoff:v2:' + pointer.loginSessionId + ':';
  const key = (id: string) =>
    prefix +
    [
      pointer.workspaceId,
      pointer.employeeInstanceId,
      pointer.threadId,
      id,
    ].join(':');
  const fresh = { ...pointer, id: crypto.randomUUID() };
  const orphan = prefix + 'closed-tab';
  const intent = 'allrice:account-new:unrelated';
  const expired = { files: [], storedAt: now - 24 * 60 * 60 * 1000 };
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(accountIntentStore, 'readwrite');
      const store = tx.objectStore(accountIntentStore);
      for (const id of [key(pointer.id), orphan, intent])
        store.put(expired, id);
      store.put(
        { files: [new File(['keep'], 'draft.txt')], storedAt: now },
        key(fresh.id),
      );
      tx.oncomplete = () => resolve();
    });
    const active = new AbortController().signal;
    await expect(
      consumeAccountDraftHandoff(pointer, active, false),
    ).resolves.toBeUndefined();
    const retained = await consumeAccountDraftHandoff(fresh, active, false);
    expect(await retained?.files[0]?.text()).toBe('keep');
    const readKey = (key: string) =>
      new Promise<unknown>((resolve) => {
        const read = db
          .transaction(accountIntentStore)
          .objectStore(accountIntentStore)
          .get(key);
        read.onsuccess = () => resolve(read.result);
      });
    await expect(readKey(orphan)).resolves.toBeUndefined();
    await expect(readKey(intent)).resolves.toEqual(expired);
  } finally {
    time.mockRestore();
    f.cancel();
    db.close();
  }
});

it('preserves and restores the same login’s other organization draft across directory publications', async () => {
  const tab = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => tab.get(key) ?? null,
    setItem: (key: string, value: string) => tab.set(key, value),
    removeItem: (key: string) => tab.delete(key),
  });
  const source = fixture();
  const f = fixture();
  const loginSessionId = source.workbench.loginSessionId!;
  const pointer = {
    ...source.first,
    id: crypto.randomUUID(),
    employeeVersionId:
      source.bootstrap.directory.workspace.employees[0]!.currentVersion.id,
    loginSessionId,
    unpublished: true,
  };
  await saveAccountDraftHandoffs(
    [
      {
        pointer,
        payload: { files: [new File(['other organization'], 'scope.txt')] },
      },
    ],
    () => true,
  );
  const legacy = { ...pointer, id: crypto.randomUUID() };
  const legacyKey = 'allrice:account-draft-handoff:v1';
  tab.set(legacyKey, JSON.stringify(legacy));
  const db = await openAccountIntentDatabase();
  const writing = db.transaction(accountIntentStore, 'readwrite');
  writing
    .objectStore(accountIntentStore)
    .put(
      { files: [new File(['legacy attachment'], 'legacy.txt')], text: '' },
      legacyKey + ':' + legacy.id,
    );
  await new Promise<void>((resolve) => {
    writing.oncomplete = () => resolve();
  });
  const reopened = createAccountWorkbenchBrowser(f.bootstrap, loginSessionId, {
    root: '',
    bundles: [],
  });
  try {
    const mux = reopened.profileTransport.transport.createWebSocket(
      'wss://example.test/api/remote.mux',
    );
    if (!(mux instanceof WebSocket)) throw Error('Missing browser socket');
    f.publishMux(mux);
    f.publishMux(mux, f.connectionId, {
      ...f.initialProjection,
      revision: f.initialProjection.revision + 1,
    });
    const signal = new AbortController().signal;
    expect(
      reopened.workbench.consumeDraftHandoff?.(pointer, signal),
    ).toBeUndefined();
    expect(readAccountDraftHandoffs().map(({ id }) => id)).toEqual([
      pointer.id,
    ]);
    expect(readLegacyAccountDraftHandoff()).toMatchObject({ id: legacy.id });
    const legacyRead = db
      .transaction(accountIntentStore)
      .objectStore(accountIntentStore)
      .get(legacyKey + ':' + legacy.id);
    await expect(
      new Promise<{ files: File[] }>((resolve) => {
        legacyRead.onsuccess = () => resolve(legacyRead.result);
      }),
    ).resolves.toMatchObject({
      files: [expect.objectContaining({ name: 'legacy.txt' })],
    });
    const returned = createAccountWorkbenchBrowser(
      source.bootstrap,
      loginSessionId,
      { root: '', bundles: [] },
    );
    try {
      const handoff = await returned.workbench.consumeDraftHandoff?.(
        pointer,
        signal,
      );
      expect(
        handoff && 'files' in handoff && (await handoff.files[0]?.text()),
      ).toBe('other organization');
    } finally {
      returned.profileTransport.cancel();
    }
  } finally {
    db.close();
    reopened.profileTransport.cancel();
    f.cancel();
    source.cancel();
  }
});

it.each([false, true])(
  'keeps a withdrawn employee’s orphan attachments after a directory refresh (task delta first: %s)',
  async (earlyDelta) => {
    vi.stubGlobal('window', new EventTarget());
    const f = fixture();
    const login = f.workbench.loginSessionId!;
    const before = f.initialProjection;
    const worker = before.workspace.employees[0]!;
    const withdrawn = {
      ...worker,
      instanceId: crypto.randomUUID(),
      isDefault: false,
    };
    const versionChanged = {
      ...worker,
      instanceId: crypto.randomUUID(),
      isDefault: false,
    };
    const withdrawnRoot = {
      ...f.next,
      employeeInstanceId: withdrawn.instanceId,
    };
    f.publishMux(f.socket(), f.connectionId, {
      ...before,
      revision: before.revision + 1,
      roots: [f.first, withdrawnRoot],
      workspace: {
        ...before.workspace,
        employees: [worker, withdrawn, versionChanged],
        sessions: before.workspace.sessions.map((row) =>
          row.id === withdrawnRoot.threadId
            ? {
                ...row,
                employeeInstanceId: withdrawn.instanceId,
                employeeAssignmentId: withdrawn.instanceId,
              }
            : row,
        ),
      },
    });
    const prefix = `allrice:account-draft-handoff:v2:${login}:${f.first.workspaceId}:`;
    const keys = [worker, withdrawn, versionChanged].map(
      ({ instanceId }) => prefix + instanceId + ':orphan',
    );
    const db = await openAccountIntentDatabase();
    try {
      const seed = db.transaction(accountIntentStore, 'readwrite');
      for (const key of keys)
        seed.objectStore(accountIntentStore).put('closed tab attachment', key);
      await new Promise<void>((resolve) => {
        seed.oncomplete = () => resolve();
      });
      const after = {
        ...before,
        revision: before.revision + 2,
        workspace: {
          ...before.workspace,
          employees: [
            worker,
            {
              ...versionChanged,
              currentVersion: {
                ...versionChanged.currentVersion,
                id: crypto.randomUUID(),
              },
            },
          ],
        },
      };
      const original = fetch;
      vi.stubGlobal('fetch', (path: string, init: RequestInit) =>
        path.endsWith('/status')
          ? Promise.resolve(Response.json(after))
          : original(path, init),
      );
      if (earlyDelta) {
        f.publishMux(f.socket(), f.connectionId, {
          ...after,
          roots: [f.first],
          workspace: {
            ...after.workspace,
            sessions: [before.workspace.sessions[0]!],
          },
          taskStatusFor: [withdrawnRoot.nativeSessionId],
        });
        expect(
          f.workbench
            .getDirectory()
            ?.workspace.employees.some(
              ({ instanceId }) => instanceId === withdrawn.instanceId,
            ),
        ).toBe(false);
      }
      Object.defineProperty(document, 'visibilityState', { value: 'visible' });
      window.dispatchEvent(new Event('focus'));
      const read = (key: string) =>
        new Promise<unknown>((resolve) => {
          const lookup = db
            .transaction(accountIntentStore)
            .objectStore(accountIntentStore)
            .get(key);
          lookup.onsuccess = () => resolve(lookup.result);
        });
      await vi.waitFor(() =>
        expect(f.workbench.getDirectory()?.workspace.employees).toHaveLength(2),
      );
      expect(await Promise.all(keys.map(read))).toEqual([
        'closed tab attachment',
        'closed tab attachment',
        'closed tab attachment',
      ]);
      expect(f.workbench.signal.aborted).toBe(false);
    } finally {
      f.cancel();
      db.close();
    }
  },
);

it('leaves no new attachment bytes if reading their backing pointer fails', async () => {
  const f = fixture();
  const pointer = {
    ...f.first,
    id: crypto.randomUUID(),
    loginSessionId: f.workbench.loginSessionId!,
    unpublished: true,
  };
  try {
    await expect(
      saveAccountDraftHandoffs(
        [{ pointer, payload: { files: [new File(['draft'], 'draft.txt')] } }],
        () => true,
        {
          ...captureAccountDraftStorage(),
          getItem() {
            throw new Error('Backing pointer unavailable');
          },
        },
      ),
    ).rejects.toThrow('Backing pointer unavailable');
    await expect(
      consumeAccountDraftHandoff(pointer, new AbortController().signal),
    ).resolves.toBeUndefined();
  } finally {
    f.cancel();
  }
});

it('renews an authenticated carrier with its own directory revision and preserves the exact root', async () => {
  const f = fixture();
  const original = fetch;
  const next = {
    ...f.bootstrap,
    accountId: crypto.randomUUID(),
    directory: { ...f.bootstrap.directory, revision: 0 },
  };
  const before = f.workbench.queryReadAuthority!();
  const originalRoot = f.workbench.getDirectory()!.roots[0];
  const renew = vi.fn<(path: string, init: RequestInit) => Promise<Response>>(
    async () => Response.json(next),
  );
  vi.stubGlobal('fetch', (path: string, init: RequestInit) =>
    path.endsWith('/renew') ? renew(path, init) : original(path, init),
  );

  await f.workbench.onSelectionRestored!(f.first, location.href);
  const oldSocket = f.socket();
  oldSocket.close(1012);
  expect(f.mux).toThrow('Account carrier is renewing');
  await vi.waitFor(() => expect(f.workbench.accountId).toBe(next.accountId));
  expect(renew).toHaveBeenCalledOnce();
  const [, init] = renew.mock.calls[0]!;
  expect(new Headers(init.headers).get('x-allrice-expected-session-id')).toBe(
    f.workbench.loginSessionId,
  );
  expect(JSON.parse(String(init.body)).selection).toEqual(f.bootstrap.initial);
  const newSocket = f.mux();
  f.publishMux(newSocket, crypto.randomUUID(), next.directory);
  expect(f.workbench.getDirectory()!.roots[0]).toBe(originalRoot);
  expect(f.workbench.isHostSelectionCurrent?.(f.first)).toBe(true);
  expect(f.workbench.signal.aborted).toBe(false);
  expect(f.workbench.queryReadAuthority!()).toBe(before);
  expect(before.aborted).toBe(false);
  expect(history.pushState).not.toHaveBeenCalled();
});

it('keeps a read-only draft catalog from renewing a retired account carrier', async () => {
  const f = fixture(false, false, true, 'draft');
  const original = fetch;
  const renew = vi.fn(async () => Response.json(f.bootstrap));
  const rpc = vi.fn(async () =>
    Response.json(
      { state: 'renew' },
      {
        status: 409,
        headers: { 'x-allrice-account-renew': '1' },
      },
    ),
  );
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
    if (path.endsWith('/renew')) return renew();
    if (
      path.endsWith('/rpc') &&
      JSON.parse(String(init.body)).endpoint ===
        accountDraftModelCatalogEndpoint
    )
      return rpc();
    return original(path, init);
  });
  const current = f.bootstrap.initial;
  try {
    const response = await f.transport.fetch(
      'api/' + accountDraftModelCatalogEndpoint,
      {
        method: 'POST',
        body: JSON.stringify({
          type: 'client-request',
          method: accountDraftModelCatalogEndpoint,
          rpcId: 'legacy-catalog',
          payload: {
            args: {
              workspaceId: current.workspaceId,
              employeeInstanceId: current.employeeInstanceId,
              employeeVersionId: crypto.randomUUID(),
            },
          },
        }),
      },
    );
    expect(response.status).toBe(409);
    expect(rpc).toHaveBeenCalledOnce();
    expect(renew).not.toHaveBeenCalled();
    expect(f.workbench.signal.aborted).toBe(false);
    expect(f.workbench.getDirectory()?.roots).toEqual([]);
  } finally {
    f.cancel();
  }
});

it('renews the authenticated draft without an exact Session or a navigation', async () => {
  const f = fixture(false, false, true, 'draft');
  const original = fetch;
  const next = { ...f.bootstrap, accountId: crypto.randomUUID() };
  const renew = vi.fn<(path: string, init: RequestInit) => Promise<Response>>(
    async () => Response.json(next),
  );
  vi.stubGlobal('fetch', (path: string, init: RequestInit) =>
    path.endsWith('/renew') ? renew(path, init) : original(path, init),
  );

  f.socket().close(1012);
  expect(f.mux).toThrow('Account carrier is renewing');
  await vi.waitFor(() => expect(f.workbench.accountId).toBe(next.accountId));
  expect(renew).toHaveBeenCalledOnce();
  const [, init] = renew.mock.calls[0]!;
  expect(JSON.parse(String(init.body)).selection).toEqual(f.bootstrap.initial);
  expect(new Headers(init.headers).get('x-allrice-expected-session-id')).toBe(
    f.workbench.loginSessionId,
  );
  f.publishMux(f.mux(), crypto.randomUUID(), next.directory);
  expect(f.workbench.getDirectory()?.roots).toEqual([]);
  expect(f.workbench.signal.aborted).toBe(false);
  expect(history.pushState).not.toHaveBeenCalled();
  f.cancel();
});

it.each([
  { exact: false, via: 'HTTP', prefill: undefined },
  { exact: true, via: 'HTTP', prefill: undefined },
  { exact: false, via: 'WebSocket', prefill: undefined },
  { exact: true, via: 'WebSocket', prefill: '保留原先的预填内容' },
  {
    exact: false,
    via: 'WebSocket after select',
    prefill: '等待原生编辑器挂载',
  },
  {
    exact: false,
    via: 'replacement mux after select',
    prefill: 'Host 换代时保留的预填内容',
  },
  { exact: false, via: 'status', prefill: '焦点核验先返回' },
])(
  'resumes the same draft UUID after $via renewal (exact: $exact)',
  async ({ exact, via, prefill }) => {
    const events = new EventTarget();
    if (via === 'status') vi.stubGlobal('window', events);
    const direct = via === 'replacement mux after select';
    const afterSelect = direct || via === 'WebSocket after select';
    const fromSocket = direct || via.startsWith('WebSocket');
    const f = fixture(true, true, !fromSocket);
    if (via === 'status')
      Object.defineProperty(document, 'visibilityState', { value: 'visible' });
    const oldSocket = fromSocket ? f.mux() : undefined;
    if (oldSocket)
      f.publishMux(
        oldSocket,
        f.connectionId,
        f.initialProjection,
        crypto.randomUUID(),
      );
    const tab = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => tab.get(key) ?? null,
      setItem: (key: string, data: string) => tab.set(key, data),
      removeItem: (key: string) => tab.delete(key),
    });
    const { workspaceId, employeeInstanceId } = f.first;
    const login = f.workbench.loginSessionId!;
    const version =
      f.bootstrap.directory.workspace.employees[0]!.currentVersion.id;
    const target = { workspaceId, employeeInstanceId };
    const signal = new AbortController().signal;
    const intents = createAccountBlankIntents();
    const scope = JSON.stringify([
      login,
      f.first.personId,
      f.first.organizationId,
      workspaceId,
      employeeInstanceId,
      'draft-first-prompt',
    ]);
    const id = await intents.claim(
      scope,
      f.first.threadId,
      false,
      signal,
      () => 'unpublished',
      undefined,
      undefined,
      { employeeVersionId: version },
    );
    assert.isDefined(id);
    if (exact) {
      const oldLease = crypto.randomUUID();
      await intents.occupy(scope, id, oldLease, true, signal);
      await intents.occupy(scope, id, oldLease, false, signal);
    }
    f.workbench.bindDraftHandoff!(() => [
      {
        scope: {
          ...target,
          threadId: f.first.threadId,
          nativeSessionId: f.first.nativeSessionId,
          employeeVersionId: version,
          unpublished: false,
        },
        files: [new File(['history attachment'], 'history.txt')],
      },
    ]);
    const next: AccountBootstrap = {
      ...f.bootstrap,
      accountId: crypto.randomUUID(),
      initial: { ...target, mode: 'draft' },
    };
    const replace = vi.fn();
    Object.assign(location, { replace });
    const original = fetch;
    const select = vi.fn();
    const renew = vi.fn();
    let releaseRenewal!: () => void;
    const renewalReleased = new Promise<void>((resolve) => {
      releaseRenewal = resolve;
    });
    let renewed!: () => void;
    const renewalStarted = new Promise<void>((resolve) => {
      renewed = resolve;
    });
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (url.endsWith('/renew')) {
        renew(body.selection);
        renewed();
        if (via === 'WebSocket after select') await renewalReleased;
        return Response.json(next);
      }
      if (via === 'status' && url.endsWith('/status'))
        return new Response(null, {
          status: 409,
          headers: { 'x-allrice-account-renew': '1' },
        });
      if (url.endsWith('/select')) {
        select(body);
        if (body.accountId === f.bootstrap.accountId && !afterSelect) {
          oldSocket?.close(1012);
          if (via === 'status') {
            events.dispatchEvent(new Event('focus'));
            await renewalStarted;
          }
          return new Response(null, {
            status: 409,
            headers: { 'x-allrice-account-renew': '1' },
          });
        }
        return Response.json({
          threadId: id,
          directory: {
            ...f.bootstrap.directory,
            revision: f.bootstrap.directory.revision + 1,
            roots: [
              ...f.bootstrap.directory.roots,
              { ...f.first, threadId: id, nativeSessionId: 'native-draft' },
            ],
            workspace: {
              ...f.bootstrap.directory.workspace,
              sessions: [
                ...f.bootstrap.directory.workspace.sessions,
                {
                  ...f.bootstrap.directory.workspace.sessions[0]!,
                  id,
                  awaitingFirstPrompt: true,
                },
              ],
            },
          },
        });
      }
      return original(url, init);
    });
    try {
      const opening = f.workbench.openThread(target, {
        create: true,
        draft: true,
        signal,
        prefill: () => prefill,
      });
      if (direct) {
        await expect(opening).resolves.toBe(id);
        oldSocket!.close(1000);
        f.publishMux(
          f.mux(),
          f.connectionId,
          f.initialProjection,
          crypto.randomUUID(),
        );
      } else if (afterSelect) {
        await expect(opening).resolves.toBe(id);
        oldSocket!.close(1012);
        await renewalStarted;
        await expect(
          f.workbench.onSelectionFocused!(f.first),
        ).rejects.toMatchObject({
          name: 'AbortError',
        });
        expect(replace).not.toHaveBeenCalled();
        releaseRenewal();
      } else await expect(opening).rejects.toThrow();
      await vi.waitFor(() => expect(replace).toHaveBeenCalledOnce());
      if (direct) expect(renew).not.toHaveBeenCalled();
      else expect(renew).toHaveBeenCalledExactlyOnceWith(next.initial);
      expect(
        Object.fromEntries(new URL(replace.mock.calls[0]![0]).searchParams),
      ).toEqual(next.initial);
      const reopened = createAccountWorkbenchBrowser(next, login, {
        root: '',
        bundles: [],
      });
      try {
        const { workbench } = reopened;
        expect(workbench.restoringDraftHistory).toBe(exact);
        expect(workbench.initialPrefill).toBe(prefill);
        const socket = reopened.profileTransport.transport.createWebSocket(
          'wss://example.test/api/remote.mux',
        ) as WebSocket;
        f.publishMux(socket, f.connectionId, next.directory);
        await expect(
          workbench.openThread(target, {
            create: true,
            draft: true,
            restoreOnly: exact,
            signal,
            reusableBlank: (root) => root.target.threadId === id,
          }),
        ).resolves.toBe(id);
        for (const [index, [request]] of select.mock.calls.entries()) {
          expect(request.draft).toBe(true);
          if (exact || (afterSelect && index === 1)) {
            expect(request.selection).toEqual({ ...target, threadId: id });
            expect(request.operationId).toBeUndefined();
          } else {
            expect(request.selection).toEqual(target);
            expect(request.operationId).toBe(id);
          }
        }
        expect(select).toHaveBeenCalledTimes(2);
        expect(readAccountDraftHandoffs()).toEqual([
          expect.objectContaining({
            threadId: f.first.threadId,
            unpublished: false,
          }),
        ]);
      } finally {
        reopened.retire();
      }
    } finally {
      f.cancel();
    }
  },
);

it.each([
  { store: 'IndexedDB', files: true },
  { store: 'sessionStorage', files: true },
  { store: 'sessionStorage', files: false },
  { store: 'sessionStorage', files: true, renew: true },
  { store: 'sessionStorage', files: true, back: true },
  { store: 'sessionStorage', files: true, back: 'twice' },
  { store: 'sessionStorage', files: true, back: 'twice', direct: true },
  { store: 'sessionStorage', files: true, back: 'twice', fromHidden: true },
  { store: 'sessionStorage', files: true, back: 'twice', cachedTarget: true },
  { store: 'sessionStorage', files: true, back: 'twice', unattested: true },
])(
  'retains the live draft when $store cannot save a controlled handoff (Files: $files; back: $back)',
  async ({
    store,
    files,
    back,
    renew,
    direct,
    fromHidden,
    cachedTarget,
    unattested,
  }) => {
    const tab = new Map<string, string>();
    const marker = 'allrice:account-draft-handoff:v2';
    let writable = false;
    const volatile = new Map<string, string>();
    class TabStorage {
      getItem(key: string) {
        return volatile.get(key) ?? tab.get(key) ?? null;
      }
      setItem(key: string, data: string) {
        if (store === 'sessionStorage' && key === marker && !writable)
          throw new DOMException('Storage is full', 'QuotaExceededError');
        tab.set(key, data);
      }
      removeItem(key: string) {
        tab.delete(key);
        volatile.delete(key);
      }
    }
    vi.stubGlobal('Storage', TabStorage);
    vi.stubGlobal('sessionStorage', new TabStorage());
    const events = new EventTarget();
    const duringRenewal = back || renew;
    if (duringRenewal) vi.stubGlobal('window', events);
    const f = duringRenewal ? fixture(true, true, false) : fixture();
    const backingWrite = TabStorage.prototype.setItem;
    TabStorage.prototype.setItem = function (key, value) {
      try {
        backingWrite.call(this, key, value);
      } catch {
        // The native storage guard keeps the failed write in memory.
        volatile.set(key, value);
      }
    };
    const open = indexedDB.open.bind(indexedDB);
    vi.stubGlobal('indexedDB', {
      open(name: string) {
        if (store === 'IndexedDB' && !writable)
          throw new DOMException('Storage is full', 'QuotaExceededError');
        return open(name);
      },
    });
    const elements: Array<EventTarget & { textContent?: string }> = [];
    Object.assign(document, {
      createElement() {
        const element = Object.assign(new EventTarget(), {
          setAttribute() {},
          remove() {},
          replaceChildren() {},
        });
        elements.push(element);
        return element;
      },
    });
    const replace = vi.fn();
    Object.assign(location, { replace });
    const login = f.workbench.loginSessionId!;
    const draft = {
      scope: {
        ...f.first,
        employeeVersionId:
          f.bootstrap.directory.workspace.employees[0]!.currentVersion.id,
        unpublished: fromHidden === true,
      },
      files: files ? [new File(['unsent bytes'], 'draft.txt')] : [],
      editor: { text: '还未发送的草稿', references: [] },
    };
    f.workbench.bindDraftHandoff!(() => [draft]);
    let finishRenewal!: (response: Response) => void;
    const renewed = new Promise<Response>((resolve) => {
      finishRenewal = resolve;
    });
    let startRenewal!: () => void;
    const started = new Promise<void>((resolve) => {
      startRenewal = resolve;
    });
    try {
      if (duringRenewal) {
        if (back === 'twice') {
          // The composition listener registers before the renewal listener.
          events.addEventListener('popstate', () => {
            const selection = {
              ...f.next,
              threadId: new URLSearchParams(location.search).get('threadId')!,
            };
            void f.workbench
              .openThread(selection, {
                create: false,
                signal: new AbortController().signal,
              })
              .catch(() => {});
          });
        }
        const original = fetch;
        vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
          if (!url.endsWith('/renew')) return original(url, init);
          startRenewal();
          return renewed;
        });
        if (direct) f.workbench.replaceNativeDocument!(f.first);
        else {
          const socket = f.mux();
          const projection = fromHidden
            ? {
                ...f.initialProjection,
                workspace: {
                  ...f.initialProjection.workspace,
                  sessions: f.initialProjection.workspace.sessions.map((row) =>
                    row.id === f.first.threadId
                      ? { ...row, awaitingFirstPrompt: true as const }
                      : row,
                  ),
                },
              }
            : f.initialProjection;
          f.publishMux(
            socket,
            f.connectionId,
            projection,
            unattested ? undefined : crypto.randomUUID(),
          );
          socket.close(1012);
          if (!fromHidden) await started;
        }
        if (!back || unattested)
          finishRenewal(
            Response.json({
              ...f.bootstrap,
              accountId: crypto.randomUUID(),
              ...(unattested && {
                profile: {
                  ...f.bootstrap.profile,
                  manifestSha256: 'b'.repeat(64),
                },
              }),
            }),
          );
        if (back) {
          if (unattested)
            await vi.waitFor(() =>
              expect(
                elements.some(({ textContent }) => textContent === '重试'),
              ).toBe(true),
            );
          location.search = new URLSearchParams({
            workspaceId: f.next.workspaceId,
            employeeInstanceId: f.next.employeeInstanceId,
            threadId: f.next.threadId,
          }).toString();
          events.dispatchEvent(new Event('popstate'));
          if (back === 'twice') {
            if (cachedTarget)
              f.workbench.onSelectionStarted!(
                new AbortController().signal,
                f.bootstrap.initial,
              );
            else {
              location.search = new URLSearchParams(
                f.bootstrap.initial as Record<string, string>,
              ).toString();
              events.dispatchEvent(new Event('popstate'));
            }
          }
        }
      } else f.workbench.replaceNativeDocument!(f.first);
      await vi.waitFor(() =>
        expect(elements.some(({ textContent }) => textContent === '重试')).toBe(
          true,
        ),
      );
      expect(f.workbench.signal.aborted).toBe(false);
      expect(replace).not.toHaveBeenCalled();
      expect(tab.has(marker)).toBe(false);
      expect(volatile.has(marker)).toBe(false);
      writable = true;
      elements
        .findLast(({ textContent }) => textContent === '重试')!
        .dispatchEvent(new Event('click'));
      await vi.waitFor(() => expect(replace).toHaveBeenCalledOnce());
      if (back)
        expect(
          new URL(replace.mock.calls[0]![0]).searchParams.get('threadId'),
        ).toBe(back === 'twice' ? f.first.threadId : f.next.threadId);
      const [saved] = readAccountDraftHandoffs();
      expect(saved?.loginSessionId).toBe(login);
      const payload = await consumeAccountDraftHandoff(
        saved!,
        new AbortController().signal,
      );
      expect(payload?.editor).toEqual(draft.editor);
      if (files) expect(await payload?.files[0]?.text()).toBe('unsent bytes');
    } finally {
      finishRenewal(new Response(null, { status: 503 }));
      f.cancel();
    }
  },
);

it.each([false, true])(
  'compares transferred draft text with the backing editor checkpoint (edited again: %s)',
  async (edited) => {
    const f = fixture();
    const tab = new Map<string, string>();
    const storage = {
      getItem: (key: string) => tab.get(key) ?? null,
      setItem: (key: string, data: string) => tab.set(key, data),
      removeItem: (key: string) => tab.delete(key),
    };
    vi.stubGlobal('sessionStorage', storage);
    vi.stubGlobal('navigator', {
      locks: {
        request: async (
          _name: string,
          _options: unknown,
          acquire: (lock: unknown) => unknown,
        ) => acquire({}),
      },
    });
    const scope = {
      ...f.first,
      employeeVersionId:
        f.bootstrap.directory.workspace.employees[0]!.currentVersion.id,
      unpublished: false,
    };
    const login = f.workbench.loginSessionId!;
    writeDraftCheckpoint(
      login,
      scope,
      JSON.stringify({ text: '原来落盘的内容' }),
    );
    const baseline = readDraftStorageBaseline(login, scope, storage);
    const editor = { text: '交接前尚未落盘的完整草稿', references: [] };
    await saveAccountDraftHandoffs(
      [
        {
          pointer: { id: crypto.randomUUID(), loginSessionId: login, ...scope },
          payload: { files: [], editor, draftStorageBaseline: baseline },
        },
      ],
      () => true,
    );
    if (edited)
      writeDraftCheckpoint(
        login,
        scope,
        JSON.stringify({ text: '在新页面输入的内容' }),
      );
    const reopened = createAccountWorkbenchBrowser(f.bootstrap, login, {
      root: '',
      bundles: [],
    });
    try {
      await expect(
        reopened.workbench.consumeDraftHandoff!(
          scope,
          reopened.workbench.signal,
          false,
        ),
      ).resolves.toEqual({
        files: [],
        editor,
        ...(!edited && { replacePersistedDraft: true }),
      });
    } finally {
      reopened.retire();
      f.cancel();
    }
  },
);

it('retires the replaced login without clearing another login’s drafts', async () => {
  const f = fixture();
  const tab = new Map<string, string>();
  const broadcast = vi.fn();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => tab.get(key) ?? null,
    setItem: (key: string, data: string) => tab.set(key, data),
    removeItem: (key: string) => tab.delete(key),
  });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: broadcast });
  const login = f.workbench.loginSessionId!;
  const opened = createAccountWorkbenchBrowser(f.bootstrap, login, {
    root: '',
    bundles: [],
  });
  const old = {
    ...f.first,
    id: crypto.randomUUID(),
    loginSessionId: login,
    unpublished: true,
  };
  const replacement = {
    ...f.next,
    id: crypto.randomUUID(),
    loginSessionId: crypto.randomUUID(),
    unpublished: true,
  };
  await saveAccountDraftHandoffs(
    [old, replacement].map((pointer) => ({
      pointer,
      payload: { files: [new File(['draft bytes'], 'draft.txt')] },
    })),
    () => true,
  );
  try {
    expect(opened.workbench.confirmLogout!(login)).toBe(true);
    expect(opened.workbench.signal.reason).toBe('sign-in');
    await expect(opened.draftCleanup()).resolves.toBe(true);
    expect(broadcast).not.toHaveBeenCalledWith(
      AUTH_AUTHORITY_STORAGE_KEY,
      expect.anything(),
    );
    const signal = new AbortController().signal;
    expect(await consumeAccountDraftHandoff(old, signal)).toBeUndefined();
    expect(
      (await consumeAccountDraftHandoff(replacement, signal))?.files,
    ).toHaveLength(1);
  } finally {
    opened.retire();
    f.cancel();
  }
});

it('retains an earlier employee version handoff without treating it as draft history', async () => {
  const f = fixture();
  const tab = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => tab.get(key) ?? null,
    setItem: (key: string, data: string) => tab.set(key, data),
    removeItem: (key: string) => tab.delete(key),
  });
  const { workspaceId, employeeInstanceId } = f.first;
  const old = {
    ...f.first,
    id: crypto.randomUUID(),
    loginSessionId: f.workbench.loginSessionId!,
    employeeVersionId: crypto.randomUUID(),
    unpublished: true,
  };
  const history = {
    ...f.next,
    id: crypto.randomUUID(),
    loginSessionId: old.loginSessionId,
    employeeVersionId:
      f.bootstrap.directory.workspace.employees[0]!.currentVersion.id,
    unpublished: false,
  };
  await saveAccountDraftHandoffs(
    [old, history].map((pointer) => ({
      pointer,
      payload: { files: [new File(['draft bytes'], 'draft.txt')] },
    })),
    () => true,
  );
  const current = {
    ...old,
    id: crypto.randomUUID(),
    employeeVersionId: history.employeeVersionId,
    unpublished: false,
  };
  await saveAccountDraftHandoffs(
    [
      {
        pointer: current,
        payload: { files: [new File(['current'], 'new.txt')] },
      },
    ],
    () => true,
  );
  const recovered = createAccountWorkbenchBrowser(
    {
      ...f.bootstrap,
      initial: { workspaceId, employeeInstanceId, mode: 'draft' },
    },
    old.loginSessionId,
    { root: '', bundles: [] },
  );
  try {
    expect(recovered.workbench.restoringDraftHistory).toBe(false);
    expect(readAccountDraftHandoffs()).toEqual([
      expect.objectContaining({ id: old.id }),
      expect.objectContaining({
        threadId: history.threadId,
        unpublished: false,
      }),
      expect.objectContaining({ id: current.id }),
    ]);
    const signal = recovered.workbench.signal;
    expect(await consumeAccountDraftHandoff(old, signal)).toMatchObject({
      files: [expect.any(File)],
    });
    expect(
      (await consumeAccountDraftHandoff(history, signal))?.files,
    ).toHaveLength(1);
    expect(
      await (
        await consumeAccountDraftHandoff(current, signal)
      )?.files[0]?.text(),
    ).toBe('current');
  } finally {
    recovered.retire();
    f.cancel();
  }
});

it.each([
  'same-route',
  'history-plus',
  'directory-404',
  'missing-thread-404',
  'other-login',
  'other-workspace',
  'other-employee',
  '403',
  '404',
  'thread-403',
  'thread-410',
  'logout',
] as const)(
  'fences a document renewal with one-shot draft custody (%s)',
  async (scenario) => {
    vi.stubGlobal('navigator', {});
    const values = new Map<string, string>();
    const events = new EventTarget();
    if (scenario === 'directory-404') vi.stubGlobal('window', events);
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, data: string) => values.set(key, data),
      removeItem: (key: string) => values.delete(key),
    });
    const scopedDenial = scenario === 'thread-403' || scenario === 'thread-410';
    const f = scopedDenial
      ? fixture(true, true, false)
      : scenario === 'history-plus'
        ? fixture(true, true, false)
        : fixture(false, false, false, 'draft');
    const draftScope = {
      workspaceId: f.bootstrap.initial.workspaceId,
      employeeInstanceId: f.bootstrap.initial.employeeInstanceId,
    };
    const login = f.workbench.loginSessionId!;
    const replace = vi.fn();
    Object.assign(location, { replace });
    class Editor {
      inert = false;
      style = {
        display: '',
        getPropertyPriority: () => '',
        setProperty: vi.fn(),
      };
    }
    const editor = new Editor();
    vi.stubGlobal('HTMLElement', Editor);
    Object.assign(document.body, { children: [editor] });
    const readAuthority = f.workbench.queryReadAuthority!();
    const files = [
      new File(['原始附件'], 'reference.csv', {
        type: 'text/csv',
        lastModified: 123,
      }),
    ];
    const nativeScope = {
      ...draftScope,
      threadId: f.first.threadId,
      nativeSessionId: f.first.nativeSessionId,
      employeeVersionId:
        f.bootstrap.directory.workspace.employees[0]!.currentVersion.id,
      unpublished: scenario !== 'history-plus' && !scopedDenial,
    };
    const siblingScope = {
      ...nativeScope,
      threadId: f.next.threadId,
      nativeSessionId: f.next.nativeSessionId,
    };
    const readDraft = vi.fn(() => {
      expect(editor.inert).toBe(true);
      expect(readAuthority.aborted).toBe(false);
      return [
        { scope: nativeScope, files },
        ...(scopedDenial ? [{ scope: siblingScope, files }] : []),
      ];
    });
    f.workbench.bindDraftHandoff!(readDraft);
    let finishRenewal!: (reply: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finishRenewal = resolve;
    });
    const next: AccountBootstrap = {
      ...f.bootstrap,
      accountId: crypto.randomUUID(),
      initial: f.bootstrap.initial,
      profile: { ...f.bootstrap.profile, manifestSha256: 'b'.repeat(64) },
    };
    const writeBegan = deferred<void>();
    const resumeWrite = deferred<void>();
    if (scenario === 'same-route') {
      heldDraftCommit = () => {
        writeBegan.resolve();
        return resumeWrite.promise;
      };
    }
    const original = fetch;
    const receipt = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.method).toBe('GET');
      return Response.json({ receipt: null });
    });
    const renew = vi.fn(async (_url: string, init: RequestInit) => {
      expect(JSON.parse(String(init.body)).selection).toEqual(
        f.bootstrap.initial,
      );
      return pending;
    });
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      if (url.endsWith('/renew')) return renew(url, init);
      if (scenario === 'directory-404' && url.endsWith('/status'))
        return Promise.resolve(new Response(null, { status: 404 }));
      if (scenario === 'missing-thread-404' && url.endsWith('/select'))
        return Promise.resolve(
          Response.json(
            { error: { code: dEntrySavedThreadUnavailable } },
            { status: 404 },
          ),
        );
      if (url.startsWith('/api/v1/me/native-task-queue?'))
        return receipt(url, init);
      return original(url, init);
    });
    const socket = f.mux();
    f.publishMux(
      socket,
      f.connectionId,
      f.initialProjection,
      crypto.randomUUID(),
    );
    if (scenario === 'missing-thread-404') {
      await expect(
        f.workbench.openThread(f.next, {
          create: false,
          signal: new AbortController().signal,
        }),
      ).rejects.toBeInstanceOf(AccountThreadDataUnavailable);
      expect(f.workbench.signal.aborted).toBe(false);
    }
    if (scenario === 'directory-404') {
      Object.defineProperty(document, 'visibilityState', {
        value: 'visible',
        configurable: true,
      });
      events.dispatchEvent(new Event('focus'));
    } else socket.close(1012);
    await vi.waitFor(() => expect(readAuthority.aborted).toBe(true));
    expect(readDraft).toHaveBeenCalledOnce();
    const marker = 'allrice:account-draft-handoff:v2';
    if (scenario === 'same-route') await writeBegan.promise;
    else {
      await vi.waitFor(() => expect(values.has(marker)).toBe(true));
      expect(values.get(marker)).not.toContain('原始附件');
    }
    if (scenario === 'logout') {
      expect(f.workbench.confirmLogout!(login)).toBe(true);
    }
    const denied = scenario === 'thread-410';
    const unconfirmed =
      scenario === '403' || scenario === '404' || scenario === 'thread-403';
    finishRenewal(
      denied || unconfirmed
        ? new Response(null, {
            status: scopedDenial ? Number(scenario.slice(7)) : Number(scenario),
            ...(scenario === 'thread-410' && {}),
          })
        : Response.json(next),
    );
    if (scenario === 'same-route') {
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(replace).not.toHaveBeenCalled();
        expect(values.get(marker)).not.toContain('原始附件');
      } finally {
        heldDraftCommit = undefined;
        resumeWrite.resolve();
      }
    }
    if (unconfirmed) {
      await vi.waitFor(() => expect(replace).toHaveBeenCalledOnce());
      expect(f.workbench.signal.reason).not.toBe('denied');
      const saved = readAccountDraftHandoffs();
      expect(saved).toEqual([
        expect.objectContaining(nativeScope),
        ...(scopedDenial ? [expect.objectContaining(siblingScope)] : []),
      ]);
      for (const pointer of saved) {
        const retained = await consumeAccountDraftHandoff(
          pointer,
          new AbortController().signal,
          false,
        );
        expect(await retained?.files[0]?.text()).toBe('原始附件');
      }
      return;
    }
    if (denied || scenario === 'logout') {
      await vi.waitFor(() => expect(f.workbench.signal.aborted).toBe(true));
      await expect(f.draftCleanup()).resolves.toBe(true);
      if (denied) {
        expect(readAccountDraftHandoffs()).toEqual([
          expect.objectContaining(nativeScope),
          ...(scopedDenial ? [expect.objectContaining(siblingScope)] : []),
        ]);
      } else expect(values.has(marker)).toBe(false);
      expect(replace).not.toHaveBeenCalled();
      return;
    }
    await vi.waitFor(() => expect(replace).toHaveBeenCalledOnce());
    expect(
      Object.fromEntries(new URL(replace.mock.calls[0]![0]).searchParams),
    ).toMatchObject(f.bootstrap.initial);
    expect(renew).toHaveBeenCalledOnce();
    const scope = {
      ...next.initial,
      ...(scenario === 'other-employee'
        ? { employeeInstanceId: f.next.threadId }
        : {}),
      ...(scenario === 'other-workspace'
        ? { workspaceId: crypto.randomUUID() }
        : {}),
    };
    const reopened = createAccountWorkbenchBrowser(
      {
        ...next,
        initial: {
          workspaceId: scope.workspaceId,
          employeeInstanceId: scope.employeeInstanceId,
          threadId: f.first.threadId,
        },
        directory: { ...next.directory, roots: [f.first] },
      },
      scenario === 'other-login' ? crypto.randomUUID() : login,
      { root: '', bundles: [] },
    );
    try {
      const signal = new AbortController().signal;
      const nativeSelection = {
        ...scope,
        ...nativeScope,
        workspaceId: scope.workspaceId,
        employeeInstanceId: scope.employeeInstanceId,
      };
      const preview = await reopened.workbench.consumeDraftHandoff!(
        nativeSelection,
        signal,
        false,
      );
      expect(preview).toBeUndefined();
      const restored = await reopened.workbench.consumeDraftHandoff!(
        nativeSelection,
        signal,
      );
      const differentScope =
        scenario === 'other-login' ||
        scenario === 'other-workspace' ||
        scenario === 'other-employee';
      expect(values.has(marker)).toBe(differentScope);
      expect(
        reopened.workbench.consumeDraftHandoff!(nativeScope, signal),
      ).toBeUndefined();
      if (differentScope) {
        expect(restored).toBeUndefined();
        expect(receipt).not.toHaveBeenCalled();
        return;
      }
      expect(restored).toEqual({ files });
      expect(
        await (restored && 'files' in restored
          ? restored.files[0]?.text()
          : undefined),
      ).toBe('原始附件');
      expect(receipt).not.toHaveBeenCalled();
      expect(
        f.requests.filter(({ body }) => body.endpoint === 'session/prompt'),
      ).toEqual([]);
    } finally {
      reopened.profileTransport.cancel();
    }
  },
);

it('clears only the confirmed login in shared IndexedDB', async () => {
  const f = fixture();
  const firstTab = new Map<string, string>();
  const secondTab = new Map<string, string>();
  const useTab = (tab: Map<string, string>) =>
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => tab.get(key) ?? null,
      setItem: (key: string, value: string) => tab.set(key, value),
      removeItem: (key: string) => tab.delete(key),
    });
  const pointer = {
    id: crypto.randomUUID(),
    ...f.first,
    loginSessionId: f.workbench.loginSessionId!,
    employeeVersionId:
      f.bootstrap.directory.workspace.employees[0]!.currentVersion.id,
    unpublished: true,
  };
  try {
    useTab(firstTab);
    await saveAccountDraftHandoffs(
      [{ pointer, payload: { files: [new File(['保留 A'], 'a.txt')] } }],
      () => true,
    );
    useTab(secondTab);
    const second = {
      ...pointer,
      loginSessionId: crypto.randomUUID(),
      id: crypto.randomUUID(),
    };
    await saveAccountDraftHandoffs(
      [
        {
          pointer: second,
          payload: { files: [new File(['清除 B'], 'b.txt')] },
        },
      ],
      () => true,
    );
    const signal = new AbortController().signal;
    const blankIntents = createAccountBlankIntents(false, signal);
    const scope = ({ loginSessionId }: typeof pointer) =>
      JSON.stringify([
        loginSessionId,
        pointer.personId,
        pointer.organizationId,
        pointer.workspaceId,
        pointer.employeeInstanceId,
        'draft-first-prompt',
      ]);
    const keep = await blankIntents.claim(
      scope(pointer),
      pointer.threadId,
      false,
      signal,
      () => true,
    );
    const clear = await blankIntents.claim(
      scope(second),
      second.threadId,
      false,
      signal,
      () => true,
    );
    assert(keep && keep !== 'checking' && clear && clear !== 'checking');
    await clearLoginDraftHandoffs(second.loginSessionId);
    expect(
      await blankIntents.readIntent(scope(second), clear, signal),
    ).toBeUndefined();
    expect(
      await blankIntents.readIntent(scope(pointer), keep, signal),
    ).toMatchObject({ id: keep });
    expect(await consumeAccountDraftHandoff(second, signal)).toBeUndefined();
    useTab(firstTab);
    const retained = await consumeAccountDraftHandoff(pointer, signal);
    expect(await retained?.files[0]?.text()).toBe('保留 A');
    await clearLoginDraftHandoffs(pointer.loginSessionId);
    expect(await consumeAccountDraftHandoff(pointer, signal)).toBeUndefined();
  } finally {
    f.cancel();
  }
});

it.each([
  { accepted: false, blocked: 'pointer' },
  { accepted: true, blocked: 'pointer' },
  { accepted: false, blocked: 'attachment' },
  { accepted: true, blocked: 'attachment' },
] as const)(
  'keeps a deferred attachment scoped to a matching unpublished native draft (accepted=$accepted, blocked=$blocked)',
  async ({ accepted, blocked }) => {
    const f = fixture();
    const tab = new Map<string, string>();
    let pointerWriteBlocked = false;
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => tab.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (pointerWriteBlocked)
          throw new DOMException(
            'Pointer quota exceeded',
            'QuotaExceededError',
          );
        tab.set(key, value);
      },
      removeItem: (key: string) => tab.delete(key),
    });
    const bootstrap = {
      ...f.bootstrap,
      directory: {
        ...f.bootstrap.directory,
        workspace: {
          ...f.bootstrap.directory.workspace,
          sessions: f.bootstrap.directory.workspace.sessions.map((row) => ({
            ...row,
            ...(row.id === f.first.threadId && {
              awaitingFirstPrompt: true as const,
            }),
          })),
        },
      },
    };
    const login = f.workbench.loginSessionId!;
    const assets = { root: '', bundles: [] };
    const first = createAccountWorkbenchBrowser(bootstrap, login, assets);
    const next = createAccountWorkbenchBrowser(bootstrap, login, assets);
    const scope = {
      ...f.first,
      employeeVersionId:
        bootstrap.directory.workspace.employees[0]!.currentVersion.id,
      unpublished: true,
    };
    const original = {
      ...scope,
      id: crypto.randomUUID(),
      loginSessionId: login,
    };
    const signal = new AbortController().signal;
    const editor = { text: '原始正文', references: [] };
    const requestId = crypto.randomUUID();
    try {
      await saveAccountDraftHandoffs(
        [
          {
            pointer: original,
            payload: {
              editor,
              files: [new File(['原始附件'], 'a.txt')],
              ...(accepted && {
                submission: {
                  requestId,
                  editor: editor.text,
                  attachments: [0],
                },
              }),
            },
          },
        ],
        () => true,
      );
      pointerWriteBlocked = blocked === 'pointer';
      blockDeferredWrites = blocked === 'attachment';
      expect(
        await first.workbench.consumeDraftHandoff!(
          scope,
          signal,
          true,
          () => false,
        ),
      ).toBeUndefined();
      pointerWriteBlocked = false;
      blockDeferredWrites = false;
      expect(readAccountDraftHandoffs()[0]?.deferred).toBe(
        blocked === 'attachment' ? true : undefined,
      );
      const recoverOriginal = (payload: { editor?: { text: string } }) =>
        payload.editor?.text === editor.text;
      const reclaim = next.workbench.consumeDraftHandoff!;
      if (accepted) {
        const root = next.workbench.getDirectory()!.roots[0]!;
        const prompt = next.workbench.firstPrompt!;
        expect(prompt.begin(root, requestId, '新正文')).toBe(true);
        prompt.observed(root, requestId);
        expect(prompt.wasAccepted(root)).toBe(true);
        expect(
          await reclaim(scope, signal, true, recoverOriginal),
        ).toBeUndefined();
        await vi.waitFor(() => expect(readAccountDraftHandoffs()).toEqual([]));
        expect(
          await consumeAccountDraftHandoff(original, signal),
        ).toBeUndefined();
      } else {
        await saveAccountDraftHandoffs(
          [
            {
              pointer: { ...original, id: crypto.randomUUID() },
              payload: {
                files: [],
                editor: { text: '新正文', references: [] },
              },
            },
          ],
          () => true,
        );
        expect(
          await next.workbench.consumeDraftHandoff!(scope, signal),
        ).toMatchObject({
          files: [],
          editor: { text: '新正文' },
        });
        expect(await reclaim(scope, signal, true, () => false)).toBeUndefined();
        const restored = await reclaim(scope, signal, true, recoverOriginal);
        expect(await restored?.files[0]?.text()).toBe('原始附件');
        expect(
          await reclaim(scope, signal, true, recoverOriginal),
        ).toBeUndefined();
      }
    } finally {
      first.profileTransport.cancel();
      next.profileTransport.cancel();
      f.cancel();
    }
  },
);

it('keeps a draft handoff when a task delta withdraws and restores its employee', async () => {
  const f = fixture();
  const values = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  const directory = f.initialProjection;
  const scope = {
    ...f.first,
    employeeVersionId: directory.workspace.employees[0]!.currentVersion.id,
    unpublished: false,
  };
  const pointer = {
    ...scope,
    id: crypto.randomUUID(),
    loginSessionId: f.workbench.loginSessionId!,
  };
  try {
    await saveAccountDraftHandoffs(
      [
        {
          pointer,
          payload: { files: [new File(['撤权前附件'], 'private.txt')] },
        },
      ],
      () => true,
    );
    expect(f.workbench.hasDraftHandoff!(scope)).toBe(true);
    f.publishMux(f.socket(), f.connectionId, {
      ...directory,
      taskStatusFor: [f.first.nativeSessionId],
      roots: [],
      workspace: { ...directory.workspace, employees: [], sessions: [] },
    });
    await vi.waitFor(() =>
      expect(f.workbench.getDirectory()?.workspace.employees).toEqual([]),
    );
    expect(f.workbench.hasDraftHandoff!(scope)).toBe(false);
    f.publishMux(f.socket(), f.connectionId, {
      ...directory,
      revision: directory.revision + 1,
    });
    await vi.waitFor(() =>
      expect(f.workbench.getDirectory()?.workspace.employees).toEqual(
        directory.workspace.employees,
      ),
    );
    expect(f.workbench.hasDraftHandoff!(scope)).toBe(true);
    expect(
      await consumeAccountDraftHandoff(pointer, new AbortController().signal),
    ).toMatchObject({ files: [expect.any(File)] });
  } finally {
    f.cancel();
  }
});

it.each(['checking', 'rejected', 'accepted', 'withdrawn'] as const)(
  'reconciles the original first prompt on its rebound native root (%s)',
  async (expected) => {
    const first = fixture(true, false, true, 'draft');
    const login = first.workbench.loginSessionId!;
    const root = first.workbench.getDirectory()!.roots[0]!;
    const id = crypto.randomUUID();
    const tracker = first.workbench.firstPrompt!;
    expect(tracker.begin(root, id, '未确认的首问')).toBe(true);
    const dispatch = vi.fn(async () => new Response(null, { status: 202 }));
    await tracker.dispatch(root, id, 'prompt-rpc', dispatch);
    const original = fetch;
    const reply = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
      async () =>
        expected === 'withdrawn'
          ? new Response(null, { status: 403 })
          : Response.json({
              receipt: {
                requestId: id,
                state:
                  expected === 'accepted'
                    ? 'running'
                    : expected === 'rejected'
                      ? 'failed'
                      : 'queued',
                nativeAccepted: expected === 'accepted',
                ...(expected === 'rejected' && { nativeNotAccepted: true }),
              },
            }),
    );
    vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
      url.startsWith('/api/v1/me/native-task-queue?')
        ? reply(url, init)
        : original(url, init),
    );
    const next = { ...first.bootstrap, accountId: crypto.randomUUID() };
    const unrelated = createAccountWorkbenchBrowser(next, crypto.randomUUID(), {
      root: '',
      bundles: [],
    });
    const reloaded = createAccountWorkbenchBrowser(next, login, {
      root: '',
      bundles: [],
    });
    first.cancel();
    try {
      const wrong = unrelated.workbench.getDirectory()!.roots[0]!;
      expect(
        await unrelated.workbench.blankCreationIntent!(wrong),
      ).toBeUndefined();
      expect(reply).not.toHaveBeenCalled();

      const rebound = reloaded.workbench.getDirectory()!.roots[0]!;
      const resumed = reloaded.workbench.firstPrompt!;
      expect(await reloaded.workbench.blankCreationIntent!(rebound)).toBe(
        'sending',
      );
      await vi.waitFor(() => {
        expect(reply).toHaveBeenCalledOnce();
        if (expected === 'withdrawn')
          expect(resumed.readAuthority(rebound).aborted).toBe(true);
        else if (expected === 'accepted')
          expect(resumed.wasAccepted(rebound)).toBe(true);
        else if (expected === 'rejected')
          expect(resumed.draftReceipt(rebound, id)).toBe('rejected');
        else expect(resumed.read(rebound)?.phase).toBe('checking');
      });
      const [url, init] = reply.mock.calls[0]!;
      expect(
        Object.fromEntries(new URL(url, location.origin).searchParams),
      ).toEqual({
        threadId: root.target.threadId,
        requestId: id,
      });
      expect(
        new Headers(init.headers).get('x-allrice-expected-session-id'),
      ).toBe(login);
      expect(dispatch).toHaveBeenCalledOnce();
    } finally {
      unrelated.profileTransport.cancel();
      reloaded.profileTransport.cancel();
    }
  },
);

it('holds the original receipt identity after another tab retries', async () => {
  const first = fixture(true, false, true, 'draft');
  const login = first.workbench.loginSessionId!;
  const second = createAccountWorkbenchBrowser(first.bootstrap, login, {
    root: '',
    bundles: [],
  });
  const root = first.workbench.getDirectory()!.roots[0]!;
  const rebound = second.workbench.getDirectory()!.roots[0]!;
  const originalId = crypto.randomUUID();
  const retryId = crypto.randomUUID();
  const tracker = first.workbench.firstPrompt!;
  const scoped = second.workbench.firstPrompt!;
  const sent = vi.fn(async () => new Response(null, { status: 503 }));
  const original = fetch;
  let cancelled = false;
  const read = vi.fn(async (url: string, init: RequestInit) => {
    const query = new URL(url, location.origin).searchParams;
    expect(query.get('threadId')).toBe(root.target.threadId);
    expect(query.get('requestId')).toBe(originalId);
    if (init.method === 'POST') {
      expect(query.get('action')).toBe('retire-unrecorded');
      cancelled = true;
    }
    return Response.json({
      receipt: cancelled
        ? {
            requestId: originalId,
            state: 'cancelled',
            nativeAccepted: false,
            nativeNotAccepted: true,
          }
        : null,
    });
  });
  vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
    url.startsWith('/api/v1/me/native-task-queue?')
      ? read(url, init)
      : original(url, init),
  );
  try {
    expect(tracker.begin(root, originalId, '保留原始问题')).toBe(true);
    await tracker.dispatch(root, originalId, 'prompt-rpc', sent);
    await second.workbench.blankCreationIntent!(rebound);
    expect(scoped.read(rebound)?.requestId).toBe(originalId);
    await tracker.reconcile(root, first.workbench.signal, 'retire-unrecorded');
    expect(tracker.begin(root, retryId, '新的问题')).toBe(true);
    await tracker.dispatch(root, retryId, 'prompt-rpc', sent);
    await scoped.reconcile(rebound, second.workbench.signal);
    expect(scoped.draftReceipt(rebound, originalId)).toBe('rejected');
    expect(scoped.read(rebound)?.requestId).not.toBe(retryId);
    expect(tracker.read(root)?.requestId).toBe(retryId);
    expect(sent).toHaveBeenCalledTimes(2);
  } finally {
    second.profileTransport.cancel();
    first.cancel();
  }
});

it.each([
  { code: dEntrySavedThreadUnavailable, knownThread: true, unavailable: true },
  { code: 'RESOURCE_NOT_FOUND', knownThread: true, unavailable: false },
  {
    code: dEntrySavedThreadUnavailable,
    knownThread: false,
    unavailable: false,
  },
])(
  'identifies exact missing data with $code at known thread $knownThread',
  async ({ code, knownThread, unavailable }) => {
    const f = fixture(true, false);
    const original = fetch;
    vi.stubGlobal('fetch', (path: string, init: RequestInit) =>
      path.endsWith('/select')
        ? Promise.resolve(Response.json({ error: { code } }, { status: 404 }))
        : original(path, init),
    );
    const selection = {
      ...f.bootstrap.initial,
      threadId: knownThread ? f.next.threadId : crypto.randomUUID(),
    };
    const answer = f.workbench.openThread(selection, {
      create: false,
      signal: new AbortController().signal,
    });
    if (unavailable) {
      await expect(answer).rejects.toBeInstanceOf(AccountThreadDataUnavailable);
    } else {
      await expect(answer).rejects.not.toBeInstanceOf(
        AccountThreadDataUnavailable,
      );
    }
  },
);

it.each(['authorization_denied', 'tenant_context_invalid'] as const)(
  'withdraws the retained document when the renewal endpoint sees %s',
  async (code) => {
    const [identity, { controlAccountWorkbench }] = await Promise.all([
      import('../identity/session'),
      import('./account-workbench-http'),
    ]);
    const f = fixture();
    const principal = vi
      .spyOn(identity, 'requireRequestContext')
      .mockRejectedValue(new IdentityError(code, f.workbench.loginSessionId!));
    try {
      const original = fetch;
      const reads = f.workbench.queryReadAuthority!();
      const renew = vi.fn(async (path: string, init: RequestInit) => {
        const headers = new Headers(init.headers);
        headers.set('origin', 'https://example.test');
        return controlAccountWorkbench(
          new Request('https://example.test' + path, {
            ...init,
            headers,
          }),
          'renew',
        );
      });
      vi.stubGlobal('fetch', (path: string, init: RequestInit) =>
        path.endsWith('/renew') ? renew(path, init) : original(path, init),
      );
      f.socket().close(1012);
      await vi.waitFor(() => expect(f.workbench.signal.reason).toBe('denied'));
      expect((await renew.mock.results[0]?.value)?.status).toBe(410);
      expect(principal).toHaveBeenCalledOnce();
      expect(reads.aborted).toBe(true);
      expect(f.workbench.getDirectory()).toBeNull();
    } finally {
      principal.mockRestore();
    }
  },
);

it.each([403, 503])(
  'keeps reading after an unconfirmed renewal failure %i',
  async (status) => {
    const f = fixture();
    const original = fetch;
    const reads = f.workbench.queryReadAuthority!();
    const renew = vi.fn(async () => new Response(null, { status }));
    vi.stubGlobal('fetch', (path: string, init: RequestInit) =>
      path.endsWith('/renew') ? renew() : original(path, init),
    );
    f.socket().close(1012);
    await vi.waitFor(() => expect(renew).toHaveBeenCalledOnce());
    expect(f.workbench.signal.aborted).toBe(false);
    expect(reads.aborted).toBe(false);
    expect(f.workbench.getDirectory()).not.toBeNull();
  },
);

it('binds a read-only team stop to the retained member and exact running turn', async () => {
  const f = fixture();
  const member = new AbortController();
  const target = 'native-team-member';
  f.workbench.retainTeamHistory!(f.first, target, member.signal);
  f.workbench.bindStopBoundary!((id) =>
    id === target && !member.signal.aborted ? 54 : undefined,
  );
  const request = vi.fn<(path: string, init: RequestInit) => Promise<Response>>(
    async () => Response.json({ result: { ok: true } }),
  );
  vi.stubGlobal('fetch', request);
  const stop = () =>
    f.transport.fetch('api/session/cancel', {
      method: 'POST',
      body: JSON.stringify({
        type: 'client-request',
        method: 'session/cancel',
        rpcId: 'fixture-team-stop',
        payload: { args: { request: { sessionId: target } } },
      }),
    });
  await stop();
  const first = JSON.parse(String(request.mock.calls[0]![1].body));
  expect(first.teamThreadId).toBe(f.first.threadId);
  expect(JSON.parse(first.envelope).payload.args).toEqual({
    request: { sessionId: target },
    allriceTurnStart: 54,
  });

  member.abort();
  expect((await stop()).status).toBe(403);
  expect(request).toHaveBeenCalledOnce();
});

it('honors account denial while a replacement socket is still awaiting its ticket', async () => {
  const f = fixture();
  const original = fetch;
  let reply!: (response: Response) => void;
  const status = new Promise<Response>((resolve) => {
    reply = resolve;
  });
  vi.stubGlobal('fetch', (path: string, init: RequestInit) =>
    path.endsWith('/status') ? status : original(path, init),
  );
  const before = f.workbench.queryReadAuthority!();
  f.socket().close(1011);
  const replacement = f.mux();
  reply(new Response(null, { status: 403 }));
  await vi.waitFor(() => expect(f.workbench.signal.reason).toBe('denied'));
  f.publishMux(replacement);
  expect(before.aborted).toBe(true);
  expect(f.workbench.getDirectory()).toBeNull();
});

it.each([
  [401, 'sign-in'],
  [410, 'denied'],
] as const)(
  'consumes bound upload authority failure %s without submitting again',
  async (status, reason) => {
    const f = fixture();
    const original = globalThis.fetch;
    const upload = vi.fn(async () => new Response(null, { status }));
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes('/account/attachment?')
        ? upload()
        : original(input, init),
    );
    const body = new Blob(['fixture']);
    await expect(
      f.uploadAttachment!(
        accountAttachmentUploadPath + '?sessionId=' + f.first.nativeSessionId,
        { method: 'POST', body },
      ),
    ).rejects.toBe(reason);
    expect(f.workbench.signal.reason).toBe(reason);
    expect(upload).toHaveBeenCalledOnce();
  },
);

it.each([
  [401, 'sign-in'],
  [410, 'denied'],
  [403, undefined],
  [409, undefined],
] as const)(
  'uses the bound account lifetime for a session PATCH receipt %s',
  async (status, reason) => {
    const f = fixture();
    const management = f.workbench.sidebar.management!;
    expect(management.headers['x-allrice-expected-session-id']).toBe(
      f.workbench.loginSessionId,
    );
    const reply = new Response(null, { status });
    if (reason) {
      await expect(
        Promise.resolve().then(() =>
          management.acceptSessionChangeReply!(reply),
        ),
      ).rejects.toBe(reason);
      expect(f.workbench.signal.reason).toBe(reason);
    } else {
      expect(management.acceptSessionChangeReply!(reply)).toBe(reply);
      expect(f.workbench.signal.aborted).toBe(false);
    }
  },
);

it('preserves the ordinary mux navigation ticket with the published BrandMedia entry', () => {
  const f = fixture();
  expect(f.workbench.openBrandMedia).toBeTypeOf('function');
  expect(f.workbench.brandMediaReadAuthority).toBeTypeOf('function');
  expect(f.socketUrls).toHaveLength(1);
  expect(f.socketUrls[0]?.searchParams.get('brandMedia')).toBe('1');
  expect(f.workbench.signal.aborted).toBe(false);
  expect(f.workbench.isHostSelectionCurrent?.(f.first)).toBe(true);
});

describe('BrandMedia account navigation', () => {
  it('uses the same admitted owner and carrier lease for hover and open, including the initial month', async () => {
    const f = fixture();
    const port = f.workbench;
    const {
      organizationId,
      personId,
      workspaceId,
      employeeInstanceId,
      threadId,
    } = f.first;
    const doc = createWorkbenchQueryDocument(
      { organizationId, personId, documentGeneration: 'hover-open' },
      port.signal,
    );
    const lifetime = createAccountReadLifetime(port.signal);
    const fetcher = vi.fn<typeof fetch>(async (input) =>
      Response.json(
        String(input).includes('/context')
          ? f.result().context
          : { view: 'calendar', items: [] },
      ),
    );
    const open = vi.fn();
    const carrier = pluginCarrierFixture(
      brandMediaRelease.moduleId,
      undefined,
      port.brandMediaReadAuthority,
      {
        open(selection, grant, signal) {
          const scope = doc.openScope(
            {
              workspaceId,
              employeeInstanceId,
              rootId: threadId,
              moduleId: grant.release.moduleId,
              moduleRevision: grant.revision,
            },
            lifetime(
              selection.signal,
              signal,
              port.queryReadAuthority!(),
              port.brandMediaReadAuthority!(),
            ),
          );
          open(scope);
          return { scope, render: (children) => children };
        },
        prefetch: (target, queries, signal) =>
          prefetchBrandMediaReads(
            createEmployeeBrandMediaClient(target, fetcher),
            target,
            queries,
            signal,
          ),
      },
    );
    const grant = {
      release: brandMediaRelease,
      revision: 1,
      employee: {
        revision: 1,
        versionId: f.result().identity.employeeVersionId,
      },
    };
    try {
      carrier.owner.set({
        organizationId,
        personId,
        workspaceId,
        employeeInstanceId,
        threadId,
      });
      carrier.access.set(grant);
      await carrier.carrier.prefetch!(carrier.moduleId, grant);
      expect(fetcher).toHaveBeenCalledTimes(2);
      await carrier.carrier.open(carrier.moduleId);
      const panel = carrier.panel();
      expect(open).toHaveBeenCalledTimes(2);
      expect(panel.queries).toBe(open.mock.calls[0]![0]);
      const reads = createBrandMediaReads(
        createEmployeeBrandMediaClient(panel, fetcher),
        panel,
      );
      await reads.context(panel.signal);
      await reads.read(
        { view: 'calendar', ...brandMediaInitialCalendar() },
        panel.signal,
      );
      expect(fetcher).toHaveBeenCalledTimes(2);
      f.socket().close(1006);
      expect(panel.queries!.signal.aborted).toBe(true);
    } finally {
      carrier.lifetime.abort();
      doc.dispose();
    }
  });

  it.each(['management', 'reconnect'] as const)(
    'ignores a late %s denial once a new connection has been admitted',
    async (source) => {
      const f = fixture();
      const original = globalThis.fetch;
      let deny!: (response: Response) => void;
      const denial = new Promise<Response>((resolve) => {
        deny = resolve;
      });
      let previous: AbortSignal | null | undefined;
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        if (!previous && String(input).endsWith('/status')) {
          previous = init?.signal;
          return denial;
        }
        return original(input, init);
      });
      if (source === 'management') {
        f.workbench.sidebar.management!.onSessionChanged(
          f.initialProjection.workspace.sessions[0]!,
        );
        expect(previous?.aborted).toBe(false);
      }
      f.socket().close();
      expect(previous?.aborted).toBe(source === 'management');
      const replacement = f.mux();
      expect(previous?.aborted).toBe(source === 'management');
      f.publishMux(replacement, crypto.randomUUID());
      expect(previous?.aborted).toBe(true);
      deny(new Response(null, { status: 403 }));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(f.workbench.signal.aborted).toBe(false);
      expect(f.workbench.queryReadAuthority?.().aborted).toBe(false);
    },
  );

  it('waits for the authenticated mux and shares one increasing sequence with exact ordinary selects', async () => {
    const f = fixture(true, true, false);
    const active = new AbortController();
    const pending = f.open(f.next, active.signal, false);
    const socket = f.mux();
    expect(new URL(socket.url).searchParams.get('brandMedia')).toBe('1');
    expect(f.requests).toEqual([]);
    await f.publishDirectory([f.first, f.next]);
    expect(f.pending).toEqual([]);
    // The newer status projection is retained. The older private directory
    // still authenticates the physical socket's first ticket.
    f.publishMux(socket, f.connectionId, f.initialProjection);
    await vi.waitFor(() => expect(f.pending).toHaveLength(1));
    expect(f.workbench.getDirectory()?.roots[1]?.target).toEqual(f.next);
    f.pending[0]!.acknowledge(f.next.threadId, 2);
    await expect(pending).resolves.toBe(f.next.threadId);
    f.focus(f.next);
    active.abort();
    f.publishMux(socket);
    const plugin = f.brand();
    const navigation = f.requests.filter(({ body }) => body.navigation);
    expect(navigation.map(({ body }) => body.navigation)).toEqual([
      { connectionId: f.connectionId, sequence: 1 },
      { connectionId: f.connectionId, sequence: 2 },
    ]);
    expect(navigation[1]?.headers.get('x-allrice-expected-session-id')).toBe(
      f.workbench.loginSessionId,
    );
    f.openings[0]!(Response.json(f.result()));
    const source = await plugin;
    expect(f.workbench.isHostSelectionCurrent?.(f.next)).toBe(true);
    expect(history.pushState).not.toHaveBeenCalled();
    expect(
      await source.read(f.brandCalendar, new AbortController().signal),
    ).toEqual(f.result());
  });

  it('keeps ordinary focus and its URL commit when the user cancels opening from a new selected view', async () => {
    const f = fixture();
    const selecting = f.commit(f.next);
    const stop = new AbortController();
    const cancelled = f.brand(f.next, stop.signal, true);
    expect(f.openings).toHaveLength(0);
    stop.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    const restoring = f.workbench.onSelectionRestored!(f.next, location.href);
    expect(f.pending[0]?.signal.aborted).toBe(false);
    const opened = f.brand(f.next, undefined, true);
    f.pending[0]!.acknowledge();
    await selecting;
    await restoring;
    await vi.waitFor(() => expect(f.openings).toHaveLength(1));
    f.openings[0]!(Response.json(f.result()));
    await opened;
    expect(f.pending).toHaveLength(1);
    expect(history.pushState).toHaveBeenCalledOnce();
    expect(history.replaceState).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'restores an interrupted plugin address only while it owns the observed address (%s changed)',
    async (changed) => {
      const f = fixture();
      const opening = f.brand();
      f.openings[0]!(Response.json(f.result()));
      await opening;
      location.search = '?threadId=' + f.next.threadId;
      const restored = f.workbench.onSelectionRestored!(f.first, location.href);
      expect(f.pending.map(({ threadId }) => threadId)).toEqual([
        f.first.threadId,
      ]);
      if (changed) location.hash = 'newer-address';
      f.pending[0]!.acknowledge();
      await restored;
      expect(history.pushState).not.toHaveBeenCalled();
      if (changed) expect(history.replaceState).not.toHaveBeenCalled();
      else
        expect(history.replaceState).toHaveBeenCalledWith(
          undefined,
          '',
          expect.objectContaining({
            searchParams: expect.any(URLSearchParams),
            search: expect.stringContaining(f.first.threadId),
          }),
        );
    },
  );

  it('replaces the interrupted address instead of replaying a superseded ordinary push', async () => {
    const f = fixture();
    const ordinary = f.commit(f.next);
    const ordinaryAborted = expect(ordinary).rejects.toMatchObject({
      name: 'AbortError',
    });
    location.search = '?threadId=' + f.first.threadId;
    const back = f.open(f.first, new AbortController().signal, false);
    const backAborted = expect(back).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(f.pending[0]!.signal.aborted).toBe(true);
    const restored = f.workbench.onSelectionRestored!(f.next, location.href);
    expect(f.pending.map(({ threadId }) => threadId)).toEqual([
      f.next.threadId,
      f.first.threadId,
      f.next.threadId,
    ]);
    f.pending[0]!.acknowledge();
    f.pending[1]!.acknowledge();
    await Promise.all([ordinaryAborted, backAborted]);
    expect(history.pushState).not.toHaveBeenCalled();
    expect(history.replaceState).not.toHaveBeenCalled();
    f.pending[2]!.acknowledge();
    await restored;
    expect(history.pushState).not.toHaveBeenCalled();
    expect(history.replaceState).toHaveBeenCalledExactlyOnceWith(
      undefined,
      '',
      expect.objectContaining({
        search: expect.stringContaining(f.next.threadId),
      }),
    );
  });

  it.each([false, true])(
    'reconciles a retained BrandMedia conversation under a replacement mux (%s restoration in flight)',
    async (restoring) => {
      const f = fixture();
      const opening = f.brand();
      f.openings[0]!(Response.json(f.result()));
      await opening;
      f.focus(f.next);
      const authority = f.workbench.brandMediaReadAuthority!();
      expect(f.workbench.brandMediaReadAuthority!()).toBe(authority);
      const abandoned = restoring
        ? expect(f.open(f.first, authority, false)).rejects.toMatchObject({
            name: 'AbortError',
          })
        : undefined;
      const initialRequests = restoring ? [f.first.threadId] : [];
      f.socket().close(1006);
      f.workbench.onSelectionRetained!(f.next, location.href, authority);
      expect(f.pending.map(({ threadId }) => threadId)).toEqual(
        initialRequests,
      );
      expect(history.replaceState).not.toHaveBeenCalled();

      const replacement = f.mux();
      f.publishMux(replacement, crypto.randomUUID());
      await vi.waitFor(() =>
        expect(f.pending.map(({ threadId }) => threadId)).toEqual([
          ...initialRequests,
          f.next.threadId,
        ]),
      );
      expect(history.replaceState).not.toHaveBeenCalled();
      f.pending.at(-1)!.acknowledge();
      await vi.waitFor(() =>
        expect(history.replaceState).toHaveBeenCalledOnce(),
      );
      if (abandoned) {
        f.pending[0]!.acknowledge();
        await abandoned;
      }
      expect(f.workbench.isHostSelectionCurrent?.(f.next)).toBe(true);
      expect(history.pushState).not.toHaveBeenCalled();
      expect(history.replaceState).toHaveBeenCalledExactlyOnceWith(
        undefined,
        '',
        expect.objectContaining({
          search: expect.stringContaining(f.next.threadId),
        }),
      );
    },
  );

  it('reconfirms the displayed root when a new layout interrupts the return on the same mux', async () => {
    const f = fixture();
    const opening = f.brand();
    f.openings[0]!(Response.json(f.result()));
    await opening;
    f.focus(f.next);
    const stop = new AbortController();
    const restoring = expect(
      f.open(f.first, stop.signal, false),
    ).rejects.toMatchObject({ name: 'AbortError' });
    stop.abort();
    f.workbench.onSelectionRetained!(f.next, location.href);
    await vi.waitFor(() =>
      expect(f.pending.map(({ threadId }) => threadId)).toEqual([
        f.first.threadId,
        f.next.threadId,
      ]),
    );
    await restoring;
    expect(history.replaceState).not.toHaveBeenCalled();
    f.pending[1]!.acknowledge();
    f.pending[0]!.acknowledge();
    await vi.waitFor(() => expect(history.replaceState).toHaveBeenCalledOnce());
    expect(f.workbench.isHostSelectionCurrent?.(f.next)).toBe(true);
    expect(history.pushState).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'preserves the ordinary push on BrandMedia reconnect unless the address moves (%s changed)',
    async (changed) => {
      const f = fixture();
      const previous = f.workbench.brandMediaReadAuthority!();
      const expectedHref = location.href;
      const original = expect(f.commit(f.next)).rejects.toMatchObject({
        name: 'AbortError',
      });
      f.socket().close(1006);
      f.workbench.onSelectionRetained!(f.next, expectedHref, previous);
      f.pending[0]!.acknowledge();
      await original;
      expect(f.pending).toHaveLength(1);
      const replacement = f.mux();
      f.publishMux(replacement, crypto.randomUUID());
      await vi.waitFor(() => expect(f.pending).toHaveLength(2));
      const acknowledgement = f.focus(f.next);
      if (changed) location.hash = 'newer-address';
      f.pending[1]!.acknowledge();
      await acknowledgement;
      expect(history.replaceState).not.toHaveBeenCalled();
      if (changed) expect(history.pushState).not.toHaveBeenCalled();
      else expect(history.pushState).toHaveBeenCalledOnce();
    },
  );

  it('uses one status read for an undisclosed exact root and never retries via select', async () => {
    const f = fixture(true, false);
    const plugin = f.brand();
    // The status route initially has no live root despite the H3 receipt.
    f.openings[0]!(Response.json(f.result()));
    await expect(plugin).rejects.toThrow('BrandMedia unavailable');
    expect(
      f.requests.map(({ path }) => path.split('?')[0]?.split('/').at(-1)),
    ).toEqual(['workspace', 'status']);
    expect(f.workbench.isHostSelectionCurrent?.(f.next)).toBe(false);
  });

  it('recognizes a newly projected exact root solely from status, without selecting it again', async () => {
    const f = fixture(true, false);
    const plugin = f.brand();
    f.projectOnStatus([f.first, f.next]);
    f.openings[0]!(Response.json(f.result()));
    const seed = await plugin;
    expect(seed.root).toBe(f.workbench.getDirectory()?.roots[1]?.target);
    expect(
      f.requests.map(({ path }) => path.split('?')[0]?.split('/').at(-1)),
    ).toEqual(['workspace', 'status']);
    expect(history.pushState).not.toHaveBeenCalled();
  });

  it('discards an old peer receipt and starts numbering again on the new peer', async () => {
    const f = fixture();
    const result = f.brand();
    const reads = f.workbench.queryReadAuthority!();
    const peerReads = f.workbench.brandMediaReadAuthority!();
    const stale = expect(result).rejects.toMatchObject({ name: 'AbortError' });
    f.socket().close();
    await vi.waitFor(() => {
      expect(f.requests.some(({ path }) => path.endsWith('/status'))).toBe(
        true,
      );
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.workbench.queryReadAuthority?.()).toBe(reads);
    const replacement = f.mux();
    f.publishMux(f.socket());
    expect(f.openings).toHaveLength(1);
    expect(f.workbench.queryReadAuthority?.()).toBe(reads);
    const connectionId = crypto.randomUUID();
    f.publishMux(replacement, connectionId);
    expect(peerReads.aborted).toBe(true);
    expect(reads.aborted).toBe(false);
    const next = f.brand();
    await vi.waitFor(() => expect(f.openings).toHaveLength(2));
    expect(f.requests.at(-1)?.body.navigation).toEqual({
      connectionId,
      sequence: 1,
    });
    f.openings[1]!(Response.json(f.result()));
    await next;
    f.openings[0]!(new Response(null, { status: 410 }));
    await stale;
    expect(f.workbench.signal.aborted).toBe(false);
    expect(f.workbench.isHostSelectionCurrent?.(f.next)).toBe(true);
  });

  it('fences a late successful bootstrap after exact logout and on late replies behind a newer selection', async () => {
    const f = fixture();
    const old = f.brand();
    const stale = expect(old).rejects.toMatchObject({ name: 'AbortError' });
    const selected = f.open(f.first, new AbortController().signal, false);
    f.pending[0]!.acknowledge();
    await selected;
    f.openings[0]!(Response.json(f.result()));
    await stale;
    expect(f.workbench.isHostSelectionCurrent?.(f.first)).toBe(true);

    const attempted = f.brand();
    expect(f.workbench.confirmLogout!(crypto.randomUUID())).toBe(false);
    expect(f.workbench.confirmLogout!(f.workbench.loginSessionId!)).toBe(true);
    f.openings[1]!(Response.json(f.result()));
    await expect(attempted).rejects.toBeDefined();
    expect(f.workbench.getDirectory()).toBeNull();
    expect(history.pushState).not.toHaveBeenCalled();
  });

  it('honors a renewal response for the current BrandMedia request', async () => {
    const f = fixture();
    const opened = f.brand();
    f.openings[0]!(
      new Response(null, {
        status: 409,
        headers: { 'x-allrice-account-renew': '1' },
      }),
    );
    await expect(opened).rejects.toBeDefined();
    expect(
      f.requests.filter(({ path }) => path.endsWith('/renew')),
    ).toHaveLength(1);
    expect(f.workbench.signal.aborted).toBe(false);
  });
});

function rpcEnvelope(
  method: string,
  rpcId: string,
  args: Record<string, unknown> = {},
) {
  return JSON.stringify({
    type: 'client-request',
    method,
    rpcId,
    payload: { args },
  });
}

it.each([false, true])(
  'records model acknowledgements across navigation (hidden: %s)',
  async (hidden) => {
    const f = fixture();
    if (hidden) {
      f.bootstrap.directory.workspace.sessions[0]!.awaitingFirstPrompt = true;
      f.publishMux(f.socket(), f.connectionId, {
        ...f.bootstrap.directory,
        revision: 2,
      });
    }
    const tab = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => tab.get(key) ?? null,
      setItem: (key: string, value: string) => tab.set(key, value),
    });
    const scope = {
      ...f.first,
      employeeVersionId:
        f.bootstrap.directory.workspace.employees[0]!.currentVersion.id,
    };
    const selection = {
      provider: 'openai',
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
    };
    const read = () =>
      readDraftModelSelection(f.workbench.loginSessionId, scope);
    const original = fetch;
    let finishModel!: (value: Response) => void;
    const modelReply = new Promise<Response>((resolve) => {
      finishModel = resolve;
    });
    const rpc = vi.fn((rpcId: string) => {
      if (rpcId === 'model-2') return modelReply;
      return Response.json(
        {
          type: 'server-response',
          rpcId: rpcId === 'wrong-id' ? 'different-request' : rpcId,
          result: { ok: rpcId !== 'rejected', value: { selected: selection } },
        },
        {
          headers: {
            [accountModelSelectionRevisionHeader]:
              rpcId === 'model-1' ? '1' : '3',
          },
        },
      );
    });
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (body.endpoint === 'session/selectModel')
        return rpc(JSON.parse(body.envelope).rpcId);
      return original(url, init);
    });
    const send = (rpcId: string) =>
      f.transport.fetch('api/session/selectModel', {
        method: 'POST',
        body: rpcEnvelope('session/selectModel', rpcId, {
          request: { sessionId: f.first.nativeSessionId, ...selection },
        }),
      });
    try {
      expect((await send('model-1')).status).toBe(200);
      expect(read()).toEqual({ ...selection, revision: 1 });
      const pending = send('model-2');
      await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('model-2'));
      const focus = f.workbench.onSelectionFocused!(f.next);
      await vi.waitFor(() => expect(f.pending).toHaveLength(1));
      if (hidden) f.pending[0]!.acknowledge(f.next.threadId, 3, [f.next]);
      else f.pending[0]!.acknowledge();
      await focus;
      expect(f.workbench.isHostSelectionCurrent!(f.next)).toBe(true);
      finishModel(
        Response.json(
          {
            type: 'server-response',
            rpcId: 'model-2',
            result: { ok: true, value: { selected: selection } },
          },
          { headers: { [accountModelSelectionRevisionHeader]: '2' } },
        ),
      );
      await pending;
      expect(read()).toEqual({ ...selection, revision: 2 });
      const back = f.workbench.onSelectionFocused!(f.first);
      await vi.waitFor(() => expect(f.pending).toHaveLength(2));
      f.pending[1]!.acknowledge(f.first.threadId, 4);
      await back;
      await send('wrong-id');
      await send('rejected');
      await send('model-1');
      expect(read()).toEqual({ ...selection, revision: 2 });
      const invalid = await f.transport.fetch('api/session/selectModel', {
        method: 'POST',
        body: '{',
      });
      expect(invalid.status).toBe(403);
      expect(rpc).toHaveBeenCalledTimes(5);
    } finally {
      f.cancel();
    }
  },
);

it.each(['gpt-5-pro', 'gpt-4.1'] as const)(
  'uses the latest no-effort %s selection when admitting the first prompt',
  async (model) => {
    const f = fixture();
    f.bootstrap.directory.workspace.sessions[0]!.awaitingFirstPrompt = true;
    f.publishMux(f.socket(), f.connectionId, {
      ...f.bootstrap.directory,
      revision: 2,
    });
    const root = f.workbench.getDirectory()!.roots[0]!;
    const requestId = crypto.randomUUID();
    const taskId = crypto.randomUUID();
    const firstSelection = {
      provider: 'openai',
      model: 'gpt-5-pro',
      reasoningEffort: 'high',
    } as const;
    const nativeSelection = { provider: 'openai', model };
    const saved = {
      ...nativeSelection,
      revision: 2,
      reasoningEffort: PLATFORM_MODEL_DEFAULT_EFFORT,
    };
    const original = fetch;
    const admitted = vi.fn();
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (body.endpoint === 'session/selectModel') {
        const { rpcId } = JSON.parse(body.envelope);
        const first = rpcId === 'initial-high';
        return Response.json(
          {
            type: 'server-response',
            rpcId,
            result: {
              ok: true,
              value: { selected: first ? firstSelection : nativeSelection },
            },
          },
          {
            headers: {
              [accountModelSelectionRevisionHeader]: first ? '1' : '2',
            },
          },
        );
      }
      if (body.endpoint === 'session/prompt') {
        if (body.promptReceipt)
          return Response.json({
            type: 'server-response',
            rpcId: 'selected-first-prompt',
            result: { ok: true, value: { accepted: true } },
          });
        admitted(body.draftModel);
        const draft = body.draftModel;
        if (
          draft?.revision !== saved.revision ||
          draft?.provider !== saved.provider ||
          draft?.model !== saved.model ||
          draft?.reasoningEffort !== saved.reasoningEffort
        )
          return Response.json(
            { error: { code: 'ENTRY_PROMPT_NOT_ACCEPTED' } },
            { status: 409 },
          );
        return Response.json({ taskId, requestId }, { status: 202 });
      }
      return original(url, init);
    });
    const select = (rpcId: string, selection: typeof nativeSelection) =>
      f.transport.fetch('api/session/selectModel', {
        method: 'POST',
        body: rpcEnvelope('session/selectModel', rpcId, {
          request: { sessionId: f.first.nativeSessionId, ...selection },
        }),
      });
    try {
      await select('initial-high', firstSelection);
      const reply = await select('native-default', nativeSelection);
      expect((await reply.json()).result.value.selected).toEqual(
        nativeSelection,
      );
      expect(f.workbench.firstPrompt!.begin(root, requestId, '首条消息')).toBe(
        true,
      );
      f.workbench.captureDraftSelection!(root)(requestId);
      const response = await f.transport.fetch('api/session/prompt', {
        method: 'POST',
        body: rpcEnvelope('session/prompt', 'selected-first-prompt', {
          request: {
            sessionId: f.first.nativeSessionId,
            requestId,
            content: [{ type: 'text', text: '首条消息' }],
          },
        }),
      });
      expect(admitted).toHaveBeenCalledExactlyOnceWith(saved);
      expect(await response.json()).toMatchObject({
        result: { ok: true, value: { accepted: true } },
      });
    } finally {
      f.cancel();
    }
  },
);

it('pins a native skill choice until the user explicitly reselects after a catalog change', async () => {
  const f = fixture();
  const original = globalThis.fetch;
  let revision = 'report-v1';
  let includeEvidence = true;
  let reportEnabled = true;
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
    if (!path.endsWith('/rpc')) return original(path, init);
    const body = JSON.parse(String(init.body));
    if (body.endpoint !== 'skills/list') return original(path, init);
    const { rpcId } = JSON.parse(body.envelope);
    return Promise.resolve(
      Response.json({
        type: 'server-response',
        rpcId,
        result: {
          ok: true,
          value: {
            skills: [
              { name: 'office' },
              ...(reportEnabled ? [{ name: 'report' }] : []),
            ],
            ...(includeEvidence && {
              [accountDraftSkillRevisionsKey]: reportEnabled
                ? [{ name: 'report', revision }]
                : [],
            }),
          },
        },
      }),
    );
  });
  const browser = createAccountWorkbenchBrowser(
    {
      ...f.bootstrap,
      directory: {
        ...f.bootstrap.directory,
        workspace: {
          ...f.bootstrap.directory.workspace,
          sessions: f.bootstrap.directory.workspace.sessions.map((row) => ({
            ...row,
            ...(row.id === f.first.threadId && {
              awaitingFirstPrompt: true as const,
            }),
          })),
        },
      },
    },
    f.workbench.loginSessionId!,
    { root: '', bundles: [] },
  );
  const { workbench, profileTransport } = browser;
  const [root, other] = workbench.getDirectory()!.roots;
  const signal = new AbortController().signal;
  const menu = (sessionId: string) =>
    profileTransport.transport.fetch('api/skills/list', {
      method: 'POST',
      body: rpcEnvelope('skills/list', crypto.randomUUID(), {
        request: { sessionId },
      }),
    });
  try {
    const verify = workbench.verifyDraftSkillChoices!;
    expect(workbench.readDraftSkillChoice!(root!, 'report')).toEqual({});
    await expect(verify(root!, [{ name: 'report' }], signal)).resolves.toBe(
      false,
    );
    expect(workbench.readDraftSkillChoice!(root!, 'report')).toEqual({
      revision: 'report-v1',
    });
    expect(workbench.readDraftSkillChoice!(root!, 'office')).toEqual({});
    const reply = await menu(root!.target.nativeSessionId);
    expect((await reply.json()).result.value).toEqual({
      skills: [{ name: 'office' }, { name: 'report' }],
    });
    const first = workbench.readDraftSkillChoice!(root!, 'report');
    expect(first).toEqual({ revision: 'report-v1' });
    expect(workbench.readDraftSkillChoice!(root!, 'office')).toEqual({
      revision: null,
    });
    expect(workbench.readDraftSkillChoice!(other!, 'report')).toBeUndefined();
    expect(workbench.readDraftSkillChoice!(root!, 'settings')).toBeUndefined();

    reportEnabled = false;
    await expect(
      workbench.readNativeSkillChoice!(root!, 'office', signal),
    ).resolves.toEqual({ revision: null });
    await expect(
      workbench.readNativeSkillChoice!(root!, 'report', signal),
    ).resolves.toBeNull();
    reportEnabled = true;
    revision = 'report-v2';
    expect(workbench.readDraftSkillChoice!(root!, 'report')).toEqual(first);
    await expect(
      workbench.readNativeSkillChoice!(root!, 'report', signal),
    ).resolves.toEqual({ revision: 'report-v2' });
    expect(workbench.readDraftSkillChoice!(root!, 'report')).toEqual(first);
    await expect(
      verify(root!, [{ name: 'report', ...first }], signal),
    ).resolves.toBe(false);
    const reselected = workbench.readDraftSkillChoice!(root!, 'report');
    expect(reselected).toEqual({ revision: 'report-v2' });
    await expect(
      verify(root!, [{ name: 'report', ...reselected }], signal),
    ).resolves.toBe(true);

    includeEvidence = false;
    await menu(root!.target.nativeSessionId);
    const unconfirmed = workbench.readDraftSkillChoice!(root!, 'report');
    expect(unconfirmed).toEqual({ revision: undefined });
    includeEvidence = true;
    await expect(
      verify(root!, [{ name: 'report', ...unconfirmed }], signal),
    ).resolves.toBe(false);
    expect(workbench.readDraftSkillChoice!(root!, 'report')).toEqual(
      reselected,
    );
  } finally {
    profileTransport.cancel();
    f.cancel();
  }
});

describe('startup read-only RPC deduplication and post-nav client timing', () => {
  function serverOk(
    rpcId: string,
    value: unknown,
    extra?: Record<string, unknown>,
  ) {
    return Response.json({
      type: 'server-response',
      rpcId,
      result: { ok: true, value },
      ...extra,
    });
  }

  it('coalesces concurrent in-flight and short-window pairs for settings/describe, models/catalog, and schedule/catalog with per-caller rpcId rewriting', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const pendingUpstream: {
      endpoint: string;
      rpcId: string;
      args: Record<string, unknown>;
      resolve: (reply: Response) => void;
    }[] = [];
    const upstream = vi.fn(
      (_path: string, init: RequestInit) =>
        new Promise<Response>((resolve) => {
          const body = JSON.parse(String(init.body));
          const env = JSON.parse(body.envelope);
          pendingUpstream.push({
            endpoint: body.endpoint,
            rpcId: env.rpcId,
            args: env.payload.args,
            resolve,
          });
        }),
    );
    vi.stubGlobal('fetch', upstream);

    // 1. settings/describe concurrent pair with reordered identical args keys
    const s1 = f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'settings-1', { b: 2, a: 1 }),
    });
    const s2 = f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'settings-2', { a: 1, b: 2 }),
    });
    await vi.waitFor(() => expect(pendingUpstream).toHaveLength(1));
    expect(upstream).toHaveBeenCalledTimes(1);
    pendingUpstream[0]!.resolve(
      serverOk('settings-1', { namespaces: [{ ns: 'ui-theme', value: {} }] }),
    );
    const [rS1, rS2] = await Promise.all([s1, s2]);
    expect(rS1.status).toBe(200);
    expect(rS2.status).toBe(200);
    expect(await rS1.json()).toEqual({
      type: 'server-response',
      rpcId: 'settings-1',
      result: {
        ok: true,
        value: { namespaces: [{ ns: 'ui-theme', value: {} }] },
      },
    });
    expect(await rS2.json()).toEqual({
      type: 'server-response',
      rpcId: 'settings-2',
      result: {
        ok: true,
        value: { namespaces: [{ ns: 'ui-theme', value: {} }] },
      },
    });

    // Short-window sequential hit (< 1_500 ms) reuses cached response with its own rpcId.
    const s3 = await f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'settings-3', { a: 1, b: 2 }),
    });
    expect(upstream).toHaveBeenCalledTimes(1);
    expect((await s3.json()).rpcId).toBe('settings-3');

    // After short window expires (>= 1_500 ms), call goes upstream fresh.
    await vi.advanceTimersByTimeAsync(1_500);
    const s4 = f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'settings-4', { a: 1, b: 2 }),
    });
    await vi.waitFor(() => expect(pendingUpstream).toHaveLength(2));
    pendingUpstream[1]!.resolve(serverOk('settings-4', { namespaces: [] }));
    expect((await (await s4).json()).rpcId).toBe('settings-4');

    // 2. models/catalog concurrent pair on same focused hostRoot
    const m1 = f.transport.fetch('api/models/catalog', {
      method: 'POST',
      body: rpcEnvelope('models/catalog', 'model-1', {}),
    });
    const m2 = f.transport.fetch('api/models/catalog', {
      method: 'POST',
      body: rpcEnvelope('models/catalog', 'model-2', {}),
    });
    await vi.waitFor(() => expect(pendingUpstream).toHaveLength(3));
    expect(pendingUpstream[2]!.endpoint).toBe('models/catalog');
    pendingUpstream[2]!.resolve(serverOk('model-1', { models: ['m1'] }));
    const [rM1, rM2] = await Promise.all([m1, m2]);
    expect(await rM1.json()).toMatchObject({
      rpcId: 'model-1',
      result: { ok: true, value: { models: ['m1'] } },
    });
    expect(await rM2.json()).toMatchObject({
      rpcId: 'model-2',
      result: { ok: true, value: { models: ['m1'] } },
    });

    // 3. schedule/catalog concurrent pair preserves publishScheduleDirectory
    const scheduleDir = {
      employees: [
        {
          id: crypto.randomUUID(),
          workspaceId: f.first.workspaceId,
          name: '策划',
          available: true,
        },
      ],
      tasks: [],
    };
    const c1 = f.transport.fetch('api/schedule/catalog', {
      method: 'POST',
      body: rpcEnvelope('schedule/catalog', 'sched-1', {}),
    });
    const c2 = f.transport.fetch('api/schedule/catalog', {
      method: 'POST',
      body: rpcEnvelope('schedule/catalog', 'sched-2', {}),
    });
    await vi.waitFor(() => expect(pendingUpstream).toHaveLength(4));
    pendingUpstream[3]!.resolve(
      serverOk('sched-1', [], { scheduleDirectory: scheduleDir }),
    );
    const [rC1, rC2] = await Promise.all([c1, c2]);
    expect(await rC1.json()).toEqual({
      type: 'server-response',
      rpcId: 'sched-1',
      result: { ok: true, value: [] },
    });
    expect(await rC2.json()).toEqual({
      type: 'server-response',
      rpcId: 'sched-2',
      result: { ok: true, value: [] },
    });
    expect(getScheduleDirectory()).toEqual(scheduleDir);
  });

  it('never merges requests with different parameters (locale / includeUnopened) or different instances, and never caches write RPCs', async () => {
    const f1 = fixture();
    const calls: {
      endpoint: string;
      args: Record<string, unknown>;
      rpcId: string;
    }[] = [];
    vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const env = JSON.parse(body.envelope);
      calls.push({
        endpoint: body.endpoint,
        args: env.payload.args,
        rpcId: env.rpcId,
      });
      if (body.endpoint === 'schedule/catalog')
        return serverOk(env.rpcId, [], {
          scheduleDirectory: { employees: [], tasks: [] },
        });
      return serverOk(env.rpcId, { echo: env.payload.args });
    });

    // Different locale params must NOT merge.
    const [zh, en] = await Promise.all([
      f1.transport.fetch('api/settings/describe', {
        method: 'POST',
        body: rpcEnvelope('settings/describe', 'r-zh', { locale: 'zh-CN' }),
      }),
      f1.transport.fetch('api/settings/describe', {
        method: 'POST',
        body: rpcEnvelope('settings/describe', 'r-en', { locale: 'en-US' }),
      }),
    ]);
    expect(calls).toHaveLength(2);
    expect((await zh.json()).result.value.echo).toEqual({ locale: 'zh-CN' });
    expect((await en.json()).result.value.echo).toEqual({ locale: 'en-US' });

    // schedule/catalog without vs with schedule manager (includeUnopened) must NOT merge.
    const baseSched = await f1.transport.fetch('api/schedule/catalog', {
      method: 'POST',
      body: rpcEnvelope('schedule/catalog', 'sc-1', {}),
    });
    expect((await baseSched.json()).rpcId).toBe('sc-1');
    const stopManager = registerScheduleManager();
    try {
      const mgrSched = await f1.transport.fetch('api/schedule/catalog', {
        method: 'POST',
        body: rpcEnvelope('schedule/catalog', 'sc-2', {}),
      });
      expect((await mgrSched.json()).rpcId).toBe('sc-2');
      expect(calls.at(-1)?.args).toEqual({ includeUnopened: true });
    } finally {
      stopManager();
    }
    expect(calls).toHaveLength(4);

    // Write RPC (settings/mutate) is never cached and immediately invalidates read cache.
    await f1.transport.fetch('api/settings/mutate', {
      method: 'POST',
      body: rpcEnvelope('settings/mutate', 'mut-1', { ns: 'ui-theme' }),
    });
    await f1.transport.fetch('api/settings/mutate', {
      method: 'POST',
      body: rpcEnvelope('settings/mutate', 'mut-2', { ns: 'ui-theme' }),
    });
    expect(calls).toHaveLength(6);

    // Next settings/describe with previously seen locale must hit upstream fresh after mutation.
    await f1.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'r-zh-2', { locale: 'zh-CN' }),
    });
    expect(calls).toHaveLength(7);

    // session/prompt and session/create are never cached.
    await f1.transport.fetch('api/session/prompt', {
      method: 'POST',
      body: rpcEnvelope('session/prompt', 'p-1', {
        request: { sessionId: f1.first.nativeSessionId },
      }),
    });
    await f1.transport.fetch('api/session/prompt', {
      method: 'POST',
      body: rpcEnvelope('session/prompt', 'p-2', {
        request: { sessionId: f1.first.nativeSessionId },
      }),
    });
    expect(calls).toHaveLength(9);

    // Separate browser instance (distinct tenant/user/login) has zero shared cache state.
    const f2 = fixture();
    const f2Calls: string[] = [];
    vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const env = JSON.parse(body.envelope);
      f2Calls.push(env.rpcId);
      return serverOk(env.rpcId, { isolated: true });
    });
    const resF2 = await f2.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'f2-r1', { locale: 'zh-CN' }),
    });
    expect(f2Calls).toEqual(['f2-r1']);
    expect((await resF2.json()).result.value).toEqual({ isolated: true });
  });

  it('never caches 401/403/404/error/ok:false responses and evicts immediately on root switch, reconnect, or logout', async () => {
    const f = fixture();
    const selectPending = f.pending;
    let modelReplies = 0;
    let settingsMode: 'ok' | '403' | '404' | 'ok-false' | '401' = 'ok';
    let settingsCalls = 0;
    const baseFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      if (!path.endsWith('/rpc')) return baseFetch(path, init);
      const body = JSON.parse(String(init.body));
      const env = JSON.parse(body.envelope);
      if (body.endpoint === 'models/catalog') {
        modelReplies++;
        return serverOk(env.rpcId, { generation: modelReplies });
      }
      if (body.endpoint === 'settings/describe') {
        settingsCalls++;
        if (settingsMode === '403') return new Response(null, { status: 403 });
        if (settingsMode === '404') return new Response(null, { status: 404 });
        if (settingsMode === '401') return new Response(null, { status: 401 });
        if (settingsMode === 'ok-false') {
          return Response.json({
            type: 'server-response',
            rpcId: env.rpcId,
            result: { ok: false, error: { code: 'gateway/internal' } },
          });
        }
        return serverOk(env.rpcId, { call: settingsCalls });
      }
      return baseFetch(path, init);
    });

    // Warm modelCatalog on first root, then switch root to next -> MUST evict and re-fetch!
    const mFirst = await f.transport.fetch('api/models/catalog', {
      method: 'POST',
      body: rpcEnvelope('models/catalog', 'mc-1', {}),
    });
    expect((await mFirst.json()).result.value).toEqual({ generation: 1 });
    const switching = f.commit(f.next);
    selectPending[0]!.acknowledge();
    await switching;
    const mNext = await f.transport.fetch('api/models/catalog', {
      method: 'POST',
      body: rpcEnvelope('models/catalog', 'mc-2', {}),
    });
    expect((await mNext.json()).result.value).toEqual({ generation: 2 });

    // ok: false must not be cached.
    settingsMode = 'ok-false';
    const fail1 = await f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'sd-fail', {}),
    });
    expect((await fail1.json()).result.ok).toBe(false);
    settingsMode = 'ok';
    const okAfterFail = await f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'sd-ok', {}),
    });
    expect((await okAfterFail.json()).result.value).toEqual({ call: 2 });

    // 403 must not be cached AND must evict sibling short-window entries (modelCatalog).
    settingsMode = '403';
    const forbidden = await f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'sd-403', { probe: '403' }),
    });
    expect(forbidden.status).toBe(403);
    const mAfter403 = await f.transport.fetch('api/models/catalog', {
      method: 'POST',
      body: rpcEnvelope('models/catalog', 'mc-3', {}),
    });
    expect((await mAfter403.json()).result.value).toEqual({ generation: 3 });

    // 404 must not be cached.
    settingsMode = '404';
    expect(
      (
        await f.transport.fetch('api/settings/describe', {
          method: 'POST',
          body: rpcEnvelope('settings/describe', 'sd-404', {}),
        })
      ).status,
    ).toBe(404);
    settingsMode = 'ok';
    expect(
      (
        await (
          await f.transport.fetch('api/settings/describe', {
            method: 'POST',
            body: rpcEnvelope('settings/describe', 'sd-ok2', {}),
          })
        ).json()
      ).result.value,
    ).toEqual({ call: 5 });

    // WebSocket close (revalidate) must evict cached startup reads.
    f.socket().close();
    const repl = f.mux();
    f.publishMux(repl);
    const mAfterReconnect = await f.transport.fetch('api/models/catalog', {
      method: 'POST',
      body: rpcEnvelope('models/catalog', 'mc-4', {}),
    });
    expect((await mAfterReconnect.json()).result.value).toEqual({
      generation: 4,
    });

    // 401 cancels session and aborts/evicts.
    settingsMode = '401';
    await expect(
      f.transport.fetch('api/settings/describe', {
        method: 'POST',
        body: rpcEnvelope('settings/describe', 'sd-401', { probe: '401' }),
      }),
    ).rejects.toBeDefined();
    expect(f.workbench.signal.reason).toBe('sign-in');
  });

  it('isolates per-caller aborts during in-flight dedupe and aborts upstream only when all callers cancel', async () => {
    const f = fixture();
    const flights: {
      signal: AbortSignal;
      resolve: (reply: Response) => void;
    }[] = [];
    vi.stubGlobal(
      'fetch',
      (_path: string, init: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const signal = init.signal!;
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
          flights.push({ signal, resolve });
        }),
    );

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'ab-1', {}),
      signal: c1.signal,
    });
    const p2 = f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'ab-2', {}),
      signal: c2.signal,
    });
    await vi.waitFor(() => expect(flights).toHaveLength(1));

    // Caller 1 aborts -> Caller 1 rejects, upstream stays alive for Caller 2.
    const abortReason = new DOMException('caller-1-cancelled', 'AbortError');
    c1.abort(abortReason);
    await expect(p1).rejects.toBe(abortReason);
    expect(flights[0]!.signal.aborted).toBe(false);
    flights[0]!.resolve(serverOk('ab-1', { survived: true }));
    expect(await (await p2).json()).toEqual({
      type: 'server-response',
      rpcId: 'ab-2',
      result: { ok: true, value: { survived: true } },
    });

    // When all callers abort, upstream signal must abort immediately and not cache.
    const c3 = new AbortController();
    const c4 = new AbortController();
    const p3 = f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'ab-3', { distinct: 1 }),
      signal: c3.signal,
    });
    const p4 = f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'ab-4', { distinct: 1 }),
      signal: c4.signal,
    });
    await vi.waitFor(() => expect(flights).toHaveLength(2));
    c3.abort(new DOMException('c3', 'AbortError'));
    await expect(p3).rejects.toMatchObject({ name: 'AbortError' });
    expect(flights[1]!.signal.aborted).toBe(false);
    c4.abort(new DOMException('c4', 'AbortError'));
    await expect(p4).rejects.toMatchObject({ name: 'AbortError' });
    expect(flights[1]!.signal.aborted).toBe(true);
  });

  it('emits zero-PII [d-entry.client-timing] sub-phase breakdown across workbench-init, ws-admitted, and composer-editable and disconnects observer cleanly', async () => {
    const timingEvents: Record<string, unknown>[] = [];
    const infoSpy = vi
      .spyOn(console, 'info')
      .mockImplementation((prefix?: unknown, payload?: unknown) => {
        if (
          prefix === '[d-entry.client-timing]' &&
          typeof payload === 'string'
        ) {
          timingEvents.push(JSON.parse(payload) as Record<string, unknown>);
        }
      });

    let observerCallback: (() => void) | undefined;
    let disconnectCalls = 0;
    let hasBootChild = true;
    let hasComposer = false;
    const appElement = {
      get children() {
        return hasBootChild
          ? [{ hasAttribute: (name: string) => name === 'data-dsh-boot' }]
          : [];
      },
      querySelector(selector: string) {
        if (
          hasComposer &&
          selector === '[data-composer-input][contenteditable="true"]'
        ) {
          return { isConnected: true };
        }
        return null;
      },
    };

    try {
      const f = fixture(true, true, false);
      timingEvents.length = 0;

      // Stub navigation + Server-Timing, #app element, and MutationObserver before creating a fresh browser instance.
      const originalGetEntriesByType =
        performance.getEntriesByType?.bind(performance);
      vi.spyOn(performance, 'getEntriesByType').mockImplementation((type) => {
        if (type === 'navigation') {
          return [
            {
              fetchStart: 10,
              requestStart: 20,
              responseStart: 420,
              responseEnd: 430,
              domInteractive: 510,
              domContentLoadedEventEnd: 520,
              serverTiming: [
                { name: 'auth', duration: 8 },
                { name: 'prepare', duration: 35 },
                { name: 'bootstrap', duration: 310 },
                { name: 'assets', duration: 4 },
                { name: 'appearance', duration: 42 },
                { name: 'ssr', duration: 399 },
              ],
            } as unknown as PerformanceEntry,
          ];
        }
        return originalGetEntriesByType ? originalGetEntriesByType(type) : [];
      });
      vi.stubGlobal(
        'document',
        Object.assign(new EventTarget(), {
          cookie: '',
          baseURI: 'https://example.test/',
          body: { children: [], append() {} },
          createElement: () => ({ setAttribute() {}, remove() {} }),
          getElementById: (id: string) => (id === 'app' ? appElement : null),
        }),
      );
      vi.stubGlobal(
        'MutationObserver',
        class {
          constructor(cb: () => void) {
            observerCallback = cb;
          }
          observe() {}
          disconnect() {
            disconnectCalls++;
          }
        },
      );
      vi.stubGlobal('getComputedStyle', () => ({
        display: 'block',
        visibility: 'visible',
      }));

      const organizationId = crypto.randomUUID();
      const viewerId = crypto.randomUUID();
      const workspaceId = crypto.randomUUID();
      const vmId = crypto.randomUUID();
      const employeeInstanceId = crypto.randomUUID();
      const threadId = crypto.randomUUID();
      const accountId = crypto.randomUUID();
      const loginSessionId = crypto.randomUUID();
      const nativeSessionId = 'native-secret-session-id';
      const employeeVersionId = crypto.randomUUID();
      const bootstrap: AccountBootstrap = {
        accountId,
        vmId,
        initial: { workspaceId, employeeInstanceId, threadId },
        profile: {
          manifestSha256: 'b'.repeat(64),
          graph: {
            rev: '1',
            release: { version: '0.2.1-rc.2' },
            entries: [{ id: 'fixture', url: 'plugins/??fixture', rev: '1' }],
            batches: [
              {
                url: 'plugins/??fixture',
                rev: '1',
                phase: 'bootstrap',
                entries: ['fixture'],
              },
            ],
          },
          injections: [{ kind: 'global', name: '__DSH_BOOT__', value: true }],
        },
        directory: {
          revision: 1,
          workspace: {
            organizationId,
            viewerId,
            workspaceId,
            employees: [
              {
                id: employeeInstanceId,
                instanceId: employeeInstanceId,
                employeeId: crypto.randomUUID(),
                isDefault: true,
                currentVersion: {
                  id: employeeVersionId,
                  manifest: { name: '策划' },
                },
                versions: [],
              },
            ],
            sessions: [
              {
                id: threadId,
                title: 'Sensitive User Title',
                ownerId: viewerId,
                employeeAssignmentId: employeeInstanceId,
                employeeVersionId,
                visibility: 'private',
                archivedAt: null,
                updatedAt: '2026-12-10T00:00:00Z',
              },
            ],
          },
          roots: [
            {
              organizationId,
              personId: viewerId,
              workspaceId,
              vmId,
              employeeInstanceId,
              threadId,
              nativeSessionId,
              nativeWorkspaceId: 'native-secret-workspace',
            },
          ],
        },
      };

      let upstreamFetchCount = 0;
      vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
        upstreamFetchCount++;
        const body = JSON.parse(String(init.body));
        const env = JSON.parse(body.envelope);
        return serverOk(env.rpcId, { namespaces: [] });
      });

      const browser = createAccountWorkbenchBrowser(bootstrap, loginSessionId, {
        root: '',
        bundles: [],
      });
      await browser.profileTransport.bootstrap(new AbortController().signal);
      const sock = browser.profileTransport.transport.createWebSocket(
        'wss://example.test/api/remote.mux',
      );
      if (!(sock instanceof WebSocket)) throw Error('Missing browser socket');
      sock.dispatchEvent(new Event('open'));
      sock.dispatchEvent(
        new MessageEvent('message', {
          data:
            accountFramePrefix +
            JSON.stringify({
              type: 'directory',
              directory: bootstrap.directory,
              brandMediaConnectionId: crypto.randomUUID(),
            }),
        }),
      );

      // Fire a duplicate settings/describe pair before composer becomes editable.
      await Promise.all([
        browser.profileTransport.transport.fetch('api/settings/describe', {
          method: 'POST',
          body: rpcEnvelope('settings/describe', 't-1', {}),
        }),
        browser.profileTransport.transport.fetch('api/settings/describe', {
          method: 'POST',
          body: rpcEnvelope('settings/describe', 't-2', {}),
        }),
      ]);
      expect(upstreamFetchCount).toBe(1);

      // While [data-dsh-boot] is still present, composer-editable must NOT fire.
      hasComposer = true;
      observerCallback?.();
      expect(timingEvents.some((e) => e.phase === 'composer-editable')).toBe(
        false,
      );

      // Once [data-dsh-boot] clears and composer is mounted, emit composer-editable and disconnect observer.
      hasBootChild = false;
      observerCallback?.();

      const phases = timingEvents.map((e) => e.phase);
      expect(phases).toEqual([
        'workbench-init',
        'ws-admitted',
        'composer-editable',
      ]);
      expect(disconnectCalls).toBe(1);

      const initEvent = timingEvents[0]!;
      expect(initEvent).toMatchObject({
        flow: 'account-workbench',
        phase: 'workbench-init',
        ssrResponseStartMs: 420,
        ssrResponseEndMs: 430,
        ssrAuthMs: 8,
        ssrPrepareMs: 35,
        ssrBootstrapMs: 310,
        ssrAssetsMs: 4,
        ssrAppearanceMs: 42,
        ssrTotalMs: 399,
      });

      const editableEvent = timingEvents[2]!;
      expect(editableEvent).toMatchObject({
        flow: 'account-workbench',
        phase: 'composer-editable',
        ssrBootstrapMs: 310,
        rpcTotalCalls: 2,
        rpcUpstreamCalls: 1,
        rpcDedupedCalls: 1,
        rpcInFlightDedupedCalls: 1,
        rpcShortWindowHits: 0,
      });
      expect(
        (
          editableEvent.rpcEndpoints as Record<
            string,
            { count: number; deduped: number }
          >
        )['settings/describe'],
      ).toMatchObject({ count: 2, deduped: 1 });

      // Zero PII / secret IDs in serialized timing events.
      const serialized = JSON.stringify(timingEvents);
      for (const forbidden of [
        organizationId,
        viewerId,
        workspaceId,
        vmId,
        employeeInstanceId,
        threadId,
        accountId,
        loginSessionId,
        nativeSessionId,
        'Sensitive User Title',
      ]) {
        expect(serialized).not.toContain(forbidden);
      }

      const observed = new AbortController();
      const postBoot = createAccountWorkbenchTiming(observed.signal);
      try {
        for (const kind of ['switch', 'new'] as const) {
          const attempt = postBoot.onSelectStart(kind);
          attempt.mark('navigation');
          attempt.mark('receipt');
          attempt.mark('directory');
          attempt.finish('committed');
          attempt.finish('cancelled');
        }
        expect(
          timingEvents.filter(({ phase }) => phase === 'selection'),
        ).toEqual(
          ['switch', 'new'].map((kind) =>
            expect.objectContaining({
              kind,
              outcome: 'committed',
              startup: false,
              durationMs: expect.any(Number),
              navigationReadyMs: expect.any(Number),
              hostReceiptMs: expect.any(Number),
              directoryPublishedMs: expect.any(Number),
            }),
          ),
        );
      } finally {
        observed.abort();
      }

      // Clean cancel() disconnects observer when composer never mounts.
      hasBootChild = true;
      hasComposer = false;
      const beforeDisconnect = disconnectCalls;
      const cancelled = createAccountWorkbenchBrowser(
        bootstrap,
        loginSessionId,
        { root: '', bundles: [] },
      );
      cancelled.profileTransport.cancel();
      expect(disconnectCalls).toBe(beforeDisconnect + 1);
      f.cancel();
    } finally {
      infoSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it('restores scheduleDirectory after sibling manager failure, never caches transitional hostRoot=undefined settings, and ignores hidden ancestor composers', async () => {
    // 1. P1-1: schedule/catalog sibling manager failure evicts base schedule/catalog cache so retry restores scheduleDirectory.
    const f = fixture();
    const dirBasic = {
      employees: [
        {
          id: crypto.randomUUID(),
          workspaceId: f.first.workspaceId,
          name: '策划',
          available: true,
        },
      ],
      tasks: [],
    };
    let scheduleUpstream = 0;
    let failManager = false;
    const baseFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      if (!path.endsWith('/rpc')) return baseFetch(path, init);
      const body = JSON.parse(String(init.body));
      const env = JSON.parse(body.envelope);
      if (body.endpoint === 'schedule/catalog') {
        scheduleUpstream++;
        if (env.payload.args.includeUnopened && failManager) {
          return new Response(null, { status: 500 });
        }
        return serverOk(env.rpcId, [], { scheduleDirectory: dirBasic });
      }
      if (body.endpoint === 'settings/describe') {
        return serverOk(env.rpcId, {
          fromEmployee: env.rpcId,
        });
      }
      return baseFetch(path, init);
    });

    const firstSched = await f.transport.fetch('api/schedule/catalog', {
      method: 'POST',
      body: rpcEnvelope('schedule/catalog', 'sc-base-1', {}),
    });
    expect(firstSched.status).toBe(200);
    expect(getScheduleDirectory()).toEqual(dirBasic);
    expect(scheduleUpstream).toBe(1);

    failManager = true;
    const stopMgr = registerScheduleManager();
    try {
      const mgrFail = await f.transport.fetch('api/schedule/catalog', {
        method: 'POST',
        body: rpcEnvelope('schedule/catalog', 'sc-mgr-fail', {}),
      });
      expect(mgrFail.status).toBe(500);
      expect(getScheduleDirectory()).toBeNull();
    } finally {
      stopMgr();
    }
    expect(scheduleUpstream).toBe(2);

    // Immediate retry without manager must NOT serve stale cache without publishing; must re-fetch & restore scheduleDirectory.
    const recoveredSched = await f.transport.fetch('api/schedule/catalog', {
      method: 'POST',
      body: rpcEnvelope('schedule/catalog', 'sc-base-2', {}),
    });
    expect(recoveredSched.status).toBe(200);
    expect(scheduleUpstream).toBe(3);
    expect(getScheduleDirectory()).toEqual(dirBasic);

    // 2. P1-2: settings/describe while hostRoot === undefined during switch must NOT cache under the new selection.
    let settingsHits = 0;
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      if (!path.endsWith('/rpc')) return baseFetch(path, init);
      const body = JSON.parse(String(init.body));
      const env = JSON.parse(body.envelope);
      if (body.endpoint === 'settings/describe') {
        settingsHits++;
        return serverOk(env.rpcId, { hit: settingsHits });
      }
      return baseFetch(path, init);
    });
    const switching = f.commit(f.next);
    // hostRoot is undefined while select(next) is still in-flight!
    const midSwitch1 = await f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'mid-1', {}),
    });
    const midSwitch2 = await f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'mid-2', {}),
    });
    expect((await midSwitch1.json()).result.value).toEqual({ hit: 1 });
    expect((await midSwitch2.json()).result.value).toEqual({ hit: 2 });
    f.pending[0]!.acknowledge();
    await switching;
    const postSwitch = await f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'post-1', {}),
    });
    expect((await postSwitch.json()).result.value).toEqual({ hit: 3 });
    expect(settingsHits).toBe(3);

    // 3. P1-3 & P2-2/P2-3: hidden ancestor / inert composer does not trigger composer-editable;
    //    second visible composer triggers it; prototype Server-Timing token ignored; local 409 does not inflate rpcUpstreamCalls.
    const events: Record<string, unknown>[] = [];
    const infoSpy = vi
      .spyOn(console, 'info')
      .mockImplementation((prefix?: unknown, payload?: unknown) => {
        if (
          prefix === '[d-entry.client-timing]' &&
          typeof payload === 'string'
        ) {
          events.push(JSON.parse(payload) as Record<string, unknown>);
        }
      });
    try {
      let observerCb: (() => void) | undefined;
      let secondVisible = false;
      const hiddenParent = {
        inert: false,
        parentElement: null,
        hasAttribute: () => false,
        __display: 'none',
      };
      const hiddenEditor = {
        inert: false,
        parentElement: hiddenParent,
        hasAttribute: () => false,
        closest: () => null,
        __display: 'block',
      };
      const visibleParent = {
        inert: false,
        parentElement: null,
        hasAttribute: () => false,
        __display: 'block',
      };
      const visibleEditor = {
        inert: false,
        parentElement: visibleParent,
        hasAttribute: () => false,
        closest: () => null,
        __display: 'block',
      };
      const appMock = {
        children: [],
        querySelectorAll(selector: string) {
          if (selector !== '[data-composer-input][contenteditable="true"]')
            return [];
          return secondVisible ? [hiddenEditor, visibleEditor] : [hiddenEditor];
        },
        querySelector() {
          return hiddenEditor;
        },
      };
      vi.spyOn(performance, 'getEntriesByType').mockImplementation((type) => {
        if (type === 'navigation') {
          return [
            {
              responseStart: 100,
              responseEnd: 110,
              serverTiming: [
                { name: 'toString', duration: 999 },
                { name: 'ssr', duration: 95 },
              ],
            } as unknown as PerformanceEntry,
          ];
        }
        return [];
      });
      vi.stubGlobal(
        'document',
        Object.assign(new EventTarget(), {
          cookie: '',
          baseURI: 'https://example.test/',
          body: { children: [], append() {} },
          createElement: () => ({ setAttribute() {}, remove() {} }),
          getElementById: (id: string) => (id === 'app' ? appMock : null),
        }),
      );
      vi.stubGlobal(
        'MutationObserver',
        class {
          constructor(cb: () => void) {
            observerCb = cb;
          }
          observe() {}
          disconnect() {}
        },
      );
      vi.stubGlobal('getComputedStyle', (el: { __display?: string }) => ({
        display: el?.__display ?? 'block',
        visibility: 'visible',
        opacity: '1',
      }));

      const organizationId = crypto.randomUUID();
      const viewerId = crypto.randomUUID();
      const workspaceId = crypto.randomUUID();
      const vmId = crypto.randomUUID();
      const employeeInstanceId = crypto.randomUUID();
      const employeeVersionId = crypto.randomUUID();
      const threadId = crypto.randomUUID();
      const visBootstrap: AccountBootstrap = {
        accountId: crypto.randomUUID(),
        vmId,
        initial: { workspaceId, employeeInstanceId, threadId },
        profile: {
          manifestSha256: 'c'.repeat(64),
          graph: {
            rev: '1',
            release: { version: '0.2.1-rc.2' },
            entries: [{ id: 'fixture', url: 'plugins/??fixture', rev: '1' }],
            batches: [
              {
                url: 'plugins/??fixture',
                rev: '1',
                phase: 'bootstrap',
                entries: ['fixture'],
              },
            ],
          },
          injections: [{ kind: 'global', name: '__DSH_BOOT__', value: true }],
        },
        directory: {
          revision: 1,
          workspace: {
            organizationId,
            viewerId,
            workspaceId,
            employees: [
              {
                id: employeeInstanceId,
                instanceId: employeeInstanceId,
                employeeId: crypto.randomUUID(),
                isDefault: true,
                currentVersion: {
                  id: employeeVersionId,
                  manifest: { name: '策划' },
                },
                versions: [],
              },
            ],
            sessions: [
              {
                id: threadId,
                title: '会话',
                ownerId: viewerId,
                employeeAssignmentId: employeeInstanceId,
                employeeVersionId,
                visibility: 'private',
                archivedAt: null,
                updatedAt: '2026-12-10T00:00:00Z',
              },
            ],
          },
          roots: [
            {
              organizationId,
              personId: viewerId,
              workspaceId,
              vmId,
              employeeInstanceId,
              threadId,
              nativeSessionId: 'native-vis-session',
              nativeWorkspaceId: 'native-vis-workspace',
            },
          ],
        },
      };
      const fVis = createAccountWorkbenchBrowser(
        visBootstrap,
        crypto.randomUUID(),
        { root: '', bundles: [] },
      );
      // Local prompt rejection (wrong sessionId -> 409) must record rpcErrorCalls=1, rpcUpstreamCalls=0.
      const local409 = await fVis.profileTransport.transport.fetch(
        'api/session/prompt',
        {
          method: 'POST',
          body: rpcEnvelope('session/prompt', 'p-wrong', {
            request: { sessionId: 'other-session' },
          }),
        },
      );
      expect(local409.status).toBe(409);

      // Only hiddenEditor is mounted -> composer-editable MUST NOT fire.
      observerCb?.();
      expect(events.some((e) => e.phase === 'composer-editable')).toBe(false);

      // Mount visibleEditor as second match -> composer-editable fires now!
      secondVisible = true;
      observerCb?.();
      const editable = events.find((e) => e.phase === 'composer-editable');
      expect(editable).toBeDefined();
      expect(editable).toMatchObject({
        ssrTotalMs: 95,
        rpcTotalCalls: 1,
        rpcUpstreamCalls: 0,
        rpcErrorCalls: 1,
      });
      expect(Object.hasOwn(editable!, 'toString')).toBe(false);
      fVis.profileTransport.cancel();
    } finally {
      infoSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it('evicts cached and in-flight startup reads on WebSocket $events / modelSelection frames and session title changes (P1-1)', async () => {
    const f = fixture();
    const sock = f.socket();
    const pendingUpstream: {
      endpoint: string;
      rpcId: string;
      resolve: (reply: Response) => void;
    }[] = [];
    let settingsVersion = 0;
    let scheduleVersion = 0;
    let modelVersion = 0;
    let holdUpstream = false;

    const recordsAt = (id: string) => [
      {
        id,
        target: { kind: 'session', sessionId: f.first.nativeSessionId },
        status: 'active',
      },
    ];
    const dirAt = (label: string) => ({
      employees: [
        {
          id: f.first.employeeInstanceId,
          workspaceId: f.first.workspaceId,
          name: label,
          available: true,
        },
      ],
      tasks: recordsAt(label).map(({ id, target: { sessionId } }) => ({
        id,
        sessionId,
        employeeId: f.first.employeeInstanceId,
        threadId: f.first.threadId,
      })),
    });

    vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const env = JSON.parse(body.envelope);
      if (holdUpstream) {
        return new Promise<Response>((resolve) => {
          pendingUpstream.push({
            endpoint: body.endpoint,
            rpcId: env.rpcId,
            resolve,
          });
        });
      }
      if (body.endpoint === 'settings/describe') {
        settingsVersion++;
        return serverOk(env.rpcId, { version: settingsVersion });
      }
      if (body.endpoint === 'schedule/catalog') {
        scheduleVersion++;
        return serverOk(env.rpcId, recordsAt(`sched-${scheduleVersion}`), {
          scheduleDirectory: dirAt(`sched-${scheduleVersion}`),
        });
      }
      if (body.endpoint === 'models/catalog') {
        modelVersion++;
        return serverOk(env.rpcId, { version: modelVersion });
      }
      throw new Error(`Unexpected endpoint: ${body.endpoint}`);
    });

    // 1. Warm the startup reads. A settled model catalog never masks a platform change.
    expect(
      (
        await (
          await f.transport.fetch('api/settings/describe', {
            method: 'POST',
            body: rpcEnvelope('settings/describe', 's-1', {}),
          })
        ).json()
      ).result.value,
    ).toEqual({ version: 1 });
    expect(
      (
        await (
          await f.transport.fetch('api/schedule/catalog', {
            method: 'POST',
            body: rpcEnvelope('schedule/catalog', 'sc-1', {}),
          })
        ).json()
      ).result.value,
    ).toEqual(recordsAt('sched-1'));
    expect(
      (
        await (
          await f.transport.fetch('api/models/catalog', {
            method: 'POST',
            body: rpcEnvelope('models/catalog', 'mc-1', {}),
          })
        ).json()
      ).result.value,
    ).toEqual({ version: 1 });

    // Malformed JSON and session/control baseline containing "modelSelection" must not throw or evict.
    sock.dispatchEvent(
      new MessageEvent('message', {
        data: '{not-valid-json "settings/document-updated" "schedule/changed"',
      }),
    );
    sock.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'item',
          streamId: 'ctrl-1',
          value: {
            type: 'baseline',
            value: {
              projections: {
                [f.first.nativeSessionId]: {
                  values: { modelSelection: { lastUsed: 'm1' } },
                },
              },
            },
          },
        }),
      }),
    );
    expect(
      (
        await (
          await f.transport.fetch('api/models/catalog', {
            method: 'POST',
            body: rpcEnvelope('models/catalog', 'mc-fresh', {}),
          })
        ).json()
      ).result.value,
    ).toEqual({ version: 2 });
    expect(modelVersion).toBe(2);

    // 2. Simulate DSH $on listeners attached AFTER createWebSocket firing synchronously on the same WS message.
    let refetchPromise: Promise<Response> | undefined;
    const onDshMessage = (event: Event) => {
      const raw = (event as MessageEvent).data;
      if (typeof raw !== 'string') return;
      const msg = JSON.parse(raw) as {
        type?: string;
        value?: { type?: string; event?: string; key?: string };
      };
      if (
        msg.type === 'item' &&
        msg.value?.type === 'emit' &&
        msg.value.event === 'settings/document-updated'
      ) {
        refetchPromise = f.transport.fetch('api/settings/describe', {
          method: 'POST',
          body: rpcEnvelope('settings/describe', 's-on-event', {}),
        });
      } else if (
        msg.type === 'item' &&
        msg.value?.type === 'emit' &&
        msg.value.event === 'schedule/changed'
      ) {
        refetchPromise = f.transport.fetch('api/schedule/catalog', {
          method: 'POST',
          body: rpcEnvelope('schedule/catalog', 'sc-on-event', {}),
        });
      }
    };
    sock.addEventListener('message', onDshMessage);
    try {
      // settings/document-updated evicts settings/describe before DSH listener runs; other caches remain intact.
      sock.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'item',
            streamId: 'ev-1',
            value: {
              type: 'emit',
              event: 'settings/document-updated',
              args: ['locale', 2],
            },
          }),
        }),
      );
      expect(refetchPromise).toBeDefined();
      expect((await (await refetchPromise!).json()).result.value).toEqual({
        version: 2,
      });
      expect(settingsVersion).toBe(2);
      // schedule/catalog still cached (not evicted by settings event).
      expect(
        (
          await (
            await f.transport.fetch('api/schedule/catalog', {
              method: 'POST',
              body: rpcEnvelope('schedule/catalog', 'sc-still-cached', {}),
            })
          ).json()
        ).result.value,
      ).toEqual(recordsAt('sched-1'));
      expect(scheduleVersion).toBe(1);

      // schedule/changed evicts schedule/catalog before DSH listener runs.
      refetchPromise = undefined;
      sock.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'item',
            streamId: 'ev-1',
            value: {
              type: 'emit',
              event: 'schedule/changed',
              args: [],
            },
          }),
        }),
      );
      expect(refetchPromise).toBeDefined();
      expect(getScheduleSnapshot()).toBeNull();
      expect((await (await refetchPromise!).json()).result.value).toEqual(
        recordsAt('sched-2'),
      );
      expect(scheduleVersion).toBe(2);
      expect(getScheduleDirectory()?.employees[0]?.name).toBe('sched-2');
    } finally {
      sock.removeEventListener('message', onDshMessage);
    }

    // Model projections and status changes keep later catalog reads current.
    sock.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'item',
          streamId: 'ctrl-1',
          value: {
            type: 'projection',
            sessionId: f.first.nativeSessionId,
            seq: 2,
            changes: [{ key: 'modelSelection', value: { lastUsed: 'm2' } }],
          },
        }),
      }),
    );
    expect(
      (
        await (
          await f.transport.fetch('api/models/catalog', {
            method: 'POST',
            body: rpcEnvelope('models/catalog', 'mc-2', {}),
          })
        ).json()
      ).result.value,
    ).toEqual({ version: 3 });
    expect(modelVersion).toBe(3);

    sock.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'item',
          streamId: 'ev-1',
          value: {
            type: 'emit',
            event: 'api-session/status',
            args: [f.first.nativeSessionId, true],
          },
        }),
      }),
    );
    expect(
      (
        await (
          await f.transport.fetch('api/models/catalog', {
            method: 'POST',
            body: rpcEnvelope('models/catalog', 'mc-3', {}),
          })
        ).json()
      ).result.value,
    ).toEqual({ version: 4 });
    expect(modelVersion).toBe(4);

    // 3. Pre-event in-flight requests completing AFTER the WS event must never coalesce post-event reads or backfill cache.
    holdUpstream = true;
    const preSettings = f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'pre-s', { scope: 'inflight' }),
    });
    const preSchedule = f.transport.fetch('api/schedule/catalog', {
      method: 'POST',
      body: rpcEnvelope('schedule/catalog', 'pre-sc', { scope: 'inflight' }),
    });
    const superseded = expect(preSchedule).rejects.toMatchObject({
      name: 'AbortError',
    });
    const preModel = f.transport.fetch('api/models/catalog', {
      method: 'POST',
      body: rpcEnvelope('models/catalog', 'pre-mc', {
        scope: 'inflight',
      }),
    });
    await vi.waitFor(() => expect(pendingUpstream).toHaveLength(3));

    // Deliver all 3 invalidation frames while pre-event flights are still in flight.
    sock.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'item',
          streamId: 'ev-1',
          value: {
            type: 'emit',
            event: 'settings/document-updated',
            args: ['locale', 3],
          },
        }),
      }),
    );
    sock.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'item',
          streamId: 'ev-1',
          value: {
            type: 'emit',
            event: 'schedule/changed',
            args: [],
          },
        }),
      }),
    );
    sock.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'item',
          streamId: 'ctrl-1',
          value: {
            type: 'projection',
            sessionId: f.first.nativeSessionId,
            seq: 3,
            changes: [{ key: 'modelSelection', value: { lastUsed: 'm3' } }],
          },
        }),
      }),
    );

    // Resolve pre-event flights AFTER the WS events -> must NOT backfill stale values or overwrite scheduleDirectory!
    pendingUpstream[0]!.resolve(serverOk('pre-s', { stale: 'settings' }));
    pendingUpstream[1]!.resolve(
      serverOk('pre-sc', recordsAt('stale-pre-event'), {
        scheduleDirectory: dirAt('stale-pre-event'),
      }),
    );
    pendingUpstream[2]!.resolve(serverOk('pre-mc', { stale: 'model' }));
    await Promise.all([preSettings, superseded, preModel]);
    expect(getScheduleSnapshot()).toBeNull();

    // Subsequent calls MUST go upstream fresh (not hitting stale backfilled cache).
    holdUpstream = false;
    expect(
      (
        await (
          await f.transport.fetch('api/settings/describe', {
            method: 'POST',
            body: rpcEnvelope('settings/describe', 'post-s', {
              scope: 'inflight',
            }),
          })
        ).json()
      ).result.value,
    ).toEqual({ version: 3 });
    expect(
      (
        await (
          await f.transport.fetch('api/schedule/catalog', {
            method: 'POST',
            body: rpcEnvelope('schedule/catalog', 'post-sc', {
              scope: 'inflight',
            }),
          })
        ).json()
      ).result.value,
    ).toEqual(recordsAt('sched-3'));
    expect(
      (
        await (
          await f.transport.fetch('api/models/catalog', {
            method: 'POST',
            body: rpcEnvelope('models/catalog', 'post-mc', {
              scope: 'inflight',
            }),
          })
        ).json()
      ).result.value,
    ).toEqual({ version: 5 });

    // Also test post-event flight starting BEFORE pre-event flight settles: must NOT join pre-event flight,
    // and pre-event completion must NOT erase post-event's fresh cache entry.
    holdUpstream = true;
    pendingUpstream.length = 0;
    const preRace = f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'race-pre', { race: 1 }),
    });
    await vi.waitFor(() => expect(pendingUpstream).toHaveLength(1));
    sock.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'item',
          streamId: 'ev-1',
          value: {
            type: 'emit',
            event: 'settings/document-updated',
            args: ['locale', 4],
          },
        }),
      }),
    );
    const postRace = f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'race-post', { race: 1 }),
    });
    await vi.waitFor(() => expect(pendingUpstream).toHaveLength(2));
    pendingUpstream[1]!.resolve(serverOk('race-post', { fresh: true }));
    expect((await (await postRace).json()).result.value).toEqual({
      fresh: true,
    });
    // Now resolve the pre-event flight with stale/error-like data; fresh cache must remain intact!
    pendingUpstream[0]!.resolve(serverOk('race-pre', { fresh: false }));
    await preRace;
    const afterRace = await f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'race-after', { race: 1 }),
    });
    expect(pendingUpstream).toHaveLength(2);
    expect((await afterRace.json()).result.value).toEqual({ fresh: true });

    // 4. directoryMateriallyChanged detects session.title rename and evicts schedule/catalog cache.
    holdUpstream = false;
    const beforeRename = await f.transport.fetch('api/schedule/catalog', {
      method: 'POST',
      body: rpcEnvelope('schedule/catalog', 'rename-1', {}),
    });
    expect((await beforeRename.json()).result.value).toEqual(
      recordsAt('sched-4'),
    );
    const renamedDirectory = {
      ...f.initialProjection,
      revision: f.initialProjection.revision + 1,
      workspace: {
        ...f.initialProjection.workspace,
        sessions: f.initialProjection.workspace.sessions.map((session, i) =>
          i === 0 ? { ...session, title: '改名后的会话' } : session,
        ),
      },
    };
    f.publishMux(sock, f.connectionId, renamedDirectory);
    const afterRename = await f.transport.fetch('api/schedule/catalog', {
      method: 'POST',
      body: rpcEnvelope('schedule/catalog', 'rename-2', {}),
    });
    expect((await afterRename.json()).result.value).toEqual(
      recordsAt('sched-5'),
    );
  });

  it('prevents concurrent reads during in-flight mutating writes from backfilling stale cache and re-invalidates on write completion (P1-2)', async () => {
    const f = fixture();
    const pendingWrites: { resolve: (reply: Response) => void }[] = [];
    let settingsReadCount = 0;
    let modelReadCount = 0;
    let committedSettingsValue = 'old';

    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      if (path.startsWith('/api/v1/d-entry/account/attachment?')) {
        return new Promise<Response>((resolve) => {
          pendingWrites.push({ resolve });
        });
      }
      const body = JSON.parse(String(init.body));
      const env = JSON.parse(body.envelope);
      if (body.endpoint === 'settings/mutate') {
        return new Promise<Response>((resolve) => {
          pendingWrites.push({
            resolve: (reply) => {
              committedSettingsValue = 'new';
              resolve(reply);
            },
          });
        });
      }
      if (body.endpoint === 'settings/describe') {
        settingsReadCount++;
        return serverOk(env.rpcId, {
          val: committedSettingsValue,
          read: settingsReadCount,
        });
      }
      if (body.endpoint === 'models/catalog') {
        modelReadCount++;
        return serverOk(env.rpcId, {
          val: 'model',
          read: modelReadCount,
        });
      }
      throw new Error(`Unexpected fetch: ${path} ${body.endpoint}`);
    });

    // 1. Non-read-only RPC (settings/mutate) in-flight: concurrent settings/describe returns pre-write value
    //    but MUST NOT backfill the 1,500 ms cache.
    const mutatePromise = f.transport.fetch('api/settings/mutate', {
      method: 'POST',
      body: rpcEnvelope('settings/mutate', 'mut-1', { ns: 'locale' }),
    });
    await vi.waitFor(() => expect(pendingWrites).toHaveLength(1));

    // Concurrent read finishes BEFORE write commits -> gets old value, must NOT populate cache.
    const midRead = await f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'mid-s', {}),
    });
    expect((await midRead.json()).result.value).toEqual({
      val: 'old',
      read: 1,
    });

    // Complete write -> finally decrements inFlightMutatingWrites and re-invalidates.
    pendingWrites[0]!.resolve(serverOk('mut-1', { ok: true }));
    await mutatePromise;

    // Post-write read MUST hit upstream and see the committed new value (not cached old value).
    const postWriteRead = await f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'post-s', {}),
    });
    expect((await postWriteRead.json()).result.value).toEqual({
      val: 'new',
      read: 2,
    });
    // Subsequent read with no write in-flight CAN hit cache normally.
    const cachedAfterWrite = await f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'post-s-2', {}),
    });
    expect((await cachedAfterWrite.json()).result.value).toEqual({
      val: 'new',
      read: 2,
    });
    expect(settingsReadCount).toBe(2);

    // 2. uploadAttachment in-flight blocks cache backfill and re-invalidates in finally.
    committedSettingsValue = 'after-upload';
    const upload = f.uploadAttachment!(
      accountAttachmentUploadPath + '?name=test.txt',
      {
        method: 'POST',
        body: new Blob(['hello']),
      },
    );
    await vi.waitFor(() => expect(pendingWrites).toHaveLength(2));
    const midUploadRead = await f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'mid-up', {}),
    });
    expect((await midUploadRead.json()).result.value).toEqual({
      val: 'after-upload',
      read: 3,
    });
    pendingWrites[1]!.resolve(new Response(null, { status: 200 }));
    await upload;
    const postUploadRead = await f.transport.fetch('api/settings/describe', {
      method: 'POST',
      body: rpcEnvelope('settings/describe', 'post-up', {}),
    });
    expect((await postUploadRead.json()).result.value).toEqual({
      val: 'after-upload',
      read: 4,
    });
  });

  it('prevents cross-key scheduleDirectory regression after manager closes and prevents aborted delayed flights from advancing scheduleRead (P1-3)', async () => {
    const f = fixture();
    const empId = crypto.randomUUID();
    const dirOld = {
      employees: [
        {
          id: empId,
          workspaceId: f.first.workspaceId,
          name: '策划',
          available: true,
        },
      ],
      tasks: [],
    };
    const dirNew = {
      employees: [
        {
          id: empId,
          workspaceId: f.first.workspaceId,
          name: '策划',
          available: true,
        },
      ],
      tasks: [
        {
          id: 'task-new',
          sessionId: f.first.nativeSessionId,
          employeeId: empId,
          threadId: f.first.threadId,
          sessionTitle: '会话',
        },
      ],
    };
    const dirLatestNonManager = {
      employees: [
        {
          id: empId,
          workspaceId: f.first.workspaceId,
          name: '新版本策划',
          available: true,
        },
      ],
      tasks: [
        {
          id: 'task-new',
          sessionId: f.first.nativeSessionId,
          employeeId: empId,
          threadId: f.first.threadId,
          sessionTitle: '会话',
        },
      ],
    };
    const records = [
      {
        id: 'task-new',
        target: { kind: 'session', sessionId: f.first.nativeSessionId },
        status: 'active',
      },
    ];

    let upstreamCalls = 0;
    const pendingCatalog: {
      rpcId: string;
      args: Record<string, unknown>;
      resolve: (reply: Response) => void;
    }[] = [];
    let deferCatalog = false;

    vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const env = JSON.parse(body.envelope);
      upstreamCalls++;
      if (deferCatalog) {
        return new Promise<Response>((resolve) => {
          pendingCatalog.push({
            rpcId: env.rpcId,
            args: env.payload.args,
            resolve,
          });
        });
      }
      if (upstreamCalls === 1) {
        return serverOk(env.rpcId, [], { scheduleDirectory: dirOld });
      }
      if (upstreamCalls === 2) {
        return serverOk(env.rpcId, records, { scheduleDirectory: dirNew });
      }
      return serverOk(env.rpcId, records, {
        scheduleDirectory: dirLatestNonManager,
      });
    });

    // Part 1: non-manager caches dirOld -> manager publishes dirNew -> close manager -> non-manager MUST NOT regress to dirOld!
    let directoryChangeEvents = 0;
    const stopSub = subscribeScheduleDirectory(() => {
      directoryChangeEvents++;
    });
    try {
      await f.transport.fetch('api/schedule/catalog', {
        method: 'POST',
        body: rpcEnvelope('schedule/catalog', 'sc-old', {}),
      });
      expect(getScheduleDirectory()).toEqual(dirOld);
      expect(upstreamCalls).toBe(1);

      const stopManager = registerScheduleManager();
      try {
        await f.transport.fetch('api/schedule/catalog', {
          method: 'POST',
          body: rpcEnvelope('schedule/catalog', 'sc-mgr-1', {}),
        });
        expect(getScheduleDirectory()).toEqual(dirNew);
        const paired = getScheduleSnapshot();
        expect(paired?.catalog).toEqual({ manager: true, records });
        expect(upstreamCalls).toBe(2);

        // Second identical manager call hits cache WITHOUT firing redundant schedule-directory change events.
        const eventsBeforeHit = directoryChangeEvents;
        const mgrCached = await f.transport.fetch('api/schedule/catalog', {
          method: 'POST',
          body: rpcEnvelope('schedule/catalog', 'sc-mgr-2', {}),
        });
        expect((await mgrCached.json()).rpcId).toBe('sc-mgr-2');
        expect(upstreamCalls).toBe(2);
        expect(directoryChangeEvents).toBe(eventsBeforeHit);
        expect(getScheduleSnapshot()).toBe(paired);
      } finally {
        stopManager();
      }

      // Close manager and call non-manager within 1,500 ms -> old non-manager cache must have been evicted!
      const afterClose = await f.transport.fetch('api/schedule/catalog', {
        method: 'POST',
        body: rpcEnvelope('schedule/catalog', 'sc-after-close', {}),
      });
      expect((await afterClose.json()).result.value).toEqual(records);
      expect(upstreamCalls).toBe(3);
      expect(getScheduleDirectory()).toEqual(dirLatestNonManager);
      expect(getScheduleSnapshot()?.catalog?.manager).toBe(false);

      // Part 2: Aborted delayed flight MUST NOT advance scheduleRead and suppress an earlier valid in-flight read!
      deferCatalog = true;
      const legitPromise = f.transport.fetch('api/schedule/catalog', {
        method: 'POST',
        body: rpcEnvelope('schedule/catalog', 'sc-legit', { page: 1 }),
      });
      await vi.waitFor(() => expect(pendingCatalog).toHaveLength(1));

      // Launch a distinct schedule/catalog flight and abort it synchronously BEFORE its delayed microtask runs.
      const abortedController = new AbortController();
      const abortedPromise = f.transport.fetch('api/schedule/catalog', {
        method: 'POST',
        body: rpcEnvelope('schedule/catalog', 'sc-aborted', { page: 2 }),
        signal: abortedController.signal,
      });
      abortedController.abort(
        new DOMException('cancelled-early', 'AbortError'),
      );
      await expect(abortedPromise).rejects.toMatchObject({
        name: 'AbortError',
      });
      // No upstream call should have been started for the aborted flight.
      expect(pendingCatalog).toHaveLength(1);

      const dirLegit = {
        employees: [
          {
            id: empId,
            workspaceId: f.first.workspaceId,
            name: '策划-legit',
            available: true,
          },
        ],
        tasks: [],
      };
      pendingCatalog[0]!.resolve(
        serverOk('sc-legit', [], { scheduleDirectory: dirLegit }),
      );
      await legitPromise;
      // Earlier legitimate flight must still be latest and publish dirLegit!
      expect(getScheduleDirectory()).toEqual(dirLegit);
    } finally {
      stopSub();
    }
  });

  it.each([
    'update',
    'delete',
    'rejected update',
    'employee version',
    'read denied',
    'employee access',
    'workspace access',
    'native schedule grant withdrawal',
  ] as const)(
    'invalidates a warm schedule pair before delivering a superseded reply on %s',
    async (event) => {
      const f = fixture();
      const sock = f.socket();
      let replyToRead: ((response: Response) => void) | undefined;
      let replyToWrite: ((response: Response) => void) | undefined;
      const directory = {
        employees: [
          {
            id: f.first.employeeInstanceId,
            workspaceId: f.first.workspaceId,
            name: '策划',
            available: true,
          },
        ],
        tasks: [
          {
            id: 'fixture-task',
            sessionId: f.first.nativeSessionId,
            employeeId: f.first.employeeInstanceId,
          },
        ],
      };
      const records = [
        {
          id: 'fixture-task',
          target: { kind: 'session', sessionId: f.first.nativeSessionId },
          status: 'active',
        },
      ];
      vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
        const { endpoint, envelope } = JSON.parse(String(init.body));
        const { rpcId } = JSON.parse(envelope);
        if (endpoint === 'schedule/edit') {
          return new Promise<Response>((resolve) => (replyToWrite = resolve));
        }
        if (rpcId === 'late') {
          return new Promise<Response>((resolve) => (replyToRead = resolve));
        }
        if (rpcId === 'denied') return new Response(null, { status: 403 });
        return serverOk(rpcId, records, { scheduleDirectory: directory });
      });
      const read = (id: string, args = {}) =>
        f.transport.fetch('api/schedule/catalog', {
          method: 'POST',
          body: rpcEnvelope('schedule/catalog', id, args),
        });
      const access = createWorkbenchQueryDocument(
        {
          documentGeneration: crypto.randomUUID(),
          organizationId: f.first.organizationId,
          personId: f.first.personId,
        },
        f.workbench.signal,
      );
      const unbind = f.workbench.bindScheduleAccess!(access);
      const nativeGrant = new AbortController();
      if (event === 'native schedule grant withdrawal')
        f.workbench.bindNativeScheduleGrant!(nativeGrant.signal);
      const stop = registerScheduleManager();
      try {
        await read('warm');
        const warm = getScheduleSnapshot();
        expect(warm?.catalog).toEqual({ manager: true, records });
        stop();
        expect(getScheduleSnapshot()).toBe(warm);
        const stopNext = registerScheduleManager();
        try {
          const late = expect(read('late', { page: 1 })).rejects.toMatchObject({
            name: 'AbortError',
          });
          await vi.waitFor(() => expect(replyToRead).toBeTypeOf('function'));
          expect(getScheduleSnapshot()).toBe(warm);
          if (event === 'employee version') {
            const before = f.initialProjection;
            f.publishMux(sock, f.connectionId, {
              ...before,
              revision: before.revision + 1,
              workspace: {
                ...before.workspace,
                employees: before.workspace.employees.map((row) => ({
                  ...row,
                  currentVersion: {
                    ...row.currentVersion,
                    id: crypto.randomUUID(),
                  },
                })),
              },
            });
          } else if (event === 'read denied') {
            expect((await read('denied', { page: 2 })).status).toBe(403);
          } else if (event === 'native schedule grant withdrawal') {
            nativeGrant.abort();
          } else if (
            event === 'employee access' ||
            event === 'workspace access'
          ) {
            access.denyScope(
              event === 'employee access' ? 'employee' : 'workspace',
              {
                workspaceId: f.first.workspaceId,
                employeeInstanceId: f.first.employeeInstanceId,
              },
            );
          } else {
            const write = f.transport.fetch('api/schedule/edit', {
              method: 'POST',
              body: rpcEnvelope('schedule/edit', 'write', {
                request: {
                  id: 'fixture-task',
                  action: event === 'rejected update' ? 'update' : event,
                  expectedUpdatedAt: '2090-01-01T00:00:00.000Z',
                  ...(event !== 'delete' && { patch: { active: false } }),
                },
              }),
            });
            await vi.waitFor(() => expect(replyToWrite).toBeTypeOf('function'));
            expect(getScheduleSnapshot()).toBe(warm);
            replyToWrite!(
              event === 'rejected update'
                ? Response.json({
                    type: 'server-response',
                    rpcId: 'write',
                    result: {
                      ok: false,
                      error: {
                        code: 'schedule/invalid-request',
                        message: 'Rejected',
                        details: {},
                      },
                    },
                  })
                : serverOk('write', {}),
            );
            expect((await write).status).toBe(200);
          }
          const expected = event === 'rejected update' ? warm : null;
          expect(getScheduleSnapshot()).toBe(expected);
          replyToRead!(
            serverOk('late', records, { scheduleDirectory: directory }),
          );
          await late;
          expect(getScheduleSnapshot()).toBe(expected);
          if (event === 'employee access') {
            expect((await read('recheck')).status).toBe(200);
            expect(getScheduleDirectory()).toEqual({
              employees: [],
              tasks: [],
            });
          } else if (event === 'workspace access') {
            expect((await read('recheck')).status).toBe(403);
            expect(getScheduleSnapshot()).toBeNull();
          }
        } finally {
          stopNext();
        }
      } finally {
        stop();
        unbind();
        access.dispose();
      }
    },
  );

  it('fences queued reads, delivery history and a successful edit readback at native schedule grant withdrawal', async () => {
    const f = fixture();
    f.socket();
    const directory = {
      employees: [
        {
          id: f.first.employeeInstanceId,
          workspaceId: f.first.workspaceId,
          name: '策划',
          available: true,
        },
      ],
      tasks: [
        {
          id: 'fixture-task',
          sessionId: f.first.nativeSessionId,
          employeeId: f.first.employeeInstanceId,
        },
      ],
    };
    const records = [
      {
        id: 'fixture-task',
        target: { kind: 'session', sessionId: f.first.nativeSessionId },
        status: 'active',
      },
    ];
    let replyToEdit!: (reply: Response) => void;
    let replyToFresh!: (reply: Response) => void;
    let replyToHistory!: (reply: Response) => void;
    let historySignal: AbortSignal | null | undefined;
    const requests: string[] = [];
    vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
      const { envelope } = JSON.parse(String(init.body));
      const { rpcId } = JSON.parse(envelope);
      requests.push(rpcId);
      if (rpcId === 'edit') {
        return new Promise<Response>((resolve) => (replyToEdit = resolve));
      }
      if (rpcId === 'fresh') {
        return new Promise<Response>((resolve) => (replyToFresh = resolve));
      }
      if (rpcId === 'history') {
        historySignal = init.signal;
        return new Promise<Response>((resolve) => (replyToHistory = resolve));
      }
      return serverOk(rpcId, records, { scheduleDirectory: directory });
    });
    const read = (id: string, args = {}) =>
      f.transport.fetch('api/schedule/catalog', {
        method: 'POST',
        body: rpcEnvelope('schedule/catalog', id, args),
      });
    const readHistory = (id: string) =>
      f.transport.fetch('api/schedule/history', {
        method: 'POST',
        body: rpcEnvelope('schedule/history', id, {
          request: { id: 'fixture-task', limit: 10 },
        }),
      });
    const bindGrant = () => {
      const grant = new AbortController();
      f.workbench.bindNativeScheduleGrant!(grant.signal);
      return grant;
    };
    const stopManager = registerScheduleManager();
    try {
      const initial = bindGrant();
      await read('warm');
      expect(getScheduleSnapshot()?.catalog?.records).toEqual(records);
      const queued = expect(read('queued', { page: 1 })).rejects.toMatchObject({
        name: 'AbortError',
      });
      initial.abort();
      await queued;
      expect(requests).toEqual(['warm']);
      expect(getScheduleSnapshot()).toBeNull();

      const editing = bindGrant();
      await read('before-edit');
      expect(getScheduleSnapshot()?.catalog?.records).toEqual(records);
      const history = readHistory('history');
      // Delay the transport independently of its signal so the caller also
      // has to reject a response that arrives under a later grant.
      const oldHistory = history.catch((error: unknown) => error);
      const write = f.transport.fetch('api/schedule/edit', {
        method: 'POST',
        body: rpcEnvelope('schedule/edit', 'edit', {
          request: {
            id: 'fixture-task',
            action: 'delete',
            expectedUpdatedAt: '2090-01-01T00:00:00.000Z',
          },
        }),
      });
      await vi.waitFor(() => {
        expect(replyToHistory).toBeTypeOf('function');
        expect(replyToEdit).toBeTypeOf('function');
      });
      editing.abort();
      replyToEdit(serverOk('edit', { id: 'fixture-task', deleted: true }));
      expect((await (await write).json()).result).toEqual({
        ok: true,
        value: { id: 'fixture-task', deleted: true },
      });
      expect((await read('readback')).status).toBe(403);
      expect((await readHistory('revoked')).status).toBe(403);
      expect(requests).toEqual(['warm', 'before-edit', 'history', 'edit']);
      expect(getScheduleSnapshot()).toBeNull();

      bindGrant();
      const fresh = read('fresh');
      await vi.waitFor(() => expect(replyToFresh).toBeTypeOf('function'));
      expect(getScheduleSnapshot()).toBeNull();
      replyToFresh(
        serverOk('fresh', [], {
          scheduleDirectory: { ...directory, tasks: [] },
        }),
      );
      expect((await fresh).ok).toBe(true);
      expect(getScheduleSnapshot()?.catalog).toEqual({
        manager: true,
        records: [],
      });
      replyToHistory(
        serverOk('history', {
          id: 'fixture-task',
          records: [
            {
              messageId: 'old-delivery',
              targetSessionId: f.first.nativeSessionId,
              scheduledAt: '2090-01-01T00:00:00.000Z',
              deliveredAt: '2090-01-01T00:00:00.000Z',
              prompt: '旧授权下保存的任务指令',
            },
          ],
          earlierRecordsUnavailable: false,
          earlierRecordsPruned: false,
          retention: { days: 30, records: 100 },
        }),
      );
      expect(await oldHistory).toMatchObject({ name: 'AbortError' });
      expect(historySignal?.aborted).toBe(true);
      expect(requests).toEqual([
        'warm',
        'before-edit',
        'history',
        'edit',
        'fresh',
      ]);
    } finally {
      stopManager();
    }
  });

  it('auto-disconnects composer MutationObserver after 60s timeout, guards onExecEnd re-entrancy, and classifies locally aborted secondary dedupe callers as local-error (P2-2 & P2-3)', async () => {
    vi.useFakeTimers();
    const timingEvents: Record<string, unknown>[] = [];
    const infoSpy = vi
      .spyOn(console, 'info')
      .mockImplementation((prefix?: unknown, payload?: unknown) => {
        if (
          prefix === '[d-entry.client-timing]' &&
          typeof payload === 'string'
        ) {
          timingEvents.push(JSON.parse(payload) as Record<string, unknown>);
        }
      });

    try {
      // 1. P2-2: 60s observer bounded timeout + onExecEnd re-entrancy guard.
      let nowMs = 100;
      vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
      let disconnectCalls = 0;
      let observerCb: (() => void) | undefined;
      let composerReady = false;
      const appMock = {
        children: [],
        querySelectorAll(selector: string) {
          if (
            composerReady &&
            selector === '[data-composer-input][contenteditable="true"]'
          ) {
            return [
              {
                inert: false,
                parentElement: null,
                hasAttribute: () => false,
                closest: () => null,
              },
            ];
          }
          return [];
        },
        querySelector() {
          return null;
        },
      };
      vi.stubGlobal(
        'document',
        Object.assign(new EventTarget(), {
          cookie: '',
          baseURI: 'https://example.test/',
          body: { children: [], append() {} },
          createElement: () => ({ setAttribute() {}, remove() {} }),
          getElementById: (id: string) => (id === 'app' ? appMock : null),
        }),
      );
      vi.stubGlobal(
        'MutationObserver',
        class {
          constructor(cb: () => void) {
            observerCb = cb;
          }
          observe() {}
          disconnect() {
            disconnectCalls++;
          }
        },
      );
      vi.stubGlobal('getComputedStyle', () => ({
        display: 'block',
        visibility: 'visible',
        opacity: '1',
      }));

      // Page that never mounts composer -> observer auto-stops at 60_000 ms.
      const timeoutOwner = new AbortController();
      createAccountWorkbenchTiming(timeoutOwner.signal);
      expect(disconnectCalls).toBe(0);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(disconnectCalls).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(disconnectCalls).toBe(1);
      timeoutOwner.abort();
      expect(disconnectCalls).toBe(1);

      // onExecEnd() called twice must not double-count bundleExecMs or move lastBundleEndMs.
      timingEvents.length = 0;
      const execOwner = new AbortController();
      const tracker = createAccountWorkbenchTiming(execOwner.signal);
      nowMs = 200;
      const bundle = tracker.onBundleStart(true);
      nowMs = 240;
      bundle.onDownloadEnd();
      nowMs = 270;
      bundle.onExecEnd();
      nowMs = 500;
      bundle.onExecEnd(); // duplicate call must be ignored
      composerReady = true;
      observerCb?.();
      const execEditable = timingEvents.find(
        (e) => e.phase === 'composer-editable',
      );
      expect(execEditable).toMatchObject({
        bundleDownloadMs: 40,
        bundleExecMs: 30,
        lastBundleEndMs: 270,
      });
      execOwner.abort();

      // 2. P2-3: Secondary caller joining an in-flight RPC and locally aborting must be recorded
      //    as local-error, NOT deduped-error / rpcDedupedCalls / rpcInFlightDedupedCalls.
      timingEvents.length = 0;
      composerReady = false;
      const organizationId = crypto.randomUUID();
      const viewerId = crypto.randomUUID();
      const workspaceId = crypto.randomUUID();
      const vmId = crypto.randomUUID();
      const employeeInstanceId = crypto.randomUUID();
      const employeeVersionId = crypto.randomUUID();
      const threadId = crypto.randomUUID();
      const bootstrap: AccountBootstrap = {
        accountId: crypto.randomUUID(),
        vmId,
        initial: { workspaceId, employeeInstanceId, threadId },
        profile: {
          manifestSha256: 'd'.repeat(64),
          graph: {
            rev: '1',
            release: { version: '0.2.1-rc.2' },
            entries: [{ id: 'fixture', url: 'plugins/??fixture', rev: '1' }],
            batches: [
              {
                url: 'plugins/??fixture',
                rev: '1',
                phase: 'bootstrap',
                entries: ['fixture'],
              },
            ],
          },
          injections: [{ kind: 'global', name: '__DSH_BOOT__', value: true }],
        },
        directory: {
          revision: 1,
          workspace: {
            organizationId,
            viewerId,
            workspaceId,
            employees: [
              {
                id: employeeInstanceId,
                instanceId: employeeInstanceId,
                employeeId: crypto.randomUUID(),
                isDefault: true,
                currentVersion: {
                  id: employeeVersionId,
                  manifest: { name: '策划' },
                },
                versions: [],
              },
            ],
            sessions: [
              {
                id: threadId,
                title: '会话',
                ownerId: viewerId,
                employeeAssignmentId: employeeInstanceId,
                employeeVersionId,
                visibility: 'private',
                archivedAt: null,
                updatedAt: '2026-12-10T00:00:00Z',
              },
            ],
          },
          roots: [
            {
              organizationId,
              personId: viewerId,
              workspaceId,
              vmId,
              employeeInstanceId,
              threadId,
              nativeSessionId: 'native-p23',
              nativeWorkspaceId: 'native-ws-p23',
            },
          ],
        },
      };
      const pendingSettings: { resolve: (reply: Response) => void }[] = [];
      vi.stubGlobal(
        'fetch',
        () =>
          new Promise<Response>((resolve) => {
            pendingSettings.push({ resolve });
          }),
      );
      const browser = createAccountWorkbenchBrowser(
        bootstrap,
        crypto.randomUUID(),
        { root: '', bundles: [] },
      );

      const c2 = new AbortController();
      const p1 = browser.profileTransport.transport.fetch(
        'api/settings/describe',
        {
          method: 'POST',
          body: rpcEnvelope('settings/describe', 'p23-1', {}),
        },
      );
      const p2 = browser.profileTransport.transport.fetch(
        'api/settings/describe',
        {
          method: 'POST',
          body: rpcEnvelope('settings/describe', 'p23-2', {}),
          signal: c2.signal,
        },
      );
      await vi.waitFor(() => expect(pendingSettings).toHaveLength(1));

      // Caller 2 locally aborts while Caller 1 stays alive and succeeds.
      c2.abort(new DOMException('caller-2-local-abort', 'AbortError'));
      await expect(p2).rejects.toMatchObject({ name: 'AbortError' });
      pendingSettings[0]!.resolve(serverOk('p23-1', { namespaces: [] }));
      expect((await p1).status).toBe(200);

      composerReady = true;
      observerCb?.();
      const p23Editable = timingEvents.find(
        (e) => e.phase === 'composer-editable',
      );
      expect(p23Editable).toMatchObject({
        rpcTotalCalls: 2,
        rpcUpstreamCalls: 1,
        rpcDedupedCalls: 0,
        rpcInFlightDedupedCalls: 0,
        rpcShortWindowHits: 0,
        rpcErrorCalls: 1,
      });
      expect(
        (
          p23Editable!.rpcEndpoints as Record<
            string,
            { count: number; deduped: number }
          >
        )['settings/describe'],
      ).toMatchObject({ count: 2, deduped: 0 });
      browser.profileTransport.cancel();
    } finally {
      infoSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });
});

describe('cross-window 0ms auth fence (CARBON-REVIEW P0-1 / Mandatory Test #1)', () => {
  it('revokes only the named login on BroadcastChannel and still fences an unscoped epoch', async () => {
    const tab = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      get length() {
        return tab.size;
      },
      key: (index: number) => [...tab.keys()][index] ?? null,
      getItem: (key: string) => tab.get(key) ?? null,
      setItem: (key: string, value: string) => tab.set(key, value),
      removeItem: (key: string) => tab.delete(key),
    });
    const channels = new Map<string, Set<EventTarget & { close(): void }>>();
    class FakeBroadcastChannel extends EventTarget {
      constructor(readonly name: string) {
        super();
        let peers = channels.get(name);
        if (!peers) {
          peers = new Set();
          channels.set(name, peers);
        }
        peers.add(this);
      }
      postMessage(data: unknown) {
        for (const peer of channels.get(this.name) ?? []) {
          if (peer === this) continue;
          peer.dispatchEvent(new MessageEvent('message', { data }));
        }
      }
      close() {
        channels.get(this.name)?.delete(this);
      }
    }

    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
    const windowTarget = new EventTarget();
    vi.stubGlobal('window', windowTarget);

    const a = fixture();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    const readsA = a.workbench.queryReadAuthority!();
    expect(document.visibilityState).toBe('visible');
    expect(a.workbench.signal.aborted).toBe(false);
    expect(readsA.aborted).toBe(false);

    // Sibling Window B logs in while Window A stays completely visible.
    broadcastAuthEpoch(
      'login',
      undefined,
      a.workbench.loginSessionId!.toUpperCase(),
    );
    expect(a.workbench.signal.aborted).toBe(true);
    expect(a.workbench.signal.reason).toBe('sign-in');
    expect(readsA.aborted).toBe(true);

    // An old logout received after another account has opened must leave its
    // workbench and shared attachment bytes intact.
    const b = fixture();
    const c = createAccountWorkbenchBrowser(
      b.bootstrap,
      b.workbench.loginSessionId!,
      {
        root: '',
        bundles: [],
      },
    );
    const newer = fixture();
    const newPointer = {
      ...newer.first,
      id: crypto.randomUUID(),
      loginSessionId: newer.workbench.loginSessionId!,
      unpublished: true,
    };
    const nativeScope =
      accountNativeDraftPrefix +
      newPointer.loginSessionId +
      '/' +
      [
        newPointer.organizationId,
        newPointer.personId,
        newPointer.workspaceId,
        newPointer.employeeInstanceId,
        newPointer.threadId,
        newer.bootstrap.directory.workspace.employees[0]!.currentVersion.id,
      ].join('/') +
      '/';
    const nativeComposer =
      nativeScope + 'dsh.conversation.' + newPointer.threadId;
    const nativeCheckpoint = nativeScope + 'editor-checkpoint';
    tab.set(nativeComposer, JSON.stringify({ draft: '现有输入' }));
    tab.set(nativeCheckpoint, '现有检查点');
    await saveAccountDraftHandoffs(
      [
        {
          pointer: newPointer,
          payload: { files: [new File(['新登录'], 'new.txt')] },
        },
      ],
      () => true,
    );
    const readsC = c.workbench.queryReadAuthority!();
    expect(b.workbench.confirmLogout!(b.workbench.loginSessionId!, true)).toBe(
      true,
    );
    expect(b.workbench.signal.reason).toBe('sign-in');
    expect(c.workbench.signal.aborted).toBe(true);
    expect(c.workbench.signal.reason).toBe('sign-in');
    expect(readsC.aborted).toBe(true);
    await expect(c.draftCleanup()).resolves.toBe(true);
    expect(newer.workbench.signal.aborted).toBe(false);
    // A late successful login can replace the cookie even when its request
    // only knew the old login. Fence the workbench that opened in between.
    const readsNewer = newer.workbench.queryReadAuthority!();
    broadcastAuthEpoch('login', undefined, b.workbench.loginSessionId!);
    expect(newer.workbench.signal.reason).toBe('sign-in');
    expect(readsNewer.aborted).toBe(true);
    await expect(newer.draftCleanup()).resolves.toBe(true);
    const incoming = await consumeAccountDraftHandoff(
      newPointer,
      new AbortController().signal,
    );
    expect(await incoming?.files[0]?.text()).toBe('新登录');
    expect(tab.get(nativeComposer)).toBe(JSON.stringify({ draft: '现有输入' }));
    expect(tab.get(nativeCheckpoint)).toBe('现有检查点');
    newer.cancel();

    // Fallback when BroadcastChannel is unavailable: localStorage `storage` event.
    vi.stubGlobal('BroadcastChannel', undefined);
    const fallbackWin = new EventTarget();
    vi.stubGlobal('window', fallbackWin);
    const d = fixture();
    const readsD = d.workbench.queryReadAuthority!();
    const fallbackPointer = {
      ...d.first,
      id: crypto.randomUUID(),
      loginSessionId: d.workbench.loginSessionId!,
      unpublished: true,
    };
    await saveAccountDraftHandoffs(
      [
        {
          pointer: fallbackPointer,
          payload: { files: [new File(['旧登录'], 'old.txt')] },
        },
      ],
      () => true,
    );
    fallbackWin.dispatchEvent(
      Object.assign(new Event('storage'), {
        key: AUTH_AUTHORITY_STORAGE_KEY,
        newValue: JSON.stringify({
          epoch: 'fallback-epoch-1',
          kind: 'login',
          sourceId: 'other-window',
          at: Date.now(),
        }),
      }),
    );
    expect(d.workbench.signal.aborted).toBe(true);
    expect(d.workbench.signal.reason).toBe('sign-in');
    expect(readsD.aborted).toBe(true);
    await expect(d.draftCleanup()).resolves.toBe(true);
    expect(
      await consumeAccountDraftHandoff(
        fallbackPointer,
        new AbortController().signal,
      ),
    ).toMatchObject({ files: [expect.any(File)] });
    expect(AUTH_AUTHORITY_CHANNEL).toBe('allrice:auth-authority');
  });

  it('triggers a 0ms focus/visibility session check with zero >3s blind window and tears down on 401 or viewer swap', async () => {
    const windowTarget = new EventTarget();
    vi.stubGlobal('window', windowTarget);
    const first = fixture();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      writable: true,
      value: 'visible',
    });
    const readsFirst = first.workbench.queryReadAuthority!();
    const statusCalls: string[] = [];
    vi.stubGlobal('fetch', async (path: string) => {
      statusCalls.push(path);
      return new Response(null, { status: 401 });
    });

    // External cookie swap with no BroadcastChannel: immediate window.focus check (<50ms, no >3s wait).
    windowTarget.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => {
      expect(statusCalls).toEqual(['/api/v1/d-entry/account/status']);
      expect(first.workbench.signal.aborted).toBe(true);
    });
    expect(first.workbench.signal.reason).toBe('sign-in');
    expect(readsFirst.aborted).toBe(true);

    // Quick hidden -> visible switch where server responds with a different viewerId.
    const secondWin = new EventTarget();
    vi.stubGlobal('window', secondWin);
    const second = fixture();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      writable: true,
      value: 'hidden',
    });
    const readsSecond = second.workbench.queryReadAuthority!();
    vi.stubGlobal('fetch', async () =>
      Response.json({
        ...second.initialProjection,
        revision: second.initialProjection.revision + 1,
        workspace: {
          ...second.initialProjection.workspace,
          viewerId: crypto.randomUUID(),
        },
      }),
    );
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      writable: true,
      value: 'visible',
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => {
      expect(second.workbench.signal.aborted).toBe(true);
    });
    expect(second.workbench.signal.reason).toBe('sign-in');
    expect(readsSecond.aborted).toBe(true);
  });

  it.each(['focus', 'visibilitychange'])(
    'rechecks the current login on a new %s after reconnection while an older focus check is pending',
    async (event) => {
      const windowTarget = new EventTarget();
      vi.stubGlobal('window', windowTarget);
      const f = fixture();
      const oldReads = f.workbench.queryReadAuthority!();
      const checks: {
        signal: AbortSignal;
        respond: (reply: Response) => void;
      }[] = [];
      vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
        expect(path).toBe('/api/v1/d-entry/account/status');
        return new Promise<Response>((respond) => {
          checks.push({ signal: init.signal!, respond });
        });
      });

      f.socket().close(1006);
      expect(checks).toHaveLength(1);
      expect(oldReads.aborted).toBe(false);
      windowTarget.dispatchEvent(new Event('focus'));
      expect(checks).toHaveLength(2);

      const replacement = f.mux();
      f.publishMux(replacement, crypto.randomUUID());
      expect(checks[0]!.signal.aborted).toBe(true);
      expect(checks[1]!.signal.aborted).toBe(false);
      const newReads = f.workbench.queryReadAuthority!();
      expect(newReads.aborted).toBe(false);

      Object.defineProperty(document, 'visibilityState', { value: 'visible' });
      (event === 'focus' ? windowTarget : document).dispatchEvent(
        new Event(event),
      );
      expect(checks).toHaveLength(3);
      expect(checks[1]!.signal.aborted).toBe(true);
      expect(checks[2]!.signal.aborted).toBe(false);

      const stale = Response.json(f.initialProjection);
      const readStaleBody = vi.spyOn(stale, 'json');
      checks[1]!.respond(stale);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(readStaleBody).not.toHaveBeenCalled();
      expect(newReads.aborted).toBe(false);

      checks[2]!.respond(new Response(null, { status: 401 }));
      await vi.waitFor(() => expect(f.workbench.signal.aborted).toBe(true));
      expect(f.workbench.signal.reason).toBe('sign-in');
      expect(newReads.aborted).toBe(true);
      checks[0]!.respond(Response.json(f.initialProjection));
      await Promise.resolve();
      expect(f.workbench.queryReadAuthority!().aborted).toBe(true);
    },
  );
});

it('reserves front interaction slots and holds closing streams until Worker reclaim', () => {
  const sent: string[] = [];
  const mux = createAccountMuxSeats((data) => sent.push(data), vi.fn());
  mux.admit();
  const background = new Set<string>();
  for (let i = 0; i < 64; i++) {
    const id = 'stream-' + i;
    const session = i < 60 ? 'session-' + i : undefined;
    if (session) background.add(session);
    mux.open(id, session, id);
    mux.observe(id, 'item');
  }
  expect(mux.seats(background)).toBe(59);
  mux.open('foreground', 'next', 'open-foreground');
  expect(sent).toHaveLength(64);
  mux.forward('stream-0', 'cancel', 'cancel-background');
  mux.observe('stream-1', 'end');
  expect(sent.at(-1)).toBe('cancel-background');
  expect(mux.seats(background)).toBe(58);
  mux.release('stream-0');
  expect(sent.at(-1)).toBe('open-foreground');
  mux.open('terminal', undefined, 'open-terminal');
  mux.forward('terminal', 'item', 'first-terminal-input');
  expect(sent.at(-1)).toBe('open-foreground');
  mux.release('stream-1');
  expect(sent.slice(-2)).toEqual(['open-terminal', 'first-terminal-input']);
});

it('recovers all idle headroom after a burst of opens and counts each live open once', () => {
  const mux = createAccountMuxSeats(vi.fn(), vi.fn());
  const retained = new Set<string>();
  mux.admit();
  for (let i = 0; i < 24; i++) mux.open(`burst-${i}`, undefined, 'open');
  expect(mux.budget(retained)).toMatchObject({
    opening: 24,
    available: 40,
  });
  for (let i = 0; i < 24; i++) {
    mux.observe(`burst-${i}`, 'item');
    mux.observe(`burst-${i}`, 'end');
  }
  expect(mux.budget(retained)).toMatchObject({ closing: 24, available: 40 });
  for (let i = 0; i < 24; i++) mux.release(`burst-${i}`);
  expect(mux.seats(retained)).toBe(63);
});

it('keeps pre-admission cancellations occupied until capability and reclaim arrive', () => {
  const sent: string[] = [];
  const mux = createAccountMuxSeats((frame) => sent.push(frame), vi.fn());
  for (let index = 0; index < 64; index++)
    mux.open(`${index}`, undefined, `${index}`);
  mux.forward('0', 'cancel', 'cancel-0');
  mux.admit();
  mux.open('65', undefined, 'open-65');
  expect(sent).toHaveLength(65);
  expect(sent.at(-1)).toBe('cancel-0');
  mux.release('0');
  expect(sent.at(-1)).toBe('open-65');
});

it('consumes reclaim notices on the reserved native-compatible mux stream', () => {
  const account = fixture();
  const socket = account.socket();
  const downstream = vi.fn();
  socket.addEventListener('message', downstream);
  const budget = () => account.workbench.sessionMuxBudget!.seats(new Set());
  const deliver = (frame: unknown) => {
    const data = JSON.stringify(frame);
    expect(parseRemoteStreamServerMessage(data)).toEqual(frame);
    socket.dispatchEvent(new MessageEvent('message', { data }));
  };
  const control = (value: unknown) =>
    deliver({ type: 'item', streamId: 'allrice-account-mux-seats-v1', value });
  try {
    expect(budget()).toBe(0);
    control({ type: 'mux-seats', limit: 64 });
    expect(budget()).toBe(63);
    const streamId = crypto.randomUUID();
    socket.send(
      JSON.stringify({
        type: 'open',
        streamId,
        endpoint: 'terminal/attach',
        payload: {},
      }),
    );
    deliver({ type: 'item', streamId, value: 'native output' });
    socket.send(JSON.stringify({ type: 'cancel', streamId }));
    expect(
      account.workbench.sessionMuxBudget!.budget?.(new Set()),
    ).toMatchObject({
      closing: 1,
      available: 63,
    });
    control({ type: 'stream-released', streamId });
    expect(budget()).toBe(63);
    expect(
      account.workbench.sessionMuxBudget!.budget?.(new Set())?.closing,
    ).toBe(0);
    expect(downstream).toHaveBeenCalledTimes(1);
    expect(account.workbench.signal.aborted).toBe(false);
  } finally {
    account.cancel();
  }
});

it.each([
  'http',
  'native-page',
  'native-attachment',
  'same-id-version',
] as const)(
  'scopes cached and in-flight native pages across %s invalidation',
  async (denial) => {
    const account = fixture(true, true, false);
    const socket = account.mux();
    const snapshot = {
      ...account.initialProjection,
      revision: account.initialProjection.revision + 1,
      workspace: {
        ...account.initialProjection.workspace,
        sessions: account.initialProjection.workspace.sessions.map((row) => ({
          ...row,
          nativeTask: { state: 'succeeded' as const, terminalTurn: 2 },
        })),
      },
    };
    const generation = crypto.randomUUID();
    account.publishMux(socket, account.connectionId, snapshot, generation);
    const address = {
      kind: 'session',
      sessionId: account.first.nativeSessionId,
    };
    const identity = account.result(account.first).identity;
    const principal = {
      kind: 'allrice-d-entry',
      scopeId: crypto.randomUUID(),
      identity,
      managedTurn: 2,
    };
    const messages = Array.from({ length: 8 }, (_, seq) => ({
      type: 'event',
      event: {
        type: 'user/message',
        seq,
        time: 0,
        surfaceOp: 'append',
        data: {
          role: 'user',
          id: crypto.randomUUID(),
          source: { kind: 'user', rpcId: crypto.randomUUID(), principal },
          content: [{ type: 'text', text: '历史纯文本' }],
        },
      },
    }));
    // With maxMessages=1 and a cut immediately after a user message, the
    // native paginator starts the page at that message's sequence.
    const pageValue = (beforeSeq: number) => ({
      cursor: 8,
      hasMore: beforeSeq > 1,
      records: [messages[beforeSeq - 1]!],
    });
    const value = pageValue(5);
    const upstream = fetch;
    function pausePage() {
      let signal!: (value: RequestInit['signal']) => void;
      let release!: () => void;
      const started = new Promise<RequestInit['signal']>((resolve) => {
        signal = resolve;
      });
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { started, signal, held, release };
    }
    const pausedPages = new Map(
      ['slow', 'slow-after-denial'].map((id) => [id, pausePage()]),
    );
    const bodyReads = new Map<
      string,
      { signal: RequestInit['signal']; close(): void }
    >();
    function streamingResponse(
      rpcId: string,
      signal: RequestInit['signal'],
      contentType: string,
      head: string,
      tail: string,
    ) {
      const encode = new TextEncoder();
      let closed = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encode.encode(head));
          bodyReads.set(rpcId, {
            signal,
            close() {
              if (closed) return;
              closed = true;
              controller.enqueue(encode.encode(tail));
              controller.close();
            },
          });
        },
        cancel() {
          closed = true;
        },
      });
      return new Response(body, { headers: { 'content-type': contentType } });
    }
    const nativeRead = vi.fn(
      async (
        body: {
          method: string;
          rpcId: string;
          payload: { args: { request: { beforeSeq: number } } };
        },
        signal: RequestInit['signal'],
      ) => {
        if (body.rpcId === 'streaming-page') {
          const value = pageValue(body.payload.args.request.beforeSeq);
          const record = structuredClone(value.records[0]!);
          record.event.data.content = [
            { type: 'text', text: 'x'.repeat(280 * 1024) },
          ];
          const json = JSON.stringify({
            type: 'server-response',
            rpcId: body.rpcId,
            result: { ok: true, value: { ...value, records: [record] } },
          });
          return streamingResponse(
            body.rpcId,
            signal,
            'application/json',
            json.slice(0, -8),
            json.slice(-8),
          );
        }
        if (body.rpcId === 'streaming-attachment')
          return streamingResponse(
            body.rpcId,
            signal,
            'multipart/form-data; boundary=history',
            '--history\r\nContent-Disposition: form-data; name="file"; filename="image.png"\r\nContent-Type: image/png\r\n\r\n' +
              'x'.repeat(20 * 1024),
            '\r\n--history--\r\n',
          );
        if (
          body.payload.args.request.beforeSeq === 4 ||
          body.method === 'session/attachment'
        ) {
          return denial === 'http'
            ? new Response(null, { status: 403 })
            : Response.json({
                type: 'server-response',
                rpcId: body.rpcId,
                result: {
                  ok: false,
                  error: { code: 'session/not-found', message: 'Deleted' },
                },
              });
        }
        const paused = pausedPages.get(body.rpcId);
        if (paused) {
          paused.signal(signal);
          await paused.held;
        }
        const result = pageValue(body.payload.args.request.beforeSeq);
        if (body.rpcId === 'wrong-writer') {
          const record = structuredClone(result.records[0]!);
          record.event.data.source.principal.identity.personId =
            crypto.randomUUID();
          result.records = [record];
        }
        let value: unknown = result;
        if (body.rpcId === 'wrong-cut') value = { ...result, cursor: 7 };
        if (body.rpcId.startsWith('model-output')) {
          value = {
            ...result,
            records: [
              {
                type: 'event',
                event: {
                  type: 'assistant/message',
                  seq: body.payload.args.request.beforeSeq - 1,
                  time: 0,
                  surfaceOp: 'append',
                  data: {
                    turn: 1,
                    step: 1,
                    stream: [],
                    message: {
                      id: 'model-output',
                      role: 'assistant',
                      source: {
                        kind: 'model',
                        provider: 'fixture',
                        model: 'plain',
                      },
                      content: [
                        {
                          type: 'text',
                          text: 'Model output without inline grant metadata',
                        },
                      ],
                    },
                  },
                },
              },
            ],
          };
        }
        return Response.json({
          type: 'server-response',
          rpcId: body.rpcId,
          result: { ok: true, value },
        });
      },
    );
    vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      return path.endsWith('/rpc') &&
        (body.endpoint === 'session/events' ||
          body.endpoint === 'session/attachment')
        ? nativeRead(JSON.parse(body.envelope), init.signal)
        : upstream(path, init);
    });
    const deliver = (item: unknown) =>
      socket.dispatchEvent(
        new MessageEvent('message', { data: JSON.stringify(item) }),
      );
    const streamId = 'cached-page-live-follow';
    const request = { address };
    socket.send(
      JSON.stringify({
        type: 'open',
        endpoint: 'session/follow',
        streamId,
        payload: { args: { request } },
      }),
    );
    deliver({
      type: 'item',
      streamId,
      value: {
        type: 'snapshot',
        header: { id: address.sessionId },
        cursor: 8,
        records: [
          {
            type: 'event',
            event: {
              type: 'turn/end',
              seq: 8,
              data: { turn: 2, reason: { kind: 'completed' } },
            },
          },
        ],
      },
    });
    const page = (rpcId: string, beforeSeq = 5) =>
      account.transport.fetch('api/session/page', {
        method: 'POST',
        body: rpcEnvelope('session/page', rpcId, {
          request: { address, throughSeq: 8, beforeSeq, maxMessages: 1 },
        }),
      });
    const attachment = (rpcId: string) =>
      account.transport.fetch('api/session/attachment', {
        method: 'POST',
        body: rpcEnvelope('session/attachment', rpcId, {
          request: { sessionId: address.sessionId, attachmentId: 'image' },
        }),
      });
    try {
      expect((await (await page('initial')).json()).result.value).toEqual(
        value,
      );
      await vi.waitFor(async () => {
        const calls = nativeRead.mock.calls.length;
        const cached = await (await page('cached')).json();
        expect(cached).toEqual({
          type: 'server-response',
          rpcId: 'cached',
          result: { ok: true, value },
        });
        expect(nativeRead).toHaveBeenCalledTimes(calls);
      });
      const calls = nativeRead.mock.calls.length;
      expect((await (await page('earlier', 3)).json()).result.value).toEqual(
        pageValue(3),
      );
      expect(nativeRead).toHaveBeenCalledTimes(calls + 1);
      expect(
        (await (await page('wrong-cut', 7)).json()).result.value.cursor,
      ).toBe(7);
      expect((await (await page('valid-cut', 7)).json()).result.value).toEqual(
        pageValue(7),
      );

      const modelPage = (await (await page('model-output-first', 2)).json())
        .result.value;
      const modelCalls = nativeRead.mock.calls.length;
      expect(
        (await (await page('model-output-repeat', 2)).json()).result.value,
      ).toEqual(modelPage);
      expect(nativeRead).toHaveBeenCalledTimes(modelCalls + 1);

      const pageCalls = nativeRead.mock.calls.length;
      await (await page('wrong-writer', 8)).json();
      expect(
        (await (await page('valid-writer', 8)).json()).result.value,
      ).toEqual(pageValue(8));
      expect(nativeRead).toHaveBeenCalledTimes(pageCalls + 2);

      const largePage = await page('streaming-page', 6);
      const image = await attachment('streaming-attachment');
      const bodyResults = [
        largePage.json().catch((error: unknown) => error),
        image.formData().catch((error: unknown) => error),
      ];
      const pending = expect(page('slow', 6)).rejects.toMatchObject({
        name: 'AbortError',
      });
      const firstPaused = pausedPages.get('slow')!;
      const slowSignal = await firstPaused.started;
      if (denial === 'same-id-version') {
        account.publishMux(
          socket,
          account.connectionId,
          {
            ...snapshot,
            revision: snapshot.revision + 1,
            workspace: {
              ...snapshot.workspace,
              sessions: snapshot.workspace.sessions.map((row) =>
                row.id === account.first.threadId
                  ? { ...row, employeeVersionId: crypto.randomUUID() }
                  : row,
              ),
            },
          },
          generation,
        );
      } else {
        const denied =
          denial === 'native-attachment'
            ? await account.transport.fetch('api/session/attachment', {
                method: 'POST',
                body: rpcEnvelope('session/attachment', 'denied', {
                  request: {
                    sessionId: address.sessionId,
                    attachmentId: 'revoked',
                  },
                }),
              })
            : await page('denied', 4);
        if (denial === 'http') expect(denied.status).toBe(403);
        else expect((await denied.json()).result).toMatchObject({ ok: false });
      }
      expect(slowSignal?.aborted).toBe(true);
      for (const body of bodyReads.values())
        expect(body.signal?.aborted).toBe(true);
      for (const body of bodyReads.values()) body.close();
      for (const result of await Promise.all(bodyResults))
        expect(result).toMatchObject({ name: 'AbortError' });
      firstPaused.release();
      await pending;
      const prior = nativeRead.mock.calls.length;
      if (denial === 'same-id-version') {
        await expect(page('withdrawn-root')).rejects.toMatchObject({
          name: 'AbortError',
        });
        expect(nativeRead).toHaveBeenCalledTimes(prior);
      } else {
        expect(
          (await (await page('after-denial')).json()).result.value,
        ).toEqual(value);
        expect(nativeRead).toHaveBeenCalledTimes(prior + 1);

        // A denial withdraws the cache proof, even while the physical follow
        // remains open. A subsequent denial must cancel reads in that gap.
        const nextPending = expect(
          page('slow-after-denial', 6),
        ).rejects.toMatchObject({ name: 'AbortError' });
        const nextPaused = pausedPages.get('slow-after-denial')!;
        const gapSignal = await nextPaused.started;
        const denied = await page('second-denial', 4);
        if (denial === 'http') expect(denied.status).toBe(403);
        else expect((await denied.json()).result).toMatchObject({ ok: false });
        expect(gapSignal?.aborted).toBe(true);
        nextPaused.release();
        await nextPending;
      }
    } finally {
      for (const paused of pausedPages.values()) paused.release();
      for (const body of bodyReads.values()) body.close();
      account.cancel();
    }
  },
);

it('bounds cached history by session count, byte size and the exact authority key', () => {
  const cache = createAccountSessionHistoryCache();
  const scope = {
    loginIdentity: 'login',
    organizationId: 'organization',
    personId: 'person',
    workspaceId: 'workspace',
    employeeInstanceId: 'employee',
    employeeVersion: 'employee-version',
    sessionVersion: 'session-version',
    threadId: 'thread',
    nativeSessionId: 'native',
    hostGeneration: 'host',
    authorizationGeneration: 1,
  };
  const page = 'page-key';
  cache.put(scope, page, 'page');
  for (const [field, value] of Object.entries(scope)) {
    const other = {
      ...scope,
      [field]: typeof value === 'number' ? value + 1 : value + '-changed',
    };
    expect(cache.get(other, page)).toBeUndefined();
  }
  for (let index = 0; index < 20; index++)
    cache.put({ ...scope, nativeSessionId: `native-${index}` }, page, 'other');
  expect(cache.get(scope, page)).toBeUndefined();
  expect(cache.get({ ...scope, nativeSessionId: 'native-19' }, page)).toBe(
    'other',
  );

  cache.clear();
  const large = 'a'.repeat(1024 * 1024);
  const second = { ...scope, nativeSessionId: 'second' };
  cache.put(scope, page, large);
  cache.put(second, page, large);
  expect(cache.get(scope, page)).toBeUndefined();
  expect(cache.get(second, page)).toBe(large);
});

it('routes only a bounded team stop while any authorized history hold remains', async () => {
  const { workbench, transport, first, next, start, cancel } = fixture();
  const upstream = fetch;
  const dispatched = vi.fn();
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
    if (!path.endsWith('/rpc')) return upstream(path, init);
    const body = JSON.parse(String(init.body));
    const wire = JSON.parse(body.envelope);
    dispatched(body.teamThreadId, wire.payload.args);
    return Promise.resolve(
      Response.json({
        type: 'server-response',
        rpcId: wire.rpcId,
        result: { ok: true, value: { accepted: true } },
      }),
    );
  });
  const request = { sessionId: next.nativeSessionId };
  const stop = () =>
    transport.fetch('api/session/cancel', {
      method: 'POST',
      body: rpcEnvelope('session/cancel', crypto.randomUUID(), { request }),
    });
  const drawer = new AbortController();
  const temporary = new AbortController();
  const navigation = new AbortController();
  let boundary: number | undefined;
  const off = workbench.bindStopBoundary!(() => boundary);
  try {
    workbench.retainTeamHistory!(first, next.nativeSessionId, drawer.signal);
    workbench.retainTeamHistory!(first, next.nativeSessionId, temporary.signal);
    expect((await stop()).status).toBe(403);
    expect(dispatched).not.toHaveBeenCalled();

    temporary.abort();
    boundary = 17;
    expect((await (await stop()).json()).result.value.accepted).toBe(true);
    expect(dispatched).toHaveBeenCalledExactlyOnceWith(first.threadId, {
      request,
      allriceTurnStart: boundary,
    });

    start(navigation.signal);
    expect((await stop()).status).toBe(403);
    expect(dispatched).toHaveBeenCalledOnce();
  } finally {
    navigation.abort();
    temporary.abort();
    drawer.abort();
    off();
    cancel();
  }
});

it('restores the current tab’s edited draft ahead of a newer blank released by another tab', async () => {
  const firstTab = createAccountBlankIntents();
  const secondTab = createAccountBlankIntents();
  const scope = crypto.randomUUID();
  const employeeVersionId = crypto.randomUUID();
  const firstLease = crypto.randomUUID();
  const otherLease = crypto.randomUUID();
  const signal = new AbortController().signal;
  const first = await firstTab.claim(
    scope,
    'history-a',
    false,
    signal,
    () => true,
    undefined,
    firstLease,
    { employeeVersionId },
  );
  assert.isDefined(first);
  assert.notEqual(first, 'checking');
  await firstTab.occupy(scope, first, firstLease, true, signal);
  await firstTab.change(scope, first, 'draft', signal);
  await firstTab.occupy(scope, first, firstLease, false, signal);

  const other = await secondTab.claim(
    scope,
    'history-b',
    false,
    signal,
    () => true,
    undefined,
    otherLease,
    { employeeVersionId },
  );
  assert.isDefined(other);
  assert.notEqual(other, 'checking');
  expect(other).not.toBe(first);
  await secondTab.occupy(scope, other, otherLease, true, signal);
  await secondTab.occupy(scope, other, otherLease, false, signal);

  const onPublished = vi.fn();
  const recalled = await firstTab.claim(
    scope,
    'another-employee',
    false,
    signal,
    (_id, _crossAnchor, ownsDraft) => ownsDraft || 'checking',
    undefined,
    crypto.randomUUID(),
    { employeeVersionId, onPublished },
  );
  expect(recalled).toBe(first);
  expect(onPublished).toHaveBeenCalledExactlyOnceWith(first, true);
});

it('uses one exact creation ID for the same blank intent across documents', async () => {
  const shared = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => shared.get(key) ?? null,
    setItem: (key: string, value: string) => shared.set(key, value),
  });
  const a = createAccountBlankIntents();
  const b = createAccountBlankIntents();
  const signal = new AbortController().signal;
  const [firstId, matchingId] = await Promise.all([
    a.claim(
      'same-login/workspace/employee/version',
      'prior',
      false,
      signal,
      () => true,
    ),
    b.claim(
      'same-login/workspace/employee/version',
      'prior',
      false,
      signal,
      () => true,
    ),
  ]);
  assert.isDefined(firstId);
  expect(firstId).toBe(matchingId);
  expect(
    await b.claim(
      'same-login/workspace/employee/version',
      firstId,
      false,
      signal,
      () => true,
    ),
  ).toBe(firstId);
  const scope = 'same-login/workspace/employee/version';
  await a.change(scope, firstId, 'draft', signal);
  expect((await b.readIntent(scope, firstId, signal))?.phase).toBe('draft');
  const originalRequest = 'original-request';
  await a.change(scope, firstId, 'sending', signal, originalRequest);
  const refreshedTab = createAccountBlankIntents();
  const read = (id = firstId) => refreshedTab.readIntent(scope, id, signal);
  expect((await read())?.phase).toBe('sending');
  const afterHistory = await Promise.all(
    [a, b].map((tab) =>
      tab.claim(scope, firstId, false, signal, () => true, firstId),
    ),
  );
  expect(afterHistory[0]).not.toBe(firstId);
  expect(afterHistory[1]).toBe(afterHistory[0]);
  const other = await b.claim(scope, 'other-anchor', false, signal, () => true);
  assert.isDefined(other);
  expect(other).not.toBe(firstId);
  expect((await read())?.requestId).toBe(originalRequest);
  const nextFromSameAnchor = await refreshedTab.claim(
    scope,
    'prior',
    false,
    signal,
    () => true,
  );
  expect(nextFromSameAnchor).not.toBe(firstId);
  expect((await read())?.requestId).toBe(originalRequest);
  await a.change(scope, firstId, 'retired', signal, 'unrelated-request');
  expect((await read())?.phase).toBe('sending');
  await a.change(scope, firstId, 'retired', signal, originalRequest);
  expect(await read()).toBeUndefined();
  expect(
    await refreshedTab.readIntent(scope, firstId, signal, true),
  ).toMatchObject({
    phase: 'retired',
    requestId: originalRequest,
  });
  await a.change(scope, firstId, 'sending', signal, originalRequest);
  expect(await read()).toBeUndefined();
  expect(await b.claim(scope, 'prior', false, signal, () => true)).toBe(
    nextFromSameAnchor,
  );
  const retryRequest = 'retry-request';
  await a.change(scope, firstId, 'sending', signal, retryRequest);
  await a.change(scope, firstId, 'retired', signal, originalRequest);
  expect(await read()).toMatchObject({
    phase: 'sending',
    requestId: retryRequest,
  });
  expect(
    await refreshedTab.claim(scope, firstId, false, signal, () => true),
  ).toBe(afterHistory[0]);
  await a.change(scope, firstId, 'accepted', signal, retryRequest);
  expect((await read(other))?.phase).toBe('empty');
  expect(await b.claim(scope, 'prior', false, signal, () => true)).toBe(
    nextFromSameAnchor,
  );
  expect(
    await b.claim(
      'same-login/other-workspace/employee/version',
      'prior',
      false,
      signal,
      () => true,
    ),
  ).not.toBe(firstId);
});

it('retires the exact unused creation after open fails and preserves in-flight prompts', async () => {
  const registry = createAccountBlankIntents();
  const otherTab = createAccountBlankIntents();
  const scope = 'account';
  const signal = new AbortController().signal;
  const claim = (anchor: string) =>
    registry.claim(scope, anchor, false, signal, () => true);
  const failed = await claim('history');
  assert.isDefined(failed);
  const other = await claim('other-history');
  await registry.change(scope, failed, 'retire-empty', signal);
  expect(await otherTab.readIntent(scope, failed, signal)).toBeUndefined();
  const retried = await claim('history');
  assert.isDefined(retried);
  expect(retried).not.toBe(failed);
  expect(
    await otherTab.claim(scope, 'history', false, signal, () => true),
  ).toBe(retried);
  await otherTab.change(scope, retried, 'sending', signal, 'original-request');
  await expect(
    registry.change(scope, retried, 'sending', signal, 'different-request'),
  ).rejects.toMatchObject({ name: 'InvalidStateError' });
  await registry.change(
    scope,
    retried,
    'checking',
    signal,
    'different-request',
  );
  await registry.change(scope, retried, 'retired', signal, 'different-request');
  await registry.change(scope, retried, 'retire-empty', signal);
  expect(await registry.readIntent(scope, retried, signal)).toMatchObject({
    phase: 'sending',
    requestId: 'original-request',
  });
  await otherTab.change(scope, retried, 'retired', signal, 'original-request');
  await registry.change(scope, retried, 'sending', signal, 'different-request');
  await otherTab.change(scope, retried, 'checking', signal, 'original-request');
  await otherTab.change(scope, retried, 'accepted', signal, 'original-request');
  expect(await registry.readIntent(scope, retried, signal)).toMatchObject({
    phase: 'sending',
    requestId: 'different-request',
  });
  expect(await claim('other-history')).toBe(other);
});

it('claims a confirmed empty root across anchors only after the other view releases it', async () => {
  const a = createAccountBlankIntents();
  const b = createAccountBlankIntents();
  const signal = new AbortController().signal;
  const scope = 'cross-anchor';
  const held = crypto.randomUUID();
  const old = await a.claim(
    scope,
    'old',
    false,
    signal,
    () => true,
    undefined,
    held,
  );
  assert.isDefined(old);
  const claimedWhileHeld = await b.claim(
    scope,
    'different',
    false,
    signal,
    (id) => id === old,
    undefined,
    crypto.randomUUID(),
  );
  expect(claimedWhileHeld).not.toBe(old);
  await a.change(scope, old, 'draft', signal);
  await a.occupy(scope, old, held, false, signal);
  const claimedWhileDirty = await b.claim(
    scope,
    'elsewhere',
    false,
    signal,
    (id) => id === old,
    undefined,
    crypto.randomUUID(),
  );
  expect(claimedWhileDirty).not.toBe(old);
  await a.change(scope, old, 'clear', signal);
  const claimedAfterClear = await b.claim(
    scope,
    'new',
    false,
    signal,
    (id) => id === old,
    undefined,
    crypto.randomUUID(),
  );
  expect(claimedAfterClear).toBe(old);
  expect(await b.claim(scope, 'new', false, signal, (id) => id === old)).toBe(
    old,
  );
});

it('reclaims only the original unpublished draft after the owning document closes', async () => {
  const held = stubDraftViewLocks();
  const author = new AbortController();
  const recovering = new AbortController();
  const scope = crypto.randomUUID();
  const employeeVersionId = crypto.randomUUID();
  const originalLease = crypto.randomUUID();
  const renewedLease = crypto.randomUUID();
  const initial = createAccountBlankIntents(false, author.signal);
  const restored = createAccountBlankIntents(false, recovering.signal);
  try {
    const id = await initial.claim(
      scope,
      'history',
      false,
      author.signal,
      () => true,
      undefined,
      originalLease,
      { employeeVersionId },
    );
    assert(id && id !== 'checking');
    const onRestoreBusy = vi.fn();
    const recover = (preferred: string) =>
      restored.claim(
        scope,
        'history',
        false,
        recovering.signal,
        () => true,
        undefined,
        renewedLease,
        { employeeVersionId, restoreOnly: true, preferred, onRestoreBusy },
      );
    expect(await recover(id)).toBeUndefined();
    expect(onRestoreBusy).toHaveBeenCalledOnce();
    onRestoreBusy.mockClear();
    author.abort();
    await vi.waitFor(() => expect(held.size).toBe(1));
    expect(await recover(crypto.randomUUID())).toBeUndefined();
    expect(await recover(id)).toBe(id);
    expect(onRestoreBusy).not.toHaveBeenCalled();
    const saved = await restored.readIntent(scope, id, recovering.signal);
    expect(saved?.published).toBeUndefined();
    expect(saved?.viewOwners).toEqual([
      { lease: renewedLease, writer: expect.any(String) },
    ]);
    await expect(
      restored.confirmPublication(scope, id, originalLease, recovering.signal),
    ).resolves.toBe(false);
    await expect(
      restored.confirmPublication(scope, id, renewedLease, recovering.signal),
    ).resolves.toBe(true);
    await restored.change(scope, id, 'retire-unavailable', recovering.signal);
    expect(await recover(id)).toBeUndefined();
    expect(onRestoreBusy).not.toHaveBeenCalled();
  } finally {
    author.abort();
    recovering.abort();
  }
});

it('keeps the lost creation UUID shareable only before its view is published', async () => {
  const first = createAccountBlankIntents();
  const stale = createAccountBlankIntents();
  const signal = new AbortController().signal;
  const scope = 'same-login/employee/version';
  const oldAnchor = crypto.randomUUID();
  const firstLease = crypto.randomUUID();
  const unpublished = (_id: string, crossAnchor: boolean) =>
    crossAnchor ? false : ('unpublished' as const);
  const id = await first.claim(
    scope,
    oldAnchor,
    false,
    signal,
    unpublished,
    undefined,
    firstLease,
  );
  assert.isDefined(id);
  expect(await stale.claim(scope, oldAnchor, false, signal, unpublished)).toBe(
    id,
  );

  await first.occupy(scope, id, firstLease, true, signal);
  const other = await stale.claim(
    scope,
    oldAnchor,
    false,
    signal,
    unpublished,
    undefined,
    crypto.randomUUID(),
  );
  expect(other).not.toBe(id);
});

it.each([
  { denied: false, purged: false },
  { denied: true, purged: false },
  { denied: false, purged: true },
])(
  'retires a previous submission only on explicit confirmation (denied: $denied; purged: $purged)',
  async ({ denied, purged }) => {
    const values = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    });
    const f = fixture();
    const intents = createAccountBlankIntents(true);
    const { workspaceId, employeeInstanceId, personId, organizationId } =
      f.first;
    const scope = JSON.stringify([
      f.workbench.loginSessionId,
      personId,
      organizationId,
      workspaceId,
      employeeInstanceId,
      'draft-first-prompt',
    ]);
    const currentVersion =
      f.bootstrap.directory.workspace.employees[0]!.currentVersion.id;
    const signal = new AbortController().signal;
    const requestId = crypto.randomUUID();
    const old = await intents.claim(
      scope,
      undefined,
      false,
      signal,
      () => true,
      undefined,
      undefined,
      { employeeVersionId: crypto.randomUUID() },
    );
    assert.isDefined(old);
    await intents.change(scope, old, 'draft', signal);
    await intents.change(scope, old, 'sending', signal, requestId);
    if (denied || purged)
      await intents.change(scope, old, 'retire-unavailable', signal);
    const calls: string[] = [];
    const original = fetch;
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      if (!url.startsWith('/api/v1/me/native-task-queue?'))
        return original(url, init);
      const params = new URL(url, 'https://example.test/').searchParams;
      expect(params.get('threadId')).toBe(old);
      expect(params.get('requestId')).toBe(requestId);
      calls.push(init.method!);
      if (init.method === 'GET')
        return Promise.resolve(
          Response.json({
            receipt: purged
              ? {
                  requestId,
                  state: 'failed',
                  nativeAccepted: false,
                  purgedFailure: true,
                }
              : null,
          }),
        );
      expect(params.get('action')).toBe('retire-unrecorded');
      if (denied) return Promise.resolve(new Response(null, { status: 403 }));
      return Promise.resolve(
        Response.json({
          receipt: {
            requestId,
            state: 'cancelled',
            nativeAccepted: false,
            nativeNotAccepted: true,
          },
        }),
      );
    });
    try {
      const pending = await f.workbench
        .openThread(
          { workspaceId, employeeInstanceId },
          { create: true, draft: true, signal },
        )
        .catch((error: unknown) => error);
      expect(pending).toBeInstanceOf(AccountPreviousDraftPending);
      expect(pending).toMatchObject({ abandonUnconfirmed: purged });
      expect(calls).toEqual(['GET']);
      expect(
        await intents.readUnavailablePrompt(scope, currentVersion, signal),
      ).toMatchObject({ id: old, requestId });
      const withdraw = (pending as AccountPreviousDraftPending).withdraw!(
        signal,
      );
      if (denied) {
        await expect(withdraw).rejects.toThrow('首条消息仍在核对');
        await expect(
          intents.readUnavailablePrompt(scope, currentVersion, signal),
        ).resolves.toMatchObject({ id: old, requestId, phase: 'sending' });
        await expect(
          f.workbench.openThread(
            { workspaceId, employeeInstanceId },
            { create: true, draft: true, signal },
          ),
        ).rejects.toBeInstanceOf(AccountPreviousDraftPending);
        expect(calls).toEqual(['GET', 'POST', 'GET']);
        expect(f.pending).toHaveLength(0);
        return;
      }
      await withdraw;
      expect(calls).toEqual(['GET', purged ? 'GET' : 'POST']);
      await expect(
        intents.readUnavailablePrompt(scope, currentVersion, signal),
      ).resolves.toBeUndefined();
      expect(f.pending).toHaveLength(0);
    } finally {
      f.cancel();
    }
  },
);

it('requires transactional storage before claiming a blank creation ID', async () => {
  vi.stubGlobal('indexedDB', undefined);
  const setItem = vi.fn();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem });
  const registry = createAccountBlankIntents();
  const signal = new AbortController().signal;
  await expect(
    registry.claim('scope', 'old', false, signal, () => true),
  ).rejects.toMatchObject({ name: 'NotSupportedError' });
  await expect(
    registry.change('scope', crypto.randomUUID(), 'sending', signal, 'first'),
  ).rejects.toMatchObject({ name: 'NotSupportedError' });
  expect(setItem).not.toHaveBeenCalled();
});

it('restores a history address only after its exact conversation was opened', async () => {
  const intents = createAccountBlankIntents();
  const signal = new AbortController().signal;
  const scope = 'history-restore';
  const lease = crypto.randomUUID();
  const employeeVersionId = crypto.randomUUID();
  const claim = (restoreOnly: boolean) =>
    intents.claim(
      scope,
      'prior',
      false,
      signal,
      () => 'unpublished',
      undefined,
      lease,
      { restoreOnly, employeeVersionId },
    );
  const threadId = await claim(false);
  assert.isDefined(threadId);
  expect(await claim(true)).toBeUndefined();
  await intents.occupy(scope, threadId, lease, true, signal);
  await expect(claim(true)).resolves.toBe(threadId);
});

it.each([false, true])(
  'retires a permanently unavailable draft only after its first send is settled (pending: %s)',
  async (pending) => {
    const intents = createAccountBlankIntents();
    const signal = new AbortController().signal;
    const employeeVersionId = crypto.randomUUID();
    const scope = 'purged-draft';
    const claim = () =>
      intents.claim(
        scope,
        undefined,
        false,
        signal,
        () => 'unpublished',
        undefined,
        undefined,
        { employeeVersionId },
      );
    const original = await claim();
    assert.isDefined(original);
    await intents.change(scope, original, 'draft', signal);
    if (pending)
      await intents.change(
        scope,
        original,
        'sending',
        signal,
        crypto.randomUUID(),
      );
    await intents.change(scope, original, 'retire-unavailable', signal);
    if (pending)
      expect(
        await intents.readUnavailablePrompt(scope, employeeVersionId, signal),
      ).toMatchObject({ id: original, phase: 'sending', unavailable: true });
    else {
      const retry = await claim();
      expect(retry).toBeTypeOf('string');
      expect(retry).not.toBe(original);
    }
  },
);

it('blocks a first prompt encoded after queue authority was withdrawn', async () => {
  const account = fixture();
  const root = account.workbench.getDirectory()!.roots[0]!;
  const tracker = account.workbench.firstPrompt!;
  const requestId = crypto.randomUUID();
  try {
    expect(tracker.begin(root, requestId, '仍在编码的草稿')).toBe(true);
    tracker.withdraw(root);
    expect(root.signal.aborted).toBe(false);
    expect(tracker.read(root)).toBeUndefined();
    const response = await account.transport.fetch('api/session/prompt', {
      method: 'POST',
      body: rpcEnvelope('session/prompt', 'withdrawn-prompt', {
        request: { sessionId: root.target.nativeSessionId, requestId },
      }),
    });
    expect(response.status).toBe(409);
    expect(account.requests).toHaveLength(0);
  } finally {
    account.cancel();
  }
});

it('recovers the newest terminal revision after a blocked navigation releases', async () => {
  const account = fixture(true, true, false);
  const socket = account.mux();
  const navigation = new AbortController();
  const { nativeSessionId, threadId } = account.first;
  const snapshot = (
    revision: number,
    state: 'failed' | 'running',
    delta = false,
  ): AccountBootstrap['directory'] => ({
    ...account.initialProjection,
    revision,
    ...(delta && { taskStatusFor: [nativeSessionId] }),
    workspace: {
      ...account.initialProjection.workspace,
      sessions: account.initialProjection.workspace.sessions.map((row) =>
        row.id === threadId ? { ...row, nativeTask: { state } } : row,
      ),
    },
  });
  const original = fetch;
  const status = vi.fn(async () => Response.json(snapshot(5, 'failed')));
  vi.stubGlobal('fetch', (path: string, init: RequestInit) =>
    path.endsWith('/status') ? status() : original(path, init),
  );
  try {
    account.publishMux(socket);
    account.start(navigation.signal);
    account.publishMux(
      socket,
      account.connectionId,
      snapshot(2, 'failed', true),
    );
    await Promise.resolve();
    account.publishMux(
      socket,
      account.connectionId,
      snapshot(4, 'failed', true),
    );
    account.publishMux(socket, account.connectionId, snapshot(2, 'running'));
    expect(status).not.toHaveBeenCalled();
    navigation.abort();
    await vi.waitFor(() => expect(status).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(
        account.workbench
          .getDirectory()
          ?.workspace.sessions.find(({ id }) => id === threadId)?.nativeTask,
      ).toEqual({ state: 'failed' }),
    );
  } finally {
    navigation.abort();
    account.cancel();
  }
});

it.each([
  { type: 'reload', sameLogin: true, eligible: true },
  { type: 'reload', sameLogin: false, eligible: false },
  { type: 'navigate', sameLogin: true, eligible: false },
  { type: 'back_forward', sameLogin: true, eligible: false },
] as const)(
  'recognizes an opened thread only on its own reload ($type, login match $sameLogin)',
  (sample) => {
    const account = fixture(true, true, true, undefined, sample);
    try {
      expect(account.workbench.restoringOpenedThread).toBe(sample.eligible);
      const root = account.workbench.getDirectory()!.roots[0]!;
      account.workbench.markSessionOpened!(root);
      if (sample.sameLogin) {
        expect(history.replaceState).not.toHaveBeenCalled();
        return;
      }
      expect(history.replaceState).toHaveBeenCalledExactlyOnceWith(
        {
          allriceOpenedThread: JSON.stringify([
            account.workbench.loginSessionId,
            account.first.workspaceId,
            account.first.employeeInstanceId,
            account.first.threadId,
          ]),
        },
        '',
        location,
      );
    } finally {
      account.cancel();
    }
  },
);

it.each(['ready', 'denied', 'other-target'] as const)(
  'fences an attested document during preparing and settles only its current target (%s)',
  async (outcome) => {
    const account = fixture(true, true, false);
    const socket = account.mux();
    const replace = vi.fn();
    Object.assign(location, { replace });
    socket.dispatchEvent(
      new MessageEvent('message', {
        data:
          accountFramePrefix +
          JSON.stringify({
            type: 'directory',
            directory: account.initialProjection,
            brandMediaConnectionId: account.connectionId,
            hostGeneration: crypto.randomUUID(),
          }),
      }),
    );
    let finishPreparation!: (reply: Response) => void;
    const nextPreparation = new Promise<Response>((resolve) => {
      finishPreparation = resolve;
    });
    const reads = account.workbench.queryReadAuthority!();
    const original = fetch;
    const prepare = vi.fn(() => nextPreparation);
    vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
      if (path.endsWith('/renew'))
        return Promise.resolve(
          Response.json({ state: 'preparing' }, { status: 202 }),
        );
      if (path.endsWith('/prepare')) return prepare();
      return original(path, init);
    });
    try {
      socket.close(1012);
      await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
      expect(reads.aborted).toBe(true);
      expect(account.workbench.sessionDisplayAuthority?.()).toBeUndefined();
      expect(replace).not.toHaveBeenCalled();
      const prompt = await account.transport.fetch('api/session/prompt', {
        method: 'POST',
        body: rpcEnvelope('session/prompt', 'retired-host', {
          request: { sessionId: account.first.nativeSessionId },
        }),
      });
      expect(prompt.status).toBe(409);
      if (outcome === 'other-target')
        await expect(
          account.workbench.openThread(account.next, {
            create: false,
            signal: new AbortController().signal,
          }),
        ).rejects.toMatchObject({ name: 'AbortError' });
      finishPreparation(
        outcome === 'denied'
          ? new Response(null, { status: 403 })
          : Response.json({ state: 'ready' }),
      );
      await vi.waitFor(() =>
        expect(account.workbench.signal.aborted).toBe(true),
      );
      if (outcome === 'denied') {
        expect(account.workbench.signal.reason).toBe('denied');
        expect(replace).not.toHaveBeenCalled();
      } else {
        expect(replace).toHaveBeenCalledOnce();
        const url = new URL(replace.mock.calls[0]![0]);
        expect(url.pathname).toBe('/');
        expect(url.searchParams.get('prepare')).toBe(
          outcome === 'other-target' ? '1' : null,
        );
        expect(url.searchParams.get('threadId')).toBe(
          outcome === 'ready' ? account.first.threadId : account.next.threadId,
        );
      }
      expect(
        account.requests.filter(({ path }) => path.endsWith('/rpc')),
      ).toHaveLength(0);
    } finally {
      finishPreparation(Response.json({ state: 'failed' }));
      account.cancel();
    }
  },
);

it('withdraws the native document when a replacement mux attests a different Host', () => {
  const account = fixture(true, true, false);
  const replace = vi.fn();
  const url = location.href;
  Object.assign(location, { replace });
  const publish = (socket: WebSocket, hostGeneration: string) => {
    socket.dispatchEvent(
      new MessageEvent('message', {
        data:
          accountFramePrefix +
          JSON.stringify({
            type: 'directory',
            directory: account.initialProjection,
            brandMediaConnectionId: crypto.randomUUID(),
            hostGeneration,
          }),
      }),
    );
  };
  try {
    const first = account.mux();
    publish(first, crypto.randomUUID());
    const grant = account.workbench.getDirectory()!.roots[0]!;
    first.close(1000);
    const second = account.mux();
    publish(second, crypto.randomUUID());
    expect(account.workbench.signal.aborted).toBe(true);
    expect(account.workbench.signal.reason).toMatchObject({
      name: 'AbortError',
    });
    expect(replace).toHaveBeenCalledExactlyOnceWith(url);
    expect(grant.signal.aborted).toBe(true);
    expect(account.workbench.getDirectory()).toBeNull();
  } finally {
    account.cancel();
  }
});

it('drops the warm login marker and preserves the rest of the history entry', () => {
  const f = fixture();
  try {
    const replaceState = vi.fn();
    vi.stubGlobal('history', {
      replaceState,
      state: {
        [loginLandingSessionParam]: f.workbench.loginSessionId,
        allriceOpenedThread: 'saved selection',
      },
    });
    const next = createAccountWorkbenchBrowser(
      f.bootstrap,
      f.workbench.loginSessionId!,
      { root: '', bundles: [] },
    );
    try {
      expect(replaceState).toHaveBeenCalledExactlyOnceWith(
        { allriceOpenedThread: 'saved selection' },
        '',
      );
    } finally {
      next.retire();
    }
  } finally {
    f.cancel();
  }
});

it('carries cold-start prefill into the replacement and consumes it after the native draft is saved', async () => {
  const f = fixture(true, true, false);
  const tab = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => tab.get(key) ?? null,
    setItem: (key: string, value: string) => tab.set(key, value),
    removeItem: (key: string) => tab.delete(key),
  });
  const replace = vi.fn();
  Object.assign(location, { replace });
  const projection = {
    ...f.initialProjection,
    revision: f.initialProjection.revision + 1,
    workspace: {
      ...f.initialProjection.workspace,
      sessions: f.initialProjection.workspace.sessions.map((row) =>
        row.id === f.first.threadId
          ? { ...row, awaitingFirstPrompt: true as const }
          : row,
      ),
    },
  };
  const current = f.mux();
  f.publishMux(current, f.connectionId, projection, crypto.randomUUID());
  const prompt = '目录等待期间尚未应用的推荐文本';
  const workspaceStartedAt = Date.now();
  const readHandoff = vi.fn(() => {
    expect(f.workbench.isHostSelectionCurrent!(f.first)).toBe(false);
    return [
      {
        scope: {
          ...f.first,
          unpublished: true,
          employeeVersionId:
            projection.workspace.employees[0]!.currentVersion.id,
        },
        files: [],
        pendingPrefill: { prompt, workspaceStartedAt },
      },
    ];
  });
  f.workbench.bindDraftHandoff!(readHandoff);
  try {
    await f.workbench.onSelectionCommitted!(f.first, true);
    expect(
      f.workbench
        .getDirectory()
        ?.workspace.sessions.find(({ id }) => id === f.first.threadId)
        ?.awaitingFirstPrompt,
    ).toBe(true);
    current.close(1000);
    f.publishMux(f.mux(), f.connectionId, projection, crypto.randomUUID());
    await vi.waitFor(() => expect(replace).toHaveBeenCalledOnce());
    expect(readHandoff).toHaveBeenCalledOnce();
    expect(readAccountDraftContinuation()).toMatchObject({
      exact: true,
      operationId: f.first.threadId,
      prompt,
      workspaceStartedAt,
    });
    const { workspaceId, employeeInstanceId } = f.first;
    const reload = () =>
      createAccountWorkbenchBrowser(
        {
          ...f.bootstrap,
          initial: { workspaceId, employeeInstanceId, mode: 'draft' },
        },
        f.workbench.loginSessionId!,
        { root: '', bundles: [] },
      );
    const next = reload();
    try {
      expect(next.workbench.initialPrefill).toBe(prompt);
      const root = next.workbench
        .getDirectory()!
        .roots.find(({ target }) => target.threadId === f.first.threadId)!;
      const scope = {
        ...root.target,
        employeeVersionId: projection.workspace.employees[0]!.currentVersion.id,
      };
      const login = f.workbench.loginSessionId!;
      const appended = '原有草稿\n' + prompt;
      next.workbench.consumeInitialPrefill!(root, prompt, appended);
      expect(readAccountDraftContinuation()).toMatchObject({
        loginSessionId: login,
        operationId: f.first.threadId,
        prompt,
      });
      writeDraftCheckpoint(login, scope, JSON.stringify(appended));
      next.workbench.consumeInitialPrefill!(root, prompt, appended);
      const pointer = readAccountDraftContinuation();
      expect(pointer).toMatchObject({
        exact: true,
        operationId: f.first.threadId,
        loginSessionId: login,
      });
      expect(pointer?.prompt).toBeUndefined();
      const edited = '用户修改后仍未发送的草稿';
      writeDraftCheckpoint(login, scope, JSON.stringify(edited));
      const afterEdit = reload();
      try {
        expect(afterEdit.workbench.initialPrefill).toBeUndefined();
        expect(readDraftCheckpoint(login, scope)).toBe(edited);
        expect(readAccountDraftContinuation()).toEqual(pointer);
      } finally {
        afterEdit.retire();
      }
    } finally {
      next.retire();
    }
  } finally {
    f.cancel();
  }
});
