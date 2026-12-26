import { createHash } from 'node:crypto';
import { Context, Service } from '@deepseek-ai/cordis';
import type {
  SessionEventSource,
  SessionEventWindow,
  SessionLiveEventEntry,
  SessionTransientEventEntry,
} from '@deepseek-ai/dsh-api-session-controller/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bindCancelledQueuedPromptConvergence,
  readNativeFirstPrompt,
  submitEmployeeSessionRequest,
} from './employee-account-task-queue';
import {
  createAccountFirstPromptTracker,
  type AccountFirstPromptTracker,
} from '../../../apps/web/lib/d-entry/account-first-prompt';
import type { EmployeeAccountSelection } from './employee-account-workbench';

const browserReceiptScope = {
  organizationId: 'organization',
  workspaceId: 'workspace',
  employeeInstanceId: 'employee',
  personId: 'person',
  loginSessionId: 'login',
  threadId: 'thread',
};

function stubReceiptStorage() {
  const saved = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  });
  return saved;
}

function acceptedBrowserReceipt(requestId: string, text: string) {
  return Response.json({
    receipt: {
      requestId,
      state: 'running',
      nativeAccepted: true,
      textDigest: createHash('sha256').update(text).digest('hex'),
    },
  });
}

describe('readNativeFirstPrompt', () => {
  const eventSource = () =>
    ({
      getSnapshot: vi.fn<() => SessionEventWindow>(),
      subscribe: () => () => {},
    }) satisfies SessionEventSource;
  const history = (
    revision: number,
    entries: SessionEventWindow['entries'],
    hasMore = false,
  ): SessionEventWindow => ({
    entries,
    revision,
    hasMore,
    change: { kind: 'replace', entries },
  });
  const nativeEvent = (seq: number, type: string, data: unknown) =>
    ({
      type: 'event',
      event: { seq, type, data, time: 0 },
    }) as SessionLiveEventEntry;
  const firstTurn = nativeEvent(0, 'turn/start', { turn: 1 });
  const firstTerminal = nativeEvent(1, 'turn/end', {
    turn: 1,
    reason: { kind: 'completed' },
  });
  const secondTurn = nativeEvent(2, 'turn/start', { turn: 2 });
  const secondRequest = nativeEvent(3, 'user/message', {
    source: { kind: 'user', rpcId: 'current-request' },
  });
  const secondTerminal = nativeEvent(4, 'turn/end', {
    turn: 2,
    reason: { kind: 'error' },
  });

  it('keeps a matched request open until its own turn settles and recognizes paged-out history', () => {
    const source = eventSource();
    source.getSnapshot.mockReturnValue(history(1, [firstTurn, firstTerminal]));
    expect(readNativeFirstPrompt(source, 'current-request')).toBeUndefined();

    const tail = [firstTerminal, secondTurn, secondRequest];
    source.getSnapshot.mockReturnValue(history(2, tail, true));
    expect(readNativeFirstPrompt(source, 'current-request')).toBe('received');
    expect(readNativeFirstPrompt(source, 'previous-request')).toBe('paged-out');
    source.getSnapshot.mockReturnValue(
      history(3, [...tail, nativeEvent(4, 'turn/start', { turn: 3 })], true),
    );
    expect(readNativeFirstPrompt(source, 'current-request')).toBe('settled');
  });

  it('reuses transient-only revisions and rescans when a durable revision was skipped', () => {
    const source = eventSource();
    const openTurn = [firstTurn, firstTerminal, secondTurn, secondRequest];
    source.getSnapshot.mockReturnValue(history(1, openTurn));
    expect(readNativeFirstPrompt(source, 'current-request')).toBe('received');

    const transient = (seq: number) =>
      ({
        type: 'transient',
        event: { seq, type: 'assistant/live-chunk', time: 0 },
      }) as SessionTransientEventEntry;
    const firstChunk = transient(3.5);
    const readEntries = vi.fn(() => [...openTurn, firstChunk]);
    source.getSnapshot.mockReturnValue({
      get entries() {
        return readEntries();
      },
      revision: 2,
      hasMore: false,
      change: { kind: 'append', entries: [firstChunk] },
    });
    expect(readNativeFirstPrompt(source, 'current-request')).toBe('received');
    expect(readNativeFirstPrompt(source, 'current-request')).toBe('received');
    expect(readEntries).not.toHaveBeenCalled();

    const laterChunk = transient(4.5);
    source.getSnapshot.mockReturnValue({
      entries: [...openTurn, firstChunk, secondTerminal, laterChunk],
      revision: 4,
      hasMore: false,
      change: { kind: 'append', entries: [laterChunk] },
    });
    expect(readNativeFirstPrompt(source, 'current-request')).toBe('settled');
  });
});

