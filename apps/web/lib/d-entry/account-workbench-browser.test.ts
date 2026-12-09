import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseRemoteStreamClientMessage } from '@deepseek-ai/dsh-api-gateway/stream-protocol';
import { createAccountWorkbenchBrowser } from './account-workbench-browser';
import {
  accountAttachmentUploadPath,
  type BrandMediaWorkspaceBootstrapResult,
} from '@allrice/contracts';
import {
  accountFramePrefix,
  type AccountBootstrap,
} from './account-workbench-wire';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function fixture(hasInitialRoot = true, hasNextRoot = true, admit = true) {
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
    initial: selection(first),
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
    deny(): void;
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
  const writes: {
    sessionId: string;
    signal: AbortSignal;
    reply(): void;
  }[] = [];
  const state = {
    enabled: false,
    revision: 0,
    grantEpoch: crypto.randomUUID(),
    rootProof: 'A'.repeat(43),
  };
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
  vi.stubGlobal(
    'location',
    new URL('https://example.test/chatflow/4.0/account'),
  );
  vi.stubGlobal('history', { replaceState: vi.fn(), pushState: vi.fn() });
  vi.stubGlobal(
    'document',
    Object.assign(new EventTarget(), {
      cookie: '',
      baseURI: 'https://example.test/',
      body: { children: [], append() {} },
      createElement: () => ({ setAttribute() {}, remove() {} }),
    }),
  );
  vi.stubGlobal(
    'WebSocket',
    class extends EventTarget {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 1;

      constructor(readonly url: URL) {
        super();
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
          deny() {
            resolve(new Response(null, { status: 403 }));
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
    if (body.endpoint === 'session/modelCatalog') {
      modelReads.push(path);
      return Response.json({ models: [] });
    }
    const envelope = JSON.parse(body.envelope);
    if (body.endpoint === 'session/prompt') {
      requests.push({ path, body, headers: new Headers(init.headers) });
      return Response.json({ rpcId: envelope.rpcId, result: { ok: true } });
    }
    if (
      body.endpoint === 'session/page' ||
      body.endpoint === 'session/attachment'
    ) {
      historyScopes.push(body.teamThreadId);
      expect(envelope.payload).not.toHaveProperty('teamThreadId');
      return Response.json({
        rpcId: envelope.rpcId,
        result: { ok: true, value: {} },
      });
    }
    if (body.endpoint === 'allrice-ant-collab/set') {
      expect(envelope.payload.args).toHaveProperty(
        'rootProof',
        state.rootProof,
      );
      expect(envelope.payload.args.state).not.toHaveProperty('rootProof');
      return new Promise<Response>((resolve) => {
        writes.push({
          sessionId: envelope.payload.args.sessionId,
          signal: init.signal!,
          reply() {
            resolve(
              Response.json({
                rpcId: envelope.rpcId,
                result: { ok: true, value: { ...state, enabled: true } },
              }),
            );
          },
        });
      });
    }
    expect(body.endpoint).toBe('allrice-ant-collab/read');
    reads.push(envelope.payload.args.sessionId);
    readSignals.push(init.signal!);
    return Response.json({
      rpcId: envelope.rpcId,
      result: { ok: true, value: state },
    });
  });
  const { workbench, profileTransport } = createAccountWorkbenchBrowser(
    bootstrap,
    crypto.randomUUID(),
    { root: '', bundles: [] },
  );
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
  ) {
    socket.dispatchEvent(
      new MessageEvent('message', {
        data:
          accountFramePrefix +
          JSON.stringify({
            type: 'directory',
            directory: snapshot,
            brandMediaConnectionId: id,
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
    writes,
    state,
    enable: (target: typeof first, cancelBeforeDispatch?: AbortSignal) =>
      workbench.antCollab!(
        target,
        { ...state, enabled: true },
        new AbortController().signal,
        cancelBeforeDispatch,
      ),
    start: (signal: AbortSignal) => workbench.onSelectionStarted!(signal),
    create: (signal: AbortSignal) =>
      workbench.openThread(
        { workspaceId, employeeInstanceId },
        { create: true, signal },
      ),
    async publishDirectory(
      roots: AccountBootstrap['directory']['roots'],
      hiddenThread?: string,
    ) {
      latestDirectory = directoryAt(latestDirectory.revision + 1, roots);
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
      profileTransport.transport.fetch('api/session/modelCatalog', {
        method: 'POST',
        body: '{}',
        signal,
      }),
    focus: (target: typeof first) =>
      workbench.onSelectionFocused!(selection(target)),
    commit: (target: typeof first) =>
      workbench.onSelectionCommitted!(selection(target), false),
    read: (target: typeof first, signal = new AbortController().signal) =>
      workbench.antCollab!(target, undefined, signal),
  };
}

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

  it('aborts late delegation batches on navigation and clears inflight results after a denial', async () => {
    const { workbench, delegationBatches, start, first, publishDirectory } =
      fixture();
    const read = (id = crypto.randomUUID()) =>
      workbench.readDelegation!(id, new AbortController().signal);
    const old = expect(read()).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(delegationBatches).toHaveLength(1));
    const navigating = new AbortController();
    start(navigating.signal);
    await old;
    expect(delegationBatches[0]!.signal.aborted).toBe(true);
    delegationBatches[0]!.reply(Response.json({ statuses: [] }));
    navigating.abort();
    await Promise.resolve();
    const denied = expect(read()).rejects.toMatchObject({
      name: 'DelegationStatusUnavailable',
    });
    await vi.waitFor(() => expect(delegationBatches).toHaveLength(2));
    delegationBatches[1]!.reply(new Response(null, { status: 403 }));
    await denied;
    await publishDirectory([first]);
    const fresh = expect(read()).rejects.toMatchObject({
      name: 'DelegationStatusUnavailable',
    });
    await vi.waitFor(() => expect(delegationBatches).toHaveLength(3));
    delegationBatches[2]!.reply(new Response(null, { status: 404 }));
    await fresh;
  });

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
    const unsubscribe = copies.map((copy) => read.subscribe(copy));
    const withdrawn = expect(readCard(shared)).rejects.toMatchObject({
      name: 'DelegationStatusUnavailable',
    });
    await vi.waitFor(() => expect(delegationBatches).toHaveLength(2));
    delegationBatches[1]!.reply(new Response(null, { status: 404 }));
    await withdrawn;
    for (const copy of copies)
      expect(copy.mock.results[0]?.value.aborted).toBe(true);
    expect(read.getSnapshot(sibling).aborted).toBe(false);
    const recovered = readCard(sibling);
    await vi.waitFor(() => expect(delegationBatches).toHaveLength(3));
    delegationBatches[2]!.reply(Response.json({ statuses: [status(sibling)] }));
    await expect(recovered).resolves.toEqual(status(sibling));
    unsubscribe.forEach((off) => off());
  });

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
      return transport.fetch('api/session/page', {
        method: 'POST',
        body: JSON.stringify({
          type: 'client-request',
          rpcId: 'page',
          method: 'session/page',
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
    expect(reads).toEqual([]);
    expect(modelReads).toEqual([]);
    expect(pending).toHaveLength(1);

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

  it('cancels a dispatched read at navigation start and keeps the write caller signal', async () => {
    const { first, start, read, readSignals, enable, writes } = fixture();
    const stale = expect(read(first)).rejects.toMatchObject({
      name: 'AbortError',
    });
    const write = enable(first, new AbortController().signal);
    expect(readSignals).toHaveLength(1);
    expect(writes).toHaveLength(1);
    const navigation = new AbortController();
    start(navigation.signal);
    expect(readSignals[0]!.aborted).toBe(true);
    expect(writes[0]!.signal.aborted).toBe(false);
    writes[0]!.reply();
    await stale;
    await expect(write).resolves.toMatchObject({ enabled: true });
    navigation.abort();
  });

  it('keeps a composer write on its original root through another selection and aborts it on removal', async () => {
    const { first, next, pending, commit, enable, writes, publishDirectory } =
      fixture();
    commit(next);
    const response = enable(first);
    expect(writes[0]?.sessionId).toBe(first.nativeSessionId);
    pending[0]!.acknowledge();
    expect(writes[0]?.signal.aborted).toBe(false);
    writes[0]!.reply();
    await expect(response).resolves.toMatchObject({ enabled: true });

    const revoked = expect(enable(first)).rejects.toMatchObject({
      name: 'AbortError',
    });
    await publishDirectory([next]);
    expect(writes[1]?.signal.aborted).toBe(true);
    writes[1]!.reply();
    await revoked;
    await expect(enable(first)).rejects.toMatchObject({
      name: 'NotAllowedError',
    });
    expect(writes).toHaveLength(2);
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
    expect(decodeURIComponent(document.cookie)).toContain(next.threadId);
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
      const first = expect(commit(next)).rejects.toMatchObject({
        name: 'AbortError',
      });
      connection.close(1006);
      pending[0]!.acknowledge();
      await first;
      expect(history.pushState).not.toHaveBeenCalled();
      expect(workbench.queryReadAuthority?.().aborted).toBe(true);
      const replacement = mux();
      publishMux(replacement, crypto.randomUUID());
      expect(workbench.queryReadAuthority?.().aborted).toBe(false);
      const models = modelCatalog();
      await vi.waitFor(() => expect(pending).toHaveLength(2));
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
      expect(decodeURIComponent(document.cookie)).toContain(next.threadId);
      expect(denied).not.toHaveBeenCalled();
      off?.();
    },
  );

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

  it('cancels a guide write still waiting for native focus without cancelling the shared confirmation', async () => {
    const { next, pending, writes, commit, enable } = fixture();
    commit(next);
    const guide = new AbortController();
    const result = expect(enable(next, guide.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    guide.abort();
    await result;
    expect(pending[0]!.signal.aborted).toBe(false);
    pending[0]!.acknowledge();
    expect(writes).toEqual([]);
  });

  it('retains the authoritative response when the guide closes after dispatch', async () => {
    const { next, pending, writes, commit, enable } = fixture();
    commit(next);
    const guide = new AbortController();
    const enabled = enable(next, guide.signal);
    pending[0]!.acknowledge();
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    guide.abort();
    expect(writes[0]!.sessionId).toBe(next.nativeSessionId);
    expect(writes[0]!.signal.aborted).toBe(false);
    writes[0]!.reply();
    await expect(enabled).resolves.toMatchObject({ enabled: true });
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
    expect(f.workbench.queryReadAuthority?.().aborted).toBe(true);
    if (reason === undefined) {
      f.publishMux(f.mux(), crypto.randomUUID());
      expect(f.workbench.queryReadAuthority?.().aborted).toBe(false);
    }
  },
);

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

describe('BrandMedia account navigation', () => {
  it.each(['management', 'reconnect'] as const)(
    'ignores a late %s denial once its physical connection is retired',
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
      expect(previous?.aborted).toBe(true);
      deny(new Response(null, { status: 403 }));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(f.workbench.signal.aborted).toBe(false);
      expect(f.workbench.queryReadAuthority?.().aborted).toBe(true);
      f.publishMux(replacement, crypto.randomUUID());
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
    const stale = expect(result).rejects.toMatchObject({ name: 'AbortError' });
    f.socket().close();
    await vi.waitFor(() => {
      expect(f.requests.some(({ path }) => path.endsWith('/status'))).toBe(
        true,
      );
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.workbench.queryReadAuthority?.().aborted).toBe(true);
    const replacement = f.mux();
    f.publishMux(f.socket());
    expect(f.openings).toHaveLength(1);
    expect(f.workbench.queryReadAuthority?.().aborted).toBe(true);
    const connectionId = crypto.randomUUID();
    f.publishMux(replacement, connectionId);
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
    expect(f.workbench.signal.reason).toBe('renew');
  });
});