function createHarness(
  remoteResult: (
    req?: { requestId?: string; mode?: string; content?: unknown },
    signal?: AbortSignal,
  ) => Promise<unknown>,
  options?: { failBeforePrompt?: boolean },
) {
  const root = new Context();

  class FakeRemoteSession extends Service {
    constructor(ctx: Context) {
      super(ctx, 'remote.session');
      Object.defineProperty(this, 'prompt', {
        configurable: true,
        enumerable: true,
        get() {
          return (
            req?: { requestId?: string; mode?: string; content?: unknown },
            signal?: AbortSignal,
          ) => remoteResult(req, signal);
        },
      });
    }
  }

  const released: unknown[] = [];
  const draftMap = new Map<string, { id: string }>([
    ['att-1', { id: 'att-1' }],
    ['att-2', { id: 'att-2' }],
  ]);

  class FakeConversation extends Service {
    constructor(ctx: Context) {
      super(ctx, 'conversation');
    }
    resolveDraftAttachments(ids: readonly string[]) {
      return ids
        .map((id) => draftMap.get(id))
        .filter((item): item is { id: string } => item !== undefined);
    }
    releaseDraftAttachments(attachments: readonly unknown[]) {
      released.push(...attachments);
    }
    async sendSession(
      session: {
        beginSubmission(input: unknown): {
          requestId: string;
          abandon(): void;
        };
        prompt(
          content: unknown,
          mode: 'queue' | 'steer',
          signal?: AbortSignal,
          requestId?: string,
        ): Promise<{ ok: boolean; error?: unknown }>;
      },
      text: string,
      _attachmentIds: readonly string[],
      mode: 'queue' | 'steer',
      signal?: AbortSignal,
      accept?: () => void,
    ) {
      const accepted = Promise.withResolvers<undefined>();
      const onAccept = () => {
        accept?.();
        accepted.resolve(undefined);
      };
      const submission = session.beginSubmission({ mode, text, onAccept });
      if (options?.failBeforePrompt) {
        submission.abandon();
        return { kind: 'error' as const };
      }
      const outcome = await Promise.race([
        session
          .prompt([{ type: 'text', text }], mode, signal, submission.requestId)
          .then((result) => {
            if (result.ok && accept) onAccept();
            return result;
          }),
        accepted.promise,
      ]);
      if (outcome && !outcome.ok) return { kind: 'error' as const };
      return { kind: 'success' as const };
    }
  }

  const remoteSession = new FakeRemoteSession(root);
  const conversation = new FakeConversation(root);

  let nextId = 0;
  let promptError: unknown = null;
  const retired: string[] = [];
  const pending = new Set<string>();
  const session = {
    sessionId: 'sess-queue-1',
    beginSubmission() {
      const requestId = `req-${++nextId}`;
      pending.add(requestId);
      return {
        requestId,
        abandon() {
          if (pending.delete(requestId)) retired.push(requestId);
        },
      };
    },
    async prompt(
      content: unknown,
      mode: 'queue' | 'steer',
      signal?: AbortSignal,
      requestId?: string,
    ) {
      promptError = null;
      const invoke = (
        root.get('remote.session') as {
          prompt: (
            req: {
              requestId: string;
              mode: 'queue' | 'steer';
              content: unknown;
            },
            sig?: AbortSignal,
          ) => Promise<{ ok: boolean; error?: unknown }>;
        }
      ).prompt;
      const result = await invoke(
        { requestId: requestId ?? 'direct', mode, content },
        signal,
      );
      if (!result.ok) {
        if (requestId !== undefined && pending.delete(requestId)) {
          retired.push(requestId);
        }
        promptError = { op: 'send', error: result.error };
        return result;
      }
      return result;
    },
    getPromptError() {
      return promptError;
    },
    getPending() {
      return [...pending];
    },
    getRetired() {
      return [...retired];
    },
  };

  return { root, conversation, remoteSession, session, released };
}

describe('bindCancelledQueuedPromptConvergence', () => {
  beforeEach(() => {
    stubReceiptStorage();
  });
  afterEach(() => vi.unstubAllGlobals());
  it('tracks the pre-receipt composer echo until Inbox acceptance, without accepting or releasing its attachments early', async () => {
    const receipt = Promise.withResolvers<unknown>();
    const harness = createHarness(() => receipt.promise);
    let acceptFromInbox: (() => void) | undefined;
    const origin = {
      ...harness.session,
      getSnapshot: () => ({
        blank: false,
        running: true,
        pendingSubmissions: [],
      }),
      beginSubmission(input: { onAccept: () => void }) {
        acceptFromInbox = input.onAccept;
        return harness.session.beginSubmission();
      },
    };
    const retire = vi.fn();
    const observe = vi.fn(() => retire);
    await harness.root.plugin((ctx) => {
      bindCancelledQueuedPromptConvergence(ctx, undefined, undefined, observe);
    });
    const conversation = harness.root.get(
      'conversation',
    ) as unknown as FakeConversationLike;
    const accept = vi.fn(() => expect(retire).not.toHaveBeenCalled());
    const sending = conversation.sendSession(
      origin,
      '追问',
      ['att-1'],
      'queue',
      undefined,
      accept,
    );

    try {
      expect(observe).toHaveBeenCalledExactlyOnceWith(origin, 'req-1');
      expect(accept).not.toHaveBeenCalled();
      expect(retire).not.toHaveBeenCalled();
      expect(harness.released).toEqual([]);

      expect(acceptFromInbox).toBeDefined();
      acceptFromInbox?.();
      expect(accept).toHaveBeenCalledOnce();
      expect(retire).toHaveBeenCalledOnce();
      await expect(sending).resolves.toEqual({ kind: 'success' });
      expect(retire).toHaveBeenCalledOnce();
    } finally {
      receipt.resolve({
        ok: false,
        error: { code: 'gateway/unavailable', message: 'lost receipt' },
      });
      await sending;
    }
  });

  it.each([
    { blank: false, mode: 'queue', shouldObserve: true },
    { blank: false, mode: 'steer', shouldObserve: false },
    { blank: true, mode: 'queue', shouldObserve: false },
  ] as const)(
    'retires a rejected echo without settling the native draft ($mode, blank=$blank)',
    async ({ blank, mode, shouldObserve }) => {
      const harness = createHarness(async () => ({
        ok: false,
        error: { code: 'gateway/unavailable', message: 'refused' },
      }));
      const retire = vi.fn();
      const observe = vi.fn(() => retire);
      await harness.root.plugin((ctx) => {
        bindCancelledQueuedPromptConvergence(
          ctx,
          undefined,
          undefined,
          observe,
        );
      });
      const origin = {
        ...harness.session,
        getSnapshot: () => ({ blank, running: !blank, pendingSubmissions: [] }),
      };
      const conversation = harness.root.get(
        'conversation',
      ) as unknown as FakeConversationLike;
      const accept = vi.fn();
      await expect(
        conversation.sendSession(
          origin,
          '保留草稿',
          ['att-1'],
          mode,
          undefined,
          accept,
        ),
      ).resolves.toEqual({ kind: 'error' });
      expect(accept).not.toHaveBeenCalled();
      expect(observe).toHaveBeenCalledTimes(Number(shouldObserve));
      expect(retire).toHaveBeenCalledTimes(Number(shouldObserve));
      expect(harness.released).toEqual([]);
    },
  );

  it('waits for a readable queue before the first native send and checks the restored receipt', async () => {
    const harness = createHarness(async () => ({ ok: true }));
    Object.assign(harness.session, { getSnapshot: () => ({ blank: true }) });
    const ready = Promise.withResolvers<boolean>();
    const signal = new AbortController().signal;
    const read = vi.fn().mockReturnValue(undefined);
    const begin = vi.fn().mockReturnValue(true);
    const finish = vi.fn().mockReturnValue(false);
    const wasAccepted = vi.fn().mockReturnValue(false);
    const tracker = {
      read,
      readAuthority: () => signal,
      wasAccepted,
      begin,
      finish,
    } as unknown as AccountFirstPromptTracker;
    const view = {
      root: { target: { nativeSessionId: harness.session.sessionId } },
      signal,
    } as ReturnType<EmployeeAccountSelection['getSnapshot']>;
    const selection = { getSnapshot: () => view } as EmployeeAccountSelection;
    const waitForQueue = vi.fn(() => ready.promise);
    const scope = harness.root.plugin((ctx) =>
      bindCancelledQueuedPromptConvergence(ctx, undefined, {
        tracker,
        selection,
        waitForQueue,
      }),
    );
    await scope;
    try {
      const send = harness.conversation.sendSession(
        harness.session,
        '我的首问',
        [],
        'queue',
        signal,
      );
      await vi.waitFor(() => expect(waitForQueue).toHaveBeenCalledOnce());
      expect(begin).not.toHaveBeenCalled();
      read.mockReturnValue({ requestId: 'prior', phase: 'checking' });
      ready.resolve(true);
      expect(await send).toEqual({
        kind: 'error',
        text: '正在核对首条消息，请稍候。',
      });
      expect(begin).not.toHaveBeenCalled();
      wasAccepted.mockReturnValue(true);
      await expect(
        harness.conversation.sendSession(
          harness.session,
          '下一条消息',
          [],
          'queue',
          signal,
        ),
      ).resolves.toEqual({ kind: 'success' });
      expect(waitForQueue).toHaveBeenCalledOnce();
      expect(begin).not.toHaveBeenCalled();
    } finally {
      await scope.dispose();
    }
  });

  it('submits a browser request through the native queue without reading or releasing the composer draft', async () => {
    const receipt = Promise.withResolvers<unknown>();
    const request = vi.fn(() => receipt.promise);
    const harness = createHarness(request);
    Object.assign(harness.session, { getSnapshot: () => ({ blank: true }) });
    const signal = new AbortController().signal;
    const tracker = {
      read: () => undefined,
      readAuthority: () => signal,
      wasAccepted: () => false,
      begin: vi.fn(() => true),
      finish: vi.fn(),
    } as unknown as AccountFirstPromptTracker;
    const view = {
      root: { target: { nativeSessionId: harness.session.sessionId } },
      signal,
    } as ReturnType<EmployeeAccountSelection['getSnapshot']>;
    const verifyDraft = vi.fn(
      () => 'The existing composer draft needs attention',
    );
    const captureDraftSelection = vi.fn();
    const scope = harness.root.plugin((ctx) =>
      bindCancelledQueuedPromptConvergence(ctx, undefined, {
        tracker,
        selection: { getSnapshot: () => view } as EmployeeAccountSelection,
        verifyDraft,
        captureDraftSelection,
      }),
    );
    await scope;
    const text =
      '请在云端浏览器中打开 https://example.com/，保持页面打开，交由我操作。';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => acceptedBrowserReceipt('req-1', text)),
    );
    try {
      let settled = false;
      const submission = submitEmployeeSessionRequest(
        harness.conversation as unknown as Parameters<
          typeof submitEmployeeSessionRequest
        >[0],
        harness.session as unknown as Parameters<
          typeof submitEmployeeSessionRequest
        >[1],
        text,
        signal,
        browserReceiptScope,
      ).finally(() => {
        settled = true;
      });
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
      expect(request).toHaveBeenCalledWith(
        {
          requestId: 'req-1',
          mode: 'queue',
          content: [{ type: 'text', text }],
        },
        expect.any(AbortSignal),
      );
      expect(tracker.begin).toHaveBeenCalledWith(view?.root, 'req-1', text);
      expect(settled).toBe(false);
      receipt.resolve({ ok: true, value: { accepted: true } });
      await expect(submission).resolves.toEqual({ kind: 'success' });
      expect(verifyDraft).not.toHaveBeenCalled();
      expect(captureDraftSelection).not.toHaveBeenCalled();
      expect(harness.released).toEqual([]);
      expect(
        harness.conversation.resolveDraftAttachments(['att-1', 'att-2']),
      ).toHaveLength(2);
    } finally {
      receipt.resolve({ ok: true });
      await scope.dispose();
      vi.unstubAllGlobals();
    }
  });

  it('verifies an unconfirmed browser request in a nonempty session without issuing another prompt', async () => {
    const remote = vi.fn().mockResolvedValue({
      ok: false,
      error: {
        code: 'gateway/unavailable',
        message: 'Receipt discovery timed out',
        details: { requestId: 'req-1' },
      },
    });
    const harness = createHarness(remote);
    const conversation = harness.conversation as unknown as Parameters<
      typeof submitEmployeeSessionRequest
    >[0];
    const session = harness.session as unknown as Parameters<
      typeof submitEmployeeSessionRequest
    >[1];
    const lookup = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          receipt: {
            requestId: 'req-1',
            state: 'queued',
            nativeAccepted: false,
          },
        }),
      )
      .mockResolvedValueOnce(acceptedBrowserReceipt('req-1', '打开网站'));
    vi.stubGlobal('fetch', lookup);
    const scope = harness.root.plugin((ctx) =>
      bindCancelledQueuedPromptConvergence(ctx),
    );
    await scope;
    try {
      const submit = (text: string) =>
        submitEmployeeSessionRequest(
          conversation,
          session,
          text,
          new AbortController().signal,
          browserReceiptScope,
        );
      await expect(submit('打开网站')).resolves.toEqual({
        kind: 'pending',
        requestId: 'req-1',
      });
      await expect(submit('再次打开网站')).resolves.toEqual({
        kind: 'pending',
        requestId: 'req-1',
      });
      expect(remote).toHaveBeenCalledOnce();
      await expect(submit('再次打开网站')).resolves.toEqual({
        kind: 'error',
        text: '原网址的打开请求已受理，请确认当前网址后重新提交。',
      });
      expect(remote).toHaveBeenCalledOnce();
      expect(harness.released).toEqual([]);
    } finally {
      await scope.dispose();
      vi.unstubAllGlobals();
    }
  });

  it('keeps the ID after a view abort and retires an unrecorded request before another send', async () => {
    const initial = Promise.withResolvers<unknown>();
    const remote = vi
      .fn()
      .mockImplementationOnce(() => initial.promise)
      .mockResolvedValue({ ok: true });
    const harness = createHarness(remote);
    const saved = stubReceiptStorage();
    const receipt = (state: 'queued' | 'cancelled' | 'failed') =>
      Response.json({
        receipt: { requestId: 'req-1', state, nativeAccepted: false },
      });
    const fetchReceipt = vi
      .fn()
      .mockResolvedValueOnce(receipt('queued'))
      .mockResolvedValueOnce(receipt('failed'))
      .mockResolvedValueOnce(Response.json({ receipt: null }))
      .mockResolvedValueOnce(receipt('cancelled'))
      .mockResolvedValueOnce(acceptedBrowserReceipt('req-2', '打开网站'));
    vi.stubGlobal('fetch', fetchReceipt);
    const scope = harness.root.plugin((ctx) =>
      bindCancelledQueuedPromptConvergence(ctx),
    );
    await scope;
    const submit = (session: unknown, signal = new AbortController().signal) =>
      submitEmployeeSessionRequest(
        harness.conversation as unknown as Parameters<
          typeof submitEmployeeSessionRequest
        >[0],
        session as Parameters<typeof submitEmployeeSessionRequest>[1],
        '打开网站',
        signal,
        browserReceiptScope,
      );
    try {
      const view = new AbortController();
      const sending = submit(harness.session, view.signal);
      await vi.waitFor(() => expect(remote).toHaveBeenCalledOnce());
      view.abort();
      initial.resolve({
        ok: false,
        error: { code: 'gateway/cancelled', message: 'Local wait aborted' },
      });
      await expect(sending).resolves.toEqual({
        kind: 'pending',
        requestId: 'req-1',
      });
      expect([...saved.values()]).toHaveLength(1);
      expect([...saved.values()][0]).not.toContain('打开网站');
      const remounted = { ...harness.session };
      await expect(submit(remounted)).resolves.toEqual({
        kind: 'pending',
        requestId: 'req-1',
      });
      expect(fetchReceipt).toHaveBeenCalledWith(
        '/api/v1/me/native-task-queue?threadId=thread&requestId=req-1&includeTextDigest=1&employeeInstanceId=employee',
        expect.objectContaining({ method: 'GET' }),
      );
      expect(remote).toHaveBeenCalledOnce();
      await expect(submit(remounted)).resolves.toEqual({
        kind: 'pending',
        requestId: 'req-1',
      });
      await expect(submit(remounted)).resolves.toEqual({
        kind: 'error',
        text: '原打开请求已结束，可以重新提交网址。',
      });
      expect(fetchReceipt).toHaveBeenLastCalledWith(
        '/api/v1/me/native-task-queue?threadId=thread&requestId=req-1&includeTextDigest=1&employeeInstanceId=employee&action=retire-unrecorded',
        expect.objectContaining({ method: 'POST' }),
      );
      expect(saved.size).toBe(0);
      await expect(submit(remounted)).resolves.toEqual({ kind: 'success' });
      expect(remote).toHaveBeenCalledTimes(2);
    } finally {
      await scope.dispose();
      vi.unstubAllGlobals();
    }
  });

  it.each([true, false])(
    'verifies the accepted text before closing the browser dialog (immediate reply: %s)',
    async (immediate) => {
      const remote = vi
        .fn()
        .mockResolvedValue(
          immediate
            ? { ok: true, value: { accepted: true } }
            : { ok: false, error: { code: 'gateway/unavailable' } },
        );
      const harness = createHarness(remote);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          acceptedBrowserReceipt('req-1', '队列里编辑过的请求'),
        ),
      );
      const scope = harness.root.plugin((ctx) =>
        bindCancelledQueuedPromptConvergence(ctx),
      );
      await scope;
      const submit = () =>
        submitEmployeeSessionRequest(
          harness.conversation as unknown as Parameters<
            typeof submitEmployeeSessionRequest
          >[0],
          harness.session as unknown as Parameters<
            typeof submitEmployeeSessionRequest
          >[1],
          '打开原网址',
          new AbortController().signal,
          browserReceiptScope,
        );
      try {
        if (!immediate)
          await expect(submit()).resolves.toEqual({
            kind: 'pending',
            requestId: 'req-1',
          });
        await expect(submit()).resolves.toEqual({
          kind: 'error',
          text: '队列受理的消息已更改，请确认当前网址后重新提交。',
        });
        expect(remote).toHaveBeenCalledOnce();
      } finally {
        await scope.dispose();
        vi.unstubAllGlobals();
      }
    },
  );

  it('retires a missing browser request from the blank session first-prompt tracker before retrying', async () => {
    const remote = vi.fn();
    const harness = createHarness(remote);
    Object.assign(harness.session, { getSnapshot: () => ({ blank: true }) });
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const root = {
      signal,
      target: {
        ...browserReceiptScope,
        employeeInstanceId: 'employee',
        nativeWorkspaceId: 'native-workspace',
        nativeSessionId: harness.session.sessionId,
        vmId: 'vm',
      },
    };
    const tracker = createAccountFirstPromptTracker('login', signal);
    const view = { root, signal } as ReturnType<
      EmployeeAccountSelection['getSnapshot']
    >;
    const text = '请打开 https://example.com/';
    const scope = harness.root.plugin((ctx) =>
      bindCancelledQueuedPromptConvergence(ctx, undefined, {
        tracker,
        selection: { getSnapshot: () => view } as EmployeeAccountSelection,
      }),
    );
    await scope;
    remote
      .mockImplementationOnce(async ({ requestId }) => {
        await tracker.dispatch(
          root,
          requestId,
          'rpc-1',
          async () => new Response(null, { status: 503 }),
        );
        return { ok: false, error: { code: 'gateway/unavailable' } };
      })
      .mockImplementationOnce(async ({ requestId }) => {
        const result = { ok: true, value: { accepted: true } };
        await tracker.dispatch(root, requestId, 'rpc-2', async () =>
          Response.json({
            type: 'server-response',
            rpcId: 'rpc-2',
            result,
          }),
        );
        return result;
      });
    const receipt = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ receipt: null }))
      .mockResolvedValueOnce(
        Response.json({
          receipt: {
            requestId: 'req-1',
            state: 'cancelled',
            nativeAccepted: false,
            nativeNotAccepted: true,
          },
        }),
      )
      .mockResolvedValueOnce(acceptedBrowserReceipt('req-2', text));
    vi.stubGlobal('fetch', receipt);
    const submit = () =>
      submitEmployeeSessionRequest(
        harness.conversation as unknown as Parameters<
          typeof submitEmployeeSessionRequest
        >[0],
        harness.session as unknown as Parameters<
          typeof submitEmployeeSessionRequest
        >[1],
        text,
        signal,
        {
          ...browserReceiptScope,
          onReceipt: (current) => tracker.observeReceipt(root, current),
        },
      );
    try {
      await expect(submit()).resolves.toEqual({
        kind: 'pending',
        requestId: 'req-1',
      });
      expect(tracker.read(root)).toMatchObject({
        requestId: 'req-1',
        phase: 'checking',
      });
      await expect(submit()).resolves.toMatchObject({ kind: 'error' });
      expect(tracker.draftReceipt(root, 'req-1')).toBe('rejected');
      expect(tracker.read(root)).toBeUndefined();
      expect(remote).toHaveBeenCalledOnce();
      await expect(submit()).resolves.toEqual({ kind: 'success' });
      expect(tracker.draftReceipt(root, 'req-2')).toBe('accepted');
      expect(remote).toHaveBeenCalledTimes(2);
    } finally {
      lifetime.abort();
      await scope.dispose();
      vi.unstubAllGlobals();
    }
  });

  it.each([true, false])(
    'requires a durable dismissal before a new request (blank: %s)',
    async (blank) => {
      const remote = vi
        .fn()
        .mockResolvedValueOnce({ ok: false })
        .mockResolvedValue({ ok: true });
      const harness = createHarness(remote);
      Object.assign(harness.session, { getSnapshot: () => ({ blank }) });
      const terminal = () =>
        Response.json({
          receipt: {
            requestId: 'req-1',
            state: 'failed',
            nativeAccepted: false,
            canDismissUnconfirmed: true,
          },
        });
      const fetch = vi
        .fn()
        .mockImplementationOnce(terminal)
        .mockImplementationOnce(terminal)
        .mockResolvedValueOnce(
          Response.json({
            receipt: {
              requestId: 'req-1',
              state: 'failed',
              nativeAccepted: false,
              dismissedUnconfirmed: true,
            },
          }),
        )
        .mockResolvedValueOnce(acceptedBrowserReceipt('req-2', '打开网站'));
      vi.stubGlobal('fetch', fetch);
      const scope = harness.root.plugin((ctx) =>
        bindCancelledQueuedPromptConvergence(ctx),
      );
      await scope;
      const submit = (dismissUnknownRequestId?: string) =>
        submitEmployeeSessionRequest(
          harness.conversation as unknown as Parameters<
            typeof submitEmployeeSessionRequest
          >[0],
          harness.session as unknown as Parameters<
            typeof submitEmployeeSessionRequest
          >[1],
          '打开网站',
          new AbortController().signal,
          { ...browserReceiptScope, dismissUnknownRequestId },
        );
      try {
        await expect(submit()).resolves.toEqual({
          kind: 'pending',
          requestId: 'req-1',
        });
        await expect(submit()).resolves.toEqual({
          kind: 'unconfirmed-failure',
          requestId: 'req-1',
        });
        await expect(submit('another-request')).resolves.toMatchObject({
          kind: 'error',
        });
        await expect(submit('req-1')).resolves.toMatchObject({
          kind: 'error',
          text: '已结束核对。请确认要打开的网址后重新提交。',
        });
        expect(remote).toHaveBeenCalledOnce();
        expect(fetch).toHaveBeenCalledTimes(3);
        expect(fetch.mock.calls.map(([, options]) => options.method)).toEqual([
          'GET',
          'GET',
          'POST',
        ]);
        expect(fetch).toHaveBeenLastCalledWith(
          expect.stringContaining('action=dismiss-unconfirmed'),
          expect.objectContaining({ method: 'POST' }),
        );
        await expect(submit()).resolves.toEqual({ kind: 'success' });
        expect(remote).toHaveBeenCalledTimes(2);
      } finally {
        await scope.dispose();
        vi.unstubAllGlobals();
      }
    },
  );

  it('does not dispatch if the browser cannot preserve the request ID', async () => {
    const remote = vi.fn();
    const harness = createHarness(remote);
    Object.assign(harness.session, { getSnapshot: () => ({ blank: true }) });
    const signal = new AbortController().signal;
    const begin = vi.fn();
    const tracker = {
      wasAccepted: () => false,
      read: () => undefined,
      readAuthority: () => signal,
      begin,
    } as unknown as AccountFirstPromptTracker;
    const view = {
      root: { target: { nativeSessionId: harness.session.sessionId } },
      signal,
    } as ReturnType<EmployeeAccountSelection['getSnapshot']>;
    vi.stubGlobal('sessionStorage', {
      getItem: () => null,
      setItem: () => {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      },
    });
    const scope = harness.root.plugin((ctx) =>
      bindCancelledQueuedPromptConvergence(ctx, undefined, {
        tracker,
        selection: { getSnapshot: () => view } as EmployeeAccountSelection,
      }),
    );
    await scope;
    try {
      await expect(
        submitEmployeeSessionRequest(
          harness.conversation as unknown as Parameters<
            typeof submitEmployeeSessionRequest
          >[0],
          harness.session as unknown as Parameters<
            typeof submitEmployeeSessionRequest
          >[1],
          '打开网站',
          new AbortController().signal,
          browserReceiptScope,
        ),
      ).resolves.toMatchObject({
        kind: 'error',
        text: expect.stringContaining('会话存储'),
      });
      expect(remote).not.toHaveBeenCalled();
      expect(begin).not.toHaveBeenCalled();
      expect(harness.session.getPending()).toEqual([]);
    } finally {
      await scope.dispose();
      vi.unstubAllGlobals();
    }
  });

  it('silently converges ENTRY_TASK_CANCELLED without setting promptError and releases echo and attachments', async () => {
    const harness = createHarness(async () => ({
      ok: false,
      error: {
        code: 'gateway/cancelled',
        message: 'ENTRY_TASK_CANCELLED',
        details: {},
      },
    }));
    await harness.root.plugin((ctx) => {
      bindCancelledQueuedPromptConvergence(ctx);
    });

    const conversation = harness.root.get(
      'conversation',
    ) as unknown as FakeConversationLike;
    const outcome = await conversation.sendSession(
      harness.session,
      '请整理这周的数据。',
      ['att-1'],
      'queue',
    );

    expect(outcome).toEqual({ kind: 'success' });
    expect(harness.session.getPromptError()).toBeNull();
    expect(harness.session.getPending()).toEqual([]);
    expect(harness.session.getRetired()).toEqual(['req-1']);
    expect(harness.released).toEqual([{ id: 'att-1' }]);
  });

  it('preserves failure semantics and promptError for uncertain/failed tasks', async () => {
    const harness = createHarness(async () => ({
      ok: false,
      error: {
        code: 'gateway/unavailable',
        message: 'ENTRY_ACTION_UNAVAILABLE',
        details: {},
      },
    }));
    await harness.root.plugin((ctx) => {
      bindCancelledQueuedPromptConvergence(ctx);
    });

    const conversation = harness.root.get(
      'conversation',
    ) as unknown as FakeConversationLike;
    const outcome = await conversation.sendSession(
      harness.session,
      '失败任务',
      ['att-1'],
      'queue',
    );

    expect(outcome).toEqual({ kind: 'error' });
    expect(harness.session.getPromptError()).toEqual({
      op: 'send',
      error: {
        code: 'gateway/unavailable',
        message: 'ENTRY_ACTION_UNAVAILABLE',
        details: {},
      },
    });
    expect(harness.session.getPending()).toEqual([]);
    expect(harness.released).toEqual([]);
  });

  it('does not suppress generic caller-abort gateway/cancelled errors', async () => {
    const harness = createHarness(async () => ({
      ok: false,
      error: {
        code: 'gateway/cancelled',
        message: 'client api: Remote invocation "session/prompt" was aborted',
        details: {},
      },
    }));
    await harness.root.plugin((ctx) => {
      bindCancelledQueuedPromptConvergence(ctx);
    });

    const conversation = harness.root.get(
      'conversation',
    ) as unknown as FakeConversationLike;
    const outcome = await conversation.sendSession(
      harness.session,
      '被中止的请求',
      [],
      'queue',
    );

    expect(outcome).toEqual({ kind: 'error' });
    expect(harness.session.getPromptError()).toMatchObject({
      op: 'send',
      error: {
        code: 'gateway/cancelled',
      },
    });
  });

  it('passes through direct remote.session.prompt calls outside sendSession and restores on dispose', async () => {
    const remoteFn = vi.fn(async () => ({
      ok: false,
      error: {
        code: 'gateway/cancelled',
        message: 'ENTRY_TASK_CANCELLED',
        details: {},
      },
    }));
    const harness = createHarness(remoteFn);
    const scope = harness.root.plugin((ctx) => {
      bindCancelledQueuedPromptConvergence(ctx);
    });
    await scope;

    const direct = await (
      harness.root.get('remote.session') as {
        prompt: (req: { requestId: string }) => Promise<unknown>;
      }
    ).prompt({ requestId: 'direct-1' });
    expect(direct).toEqual({
      ok: false,
      error: {
        code: 'gateway/cancelled',
        message: 'ENTRY_TASK_CANCELLED',
        details: {},
      },
    });

    await scope.dispose();
    expect(Object.hasOwn(harness.conversation, 'sendSession')).toBe(false);
    // After dispose, remote.session.prompt must behave identically to the
    // original unwrapped getter even on ENTRY_TASK_CANCELLED.
    const afterDispose = await (
      harness.root.get('remote.session') as {
        prompt: (req: { requestId: string }) => Promise<unknown>;
      }
    ).prompt({ requestId: 'req-1' });
    expect(afterDispose).toEqual({
      ok: false,
      error: {
        code: 'gateway/cancelled',
        message: 'ENTRY_TASK_CANCELLED',
        details: {},
      },
    });
  });

  it('isolates concurrent queued sends when cancelling one while the sibling succeeds', async () => {
    const resolvers = new Map<string, (value: unknown) => void>();
    const harness = createHarness(
      (req) =>
        new Promise((resolve) => {
          resolvers.set(req?.requestId ?? 'unknown', resolve);
        }),
    );
    await harness.root.plugin((ctx) => {
      bindCancelledQueuedPromptConvergence(ctx);
    });

    const conversation = harness.root.get(
      'conversation',
    ) as unknown as FakeConversationLike;
    const first = conversation.sendSession(
      harness.session,
      '排队消息 1',
      ['att-1'],
      'queue',
    );
    const second = conversation.sendSession(
      harness.session,
      '排队消息 2',
      ['att-2'],
      'queue',
    );

    expect([...resolvers.keys()]).toEqual(['req-1', 'req-2']);
    resolvers.get('req-1')!({
      ok: false,
      error: {
        code: 'gateway/cancelled',
        message: 'ENTRY_TASK_CANCELLED',
        details: {},
      },
    });
    expect(await first).toEqual({ kind: 'success' });
    expect(harness.session.getPromptError()).toBeNull();
    expect(harness.session.getPending()).toEqual(['req-2']);
    expect(harness.session.getRetired()).toEqual(['req-1']);
    expect(harness.released).toEqual([{ id: 'att-1' }]);

    resolvers.get('req-2')!({ ok: true, value: { accepted: true } });
    expect(await second).toEqual({ kind: 'success' });
    expect(harness.session.getPromptError()).toBeNull();
    expect(harness.released).toEqual([{ id: 'att-1' }]);
  });

  it('cleans up tracked request ids when submission is abandoned before prompt RPC', async () => {
    const harness = createHarness(
      async () => ({
        ok: false,
        error: {
          code: 'gateway/cancelled',
          message: 'ENTRY_TASK_CANCELLED',
          details: {},
        },
      }),
      { failBeforePrompt: true },
    );
    await harness.root.plugin((ctx) => {
      bindCancelledQueuedPromptConvergence(ctx);
    });

    const conversation = harness.root.get(
      'conversation',
    ) as unknown as FakeConversationLike;
    const outcome = await conversation.sendSession(
      harness.session,
      '附件序列化失败',
      ['att-1'],
      'queue',
    );
    expect(outcome).toEqual({ kind: 'error' });
    expect(harness.session.getRetired()).toEqual(['req-1']);

    // Reusing the abandoned requestId via direct RPC must not be intercepted.
    const direct = await (
      harness.root.get('remote.session') as {
        prompt: (req: { requestId: string }) => Promise<unknown>;
      }
    ).prompt({ requestId: 'req-1' });
    expect(direct).toEqual({
      ok: false,
      error: {
        code: 'gateway/cancelled',
        message: 'ENTRY_TASK_CANCELLED',
        details: {},
      },
    });
  });

  it('skips patching atomically when conversation.sendSession is non-configurable', async () => {
    const harness = createHarness(async () => ({
      ok: false,
      error: {
        code: 'gateway/cancelled',
        message: 'ENTRY_TASK_CANCELLED',
        details: {},
      },
    }));
    const originalPromptGetter = Object.getOwnPropertyDescriptor(
      harness.remoteSession,
      'prompt',
    )?.get;
    Object.defineProperty(harness.conversation, 'sendSession', {
      configurable: false,
      enumerable: false,
      writable: false,
      value: harness.conversation.sendSession,
    });

    await harness.root.plugin((ctx) => {
      bindCancelledQueuedPromptConvergence(ctx);
    });

    expect(
      Object.getOwnPropertyDescriptor(harness.remoteSession, 'prompt')?.get,
    ).toBe(originalPromptGetter);
  });

  it('triggers bounded enqueue burst on queued placement and skips burst on idle transcript placement', async () => {
    const events: string[] = [];
    const refreshers = new Map([
      [
        'sess-queue-1',
        {
          scheduleEnqueueBurst: (requestId: string) =>
            events.push(`burst:${requestId}`),
          cancelEnqueueBurst: (requestId: string) =>
            events.push(`cancelBurst:${requestId}`),
          refreshNow: () => events.push('refreshNow'),
        },
      ],
    ]);
    const harness = createHarness(async () => {
      events.push('rpc');
      return { ok: true, value: { accepted: true } };
    });
    let running = true;
    const sessionWithSnapshot = {
      ...harness.session,
      getSnapshot() {
        return {
          running,
          pendingSubmissions: harness.session.getPending().map((requestId) => ({
            requestId,
            placement: (running ? 'queued' : 'transcript') as
              'queued' | 'transcript',
          })),
        };
      },
    };
    await harness.root.plugin((ctx) => {
      bindCancelledQueuedPromptConvergence(ctx, refreshers);
    });

    const conversation = harness.root.get(
      'conversation',
    ) as unknown as FakeConversationLike;

    // Running session -> DSH sets placement: 'queued' -> burst MUST fire BEFORE RPC settles.
    const queuedOutcome = await conversation.sendSession(
      sessionWithSnapshot,
      '0ms 乐观入队测试',
      [],
      'queue',
    );
    expect(queuedOutcome).toEqual({ kind: 'success' });
    expect(events).toEqual([
      'burst:req-1',
      'rpc',
      'cancelBurst:req-1',
      'refreshNow',
    ]);

    // Idle session -> DSH sets placement: 'transcript' -> burst is skipped; refreshNow still runs in finally.
    events.length = 0;
    running = false;
    const idleOutcome = await conversation.sendSession(
      sessionWithSnapshot,
      '空闲首轮发送测试',
      [],
      'queue',
    );
    expect(idleOutcome).toEqual({ kind: 'success' });
    expect(events).toEqual(['rpc', 'refreshNow']);
  });
});

type FakeConversationLike = {
  sendSession(
    session: unknown,
    text: string,
    attachmentIds: readonly string[],
    mode: 'queue' | 'steer',
    signal?: AbortSignal,
    accept?: () => void,
  ): Promise<{ kind: 'success' | 'error' }>;
};
