import { afterEach, expect, it, vi } from 'vitest';
import {
  accountFirstPromptDisplayPhase,
  createAccountFirstPromptTracker,
} from './account-first-prompt';
import type { AccountWorkbenchRoot } from './account-workbench';

function fixture(
  blankState?: Parameters<typeof createAccountFirstPromptTracker>[2],
  onLoginRequired?: () => void,
) {
  const grant = new AbortController();
  const login = new AbortController();
  const root: AccountWorkbenchRoot = {
    signal: grant.signal,
    target: {
      organizationId: 'org',
      personId: 'viewer',
      workspaceId: 'workspace',
      employeeInstanceId: 'employee',
      nativeWorkspaceId: 'native-workspace',
      nativeSessionId: 'native-session',
      vmId: 'vm',
      threadId: 'thread',
    },
  };
  const tracker = createAccountFirstPromptTracker(
    'current-login',
    login.signal,
    blankState,
    onLoginRequired,
  );
  return { tracker, root, grant, login };
}
afterEach(() => vi.unstubAllGlobals());

it('dismisses a recovered unknown first prompt with its original ID and server proof', async () => {
  const blankState = vi.fn();
  const { tracker, root, grant } = fixture(blankState);
  const receipt = {
    requestId: 'original',
    state: 'failed',
    nativeAccepted: false,
  };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ receipt: { ...receipt, canDismissUnconfirmed: true } }),
    )
    .mockResolvedValueOnce(
      Response.json({ receipt: { ...receipt, dismissedUnconfirmed: true } }),
    );
  vi.stubGlobal('fetch', fetch);
  tracker.restoreIntent(root, 'original');
  await tracker.reconcile(root, grant.signal);
  expect(tracker.read(root)).toMatchObject({
    phase: 'checking',
    canDismissUnconfirmed: true,
  });
  expect(tracker.begin(root, 'new-before-dismissal', '下一条')).toBe(false);
  expect(fetch).toHaveBeenCalledOnce();
  await tracker.reconcile(root, grant.signal, 'dismiss-unconfirmed');
  expect(fetch).toHaveBeenLastCalledWith(
    '/api/v1/me/native-task-queue?threadId=thread&requestId=original&action=dismiss-unconfirmed',
    expect.objectContaining({ method: 'POST' }),
  );
  expect(tracker.read(root)).toBeUndefined();
  expect(blankState).toHaveBeenLastCalledWith(root, 'retired', 'original');
  expect(tracker.begin(root, 'new-after-dismissal', '下一条')).toBe(true);
});

it.each([401, 403, 404, 410])(
  'distinguishes login expiry from withdrawal while reading a receipt (%s)',
  async (status) => {
    const signIn = vi.fn();
    const { tracker, root, login } = fixture(undefined, () => {
      signIn();
      login.abort('sign-in');
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status })),
    );
    tracker.restoreIntent(root, 'original');
    await tracker.reconcile(root, root.signal);
    expect(signIn).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
    if (status === 401) expect(login.signal.reason).toBe('sign-in');
    else {
      expect(login.signal.aborted).toBe(false);
      expect(tracker.readAuthority(root).aborted).toBe(true);
    }
  },
);

it('keeps the four-second notice deadline separate from receipt checking', async () => {
  const { tracker, root } = fixture();
  const readClock = vi.spyOn(performance, 'now').mockReturnValue(10_000);
  try {
    expect(tracker.begin(root, 'original', '保存这条问题')).toBe(true);
    expect(tracker.read(root)).toMatchObject({
      phase: 'sending',
      checkingNoticeAt: 14_000,
    });
    readClock.mockReturnValue(10_001);
    await tracker.dispatch(
      root,
      'original',
      'rpc',
      async () => new Response(null, { status: 503 }),
    );
    expect(tracker.read(root)).toMatchObject({
      phase: 'checking',
      checkingNoticeAt: 14_000,
    });
  } finally {
    readClock.mockRestore();
  }
});

it('returns a definitively rejected first question to the draft and permits another attempt', async () => {
  const blankState = vi.fn();
  const { tracker, root } = fixture(blankState);
  tracker.begin(root, 'original', '第一次提问');
  await tracker.dispatch(
    root,
    'original',
    'rpc',
    async () => new Response(null, { status: 413 }),
  );
  expect(tracker.finish(root, 'original')).toBe(false);
  expect(tracker.read(root)).toMatchObject({
    phase: 'rejected',
    text: '第一次提问',
  });
  expect(blankState).toHaveBeenLastCalledWith(root, 'retired', 'original');
  expect(tracker.begin(root, 'another', '修改后提问')).toBe(true);
});

it('keeps the first draft and does not send when recording its intent aborts', async () => {
  const { tracker, root } = fixture(async (_root, phase, requestId) => {
    if (phase === 'sending' && requestId === 'original')
      throw new DOMException(
        'Storage transaction aborted',
        'QuotaExceededError',
      );
  });
  const send = vi.fn(async () => new Response(null, { status: 413 }));
  expect(tracker.begin(root, 'original', '保留在草稿里的问题')).toBe(true);
  await expect(
    tracker.dispatch(root, 'original', 'rpc', send),
  ).rejects.toMatchObject({
    name: 'QuotaExceededError',
  });
  expect(tracker.finish(root, 'original')).toBe(false);
  expect(tracker.read(root)).toMatchObject({
    phase: 'rejected',
    text: '保留在草稿里的问题',
  });
  expect((await tracker.dispatch(root, 'original', 'rpc', send)).status).toBe(
    409,
  );
  expect(send).not.toHaveBeenCalled();

  expect(tracker.begin(root, 'retry', '保留在草稿里的问题')).toBe(true);
  await tracker.dispatch(root, 'retry', 'rpc2', send);
  expect(send).toHaveBeenCalledOnce();
});

it('preserves an unresolved first question and checks its exact receipt without sending again', async () => {
  const { tracker, root, grant } = fixture();
  const send = vi.fn(async () => {
    throw new TypeError('response lost');
  });
  tracker.begin(root, 'original', '保存这条问题');
  await expect(tracker.dispatch(root, 'original', 'rpc', send)).rejects.toThrow(
    'response lost',
  );
  expect(tracker.finish(root, 'original')).toBe(false);
  expect(tracker.begin(root, 'different', '不可重发')).toBe(false);
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ receipt: null }))
    .mockResolvedValueOnce(
      Response.json({
        receipt: {
          requestId: 'original',
          state: 'failed',
          nativeAccepted: true,
        },
      }),
    );
  vi.stubGlobal('fetch', fetch);
  await tracker.reconcile(root, new AbortController().signal);
  expect(tracker.read(root)).toMatchObject({
    phase: 'checking',
    text: '保存这条问题',
  });
  await tracker.reconcile(root, new AbortController().signal);
  expect(fetch).toHaveBeenLastCalledWith(
    '/api/v1/me/native-task-queue?threadId=thread&requestId=original',
    expect.objectContaining({
      headers: expect.objectContaining({
        'x-allrice-expected-session-id': 'current-login',
        'x-allrice-expected-viewer-id': 'viewer',
      }),
    }),
  );
  expect(tracker.read(root)).toMatchObject({
    phase: 'failed',
    requestId: 'original',
    text: '保存这条问题',
  });
  expect(send).toHaveBeenCalledOnce();
  grant.abort();
  expect(tracker.read(root)).toBeUndefined();
});

it('does not restore a duplicate draft when the native message beats a lost send response', async () => {
  const { tracker, root } = fixture();
  tracker.begin(root, 'original', '已记入历史');
  await expect(
    tracker.dispatch(root, 'original', 'rpc', async () => {
      tracker.observed(root, 'original');
      throw Error('disconnected');
    }),
  ).rejects.toThrow('disconnected');
  expect(tracker.finish(root, 'original')).toBe(true);
  expect(tracker.read(root)).toBeUndefined();
});

it('notifies the draft handoff when native intake is seen during receipt checking', async () => {
  const { tracker, root } = fixture();
  tracker.begin(root, 'original', '保留首问');
  await tracker.dispatch(
    root,
    'original',
    'rpc',
    async () => new Response(null, { status: 503 }),
  );
  const accepted = vi.fn(() => tracker.wasAccepted(root));
  const stop = tracker.subscribe(accepted);
  tracker.observed(root, 'original');
  tracker.observed(root, 'original');
  expect(accepted).toHaveBeenCalledOnce();
  expect(accepted).toHaveReturnedWith(true);
  expect(tracker.read(root)?.phase).toBe('checking');
  stop();
});

it('keeps a received first question eligible for receipt checking until its same request fails', async () => {
  const { tracker, root } = fixture();
  tracker.restore(root, {
    requestId: 'original',
    text: '确认首条消息结果',
    state: 'running',
    nativeAccepted: true,
  });
  tracker.restore(root, {
    requestId: 'original',
    text: '确认首条消息结果',
    state: 'uncertain',
    nativeAccepted: true,
  });
  tracker.observed(root, 'original');
  tracker.restore(root, {
    requestId: 'unrelated',
    text: '其他任务',
    state: 'failed',
    nativeAccepted: true,
  });
  expect(tracker.read(root)).toMatchObject({
    requestId: 'original',
    phase: 'checking',
  });
  const fetch = vi.fn(async () =>
    Response.json({
      receipt: { requestId: 'original', state: 'failed', nativeAccepted: true },
    }),
  );
  vi.stubGlobal('fetch', fetch);
  await tracker.reconcile(root, new AbortController().signal);
  expect(tracker.read(root)).toMatchObject({
    requestId: 'original',
    phase: 'failed',
    confirmedFailure: true,
  });
  for (const state of ['uncertain', 'running'] as const) {
    expect(
      accountFirstPromptDisplayPhase(tracker.read(root), {
        requestId: 'original',
        state,
        nativeAccepted: true,
      }),
    ).toBe('failed');
  }
  expect(tracker.wasAccepted(root)).toBe(true);
  expect(fetch).toHaveBeenCalledOnce();
});

it.each(['uncertain', 'recovering'] as const)(
  'keeps the same first prompt under %s receipt checking when its late send response arrives',
  async (state) => {
    const { tracker, root } = fixture();
    let resolveReply!: (response: Response) => void;
    const reply = new Promise<Response>((resolve) => {
      resolveReply = resolve;
    });
    const send = vi.fn(() => reply);
    const text = '保留同一条首问';
    expect(tracker.begin(root, 'original', text)).toBe(true);
    const dispatched = tracker.dispatch(root, 'original', 'rpc', send);
    tracker.observed(root, 'original');
    tracker.restore(root, {
      requestId: 'original',
      text,
      state,
      nativeAccepted: true,
    });
    const duringSend = tracker.read(root)?.phase;
    resolveReply(
      Response.json({
        type: 'server-response',
        rpcId: 'rpc',
        result: { ok: true, value: { accepted: true } },
      }),
    );
    await dispatched;
    expect(duringSend).toBe('checking');
    expect(tracker.finish(root, 'original')).toBe(true);
    expect(tracker.read(root)).toMatchObject({
      requestId: 'original',
      phase: 'checking',
    });

    const fetch = vi.fn(async () =>
      Response.json({
        receipt: {
          requestId: 'original',
          state: 'failed',
          nativeAccepted: true,
        },
      }),
    );
    vi.stubGlobal('fetch', fetch);
    await tracker.reconcile(root, new AbortController().signal);
    expect(tracker.read(root)).toMatchObject({
      requestId: 'original',
      phase: 'failed',
      confirmedFailure: true,
    });
    expect(send).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
  },
);

it('withdraws a recovered body with the queue grant and refuses to restore it again', () => {
  const { tracker, root } = fixture();
  const receipt = {
    requestId: 'recovered',
    text: '已经从队列恢复的原问题',
    state: 'failed',
    nativeAccepted: true,
  } as const;
  tracker.restore(root, receipt);
  expect(tracker.read(root)?.text).toBe(receipt.text);
  tracker.withdraw(root);
  expect(tracker.readAuthority(root).aborted).toBe(true);
  expect(tracker.read(root)).toBeUndefined();
  tracker.restore(root, receipt);
  expect(tracker.read(root)).toBeUndefined();
});

it('restores an asynchronously confirmed no-effect response as a rejected draft', async () => {
  const { tracker, root } = fixture();
  tracker.begin(root, 'original', '原问题仍可编辑');
  await tracker.dispatch(root, 'original', 'rpc', async () =>
    Response.json({
      type: 'server-response',
      rpcId: 'rpc',
      result: { ok: false, error: { message: 'ENTRY_PROMPT_NOT_ACCEPTED' } },
    }),
  );
  expect(tracker.finish(root, 'original')).toBe(false);
  expect(tracker.read(root)).toMatchObject({
    phase: 'rejected',
    text: '原问题仍可编辑',
  });
});

it('reconciles the Worker-confirmed earlier prompt and keeps the later draft', async () => {
  const mark = vi.fn();
  const { tracker, root } = fixture(mark);
  const fetch = vi.fn(async () =>
    Response.json({
      receipt: {
        requestId: 'original',
        state: 'succeeded',
        nativeAccepted: true,
      },
    }),
  );
  vi.stubGlobal('fetch', fetch);
  expect(tracker.begin(root, 'later', '另一页的草稿')).toBe(true);
  await tracker.dispatch(root, 'later', 'rpc', async () =>
    Response.json({
      type: 'server-response',
      rpcId: 'rpc',
      result: {
        ok: false,
        error: {
          message: 'ENTRY_INITIAL_PROMPT_UNRESOLVED',
          details: { requestId: 'original' },
        },
      },
    }),
  );
  expect(tracker.finish(root, 'later')).toBe(false);
  expect(tracker.read(root)).toEqual({
    phase: 'rejected',
    requestId: 'later',
    text: '另一页的草稿',
    checkingNoticeAt: expect.any(Number),
  });
  expect(mark).toHaveBeenCalledWith(root, 'checking', 'original', 'later');
  await vi.waitFor(() =>
    expect(mark).toHaveBeenLastCalledWith(root, 'accepted', 'original'),
  );
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledWith(
    '/api/v1/me/native-task-queue?threadId=thread&requestId=original',
    expect.anything(),
  );
});

it('preserves the draft when an earlier prompt belongs to another login', async () => {
  const mark = vi.fn();
  const { tracker, root } = fixture(mark);
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  expect(tracker.begin(root, 'later', '另一个登录会话的草稿')).toBe(true);
  await tracker.dispatch(root, 'later', 'rpc', async () =>
    Response.json({
      type: 'server-response',
      rpcId: 'rpc',
      result: {
        ok: false,
        error: { message: 'ENTRY_INITIAL_PROMPT_UNRESOLVED', details: {} },
      },
    }),
  );
  expect(tracker.finish(root, 'later')).toBe(false);
  expect(tracker.read(root)).toMatchObject({
    phase: 'rejected',
    text: '另一个登录会话的草稿',
  });
  expect(mark).toHaveBeenLastCalledWith(root, 'retired', 'later');
  await tracker.reconcile(root, new AbortController().signal);
  expect(fetch).not.toHaveBeenCalled();
  expect(tracker.begin(root, 'retry', '另一个登录会话的草稿')).toBe(true);
});

it('ends the shared intent on direct cancellation or recovery of the exact durable receipt', async () => {
  const mark = vi.fn();
  const { tracker, root } = fixture(mark);
  tracker.begin(root, 'original', '已取消的问题');
  await tracker.dispatch(root, 'original', 'rpc', async () =>
    Response.json({
      type: 'server-response',
      rpcId: 'rpc',
      result: { ok: false, error: { message: 'ENTRY_TASK_CANCELLED' } },
    }),
  );
  expect(mark).toHaveBeenLastCalledWith(root, 'retired', 'original');
  expect(tracker.wasAccepted(root)).toBe(false);
  expect(tracker.read(root)).toBeUndefined();

  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        receipt: {
          requestId: 'lost',
          state: 'succeeded',
          nativeAccepted: true,
        },
      }),
    ),
  );
  tracker.reconcileIntent(root, 'lost');
  await vi.waitFor(() =>
    expect(mark).toHaveBeenLastCalledWith(root, 'accepted', 'lost'),
  );
});

it('continues checking a failed ticket without a native refusal, then accepts only the original receipt', async () => {
  const blankState = vi.fn();
  const { tracker, root } = fixture(blankState);
  tracker.begin(root, 'original', '保存这条问题');
  let finishTransport!: (response: Response) => void;
  const transport = new Promise<Response>((resolve) => {
    finishTransport = resolve;
  });
  const dispatch = tracker.dispatch(root, 'original', 'rpc', () => transport);
  tracker.restore(root, {
    requestId: 'original',
    text: '保存这条问题',
    state: 'failed',
    nativeAccepted: false,
  });
  expect(tracker.read(root)?.phase).toBe('checking');
  expect(tracker.draftReceipt(root, 'original')).toBeUndefined();
  expect(tracker.begin(root, 'retry', '原请求仍在核对')).toBe(false);
  expect(blankState).not.toHaveBeenCalledWith(root, 'retired', 'original');
  tracker.observed(root, 'original');
  expect(tracker.draftReceipt(root, 'original')).toBe('accepted');
  expect(tracker.draftReceipt(root, 'another')).toBeUndefined();
  finishTransport(new Response(null, { status: 503 }));
  await dispatch;
  expect(tracker.draftReceipt(root, 'original')).toBe('accepted');
});

it('distinguishes a confirmed cancellation from rejection and allows a fresh attempt', async () => {
  const { tracker, root } = fixture();
  tracker.begin(root, 'original', '被取消的问题');
  await tracker.dispatch(root, 'original', 'rpc', async () =>
    Response.json({
      type: 'server-response',
      rpcId: 'rpc',
      result: { ok: false, error: { message: 'ENTRY_TASK_CANCELLED' } },
    }),
  );
  expect(tracker.read(root)).toBeUndefined();
  expect(tracker.draftReceipt(root, 'original')).toBe('cancelled');
  tracker.restore(root, {
    requestId: 'original',
    text: '被取消的问题',
    state: 'queued',
    nativeAccepted: false,
  });
  expect(tracker.read(root)).toBeUndefined();
  expect(tracker.begin(root, 'retry', '新首问')).toBe(true);
});

it('treats a retired unrecorded prompt as never accepted and ignores a stale receipt', async () => {
  const { tracker, root, grant } = fixture();
  expect(tracker.begin(root, 'original', '尚未入队的问题')).toBe(true);
  await tracker.dispatch(
    root,
    'original',
    'rpc',
    async () => new Response(null, { status: 503 }),
  );
  const fetch = vi.fn(async () =>
    Response.json({
      receipt: {
        requestId: 'original',
        state: 'cancelled',
        nativeAccepted: false,
        nativeNotAccepted: true,
      },
    }),
  );
  vi.stubGlobal('fetch', fetch);
  await tracker.reconcile(root, grant.signal, 'retire-unrecorded');
  expect(fetch).toHaveBeenCalledWith(
    expect.stringContaining('requestId=original&action=retire-unrecorded'),
    expect.objectContaining({ method: 'POST' }),
  );
  expect(tracker.draftReceipt(root, 'original')).toBe('rejected');
  tracker.restore(root, {
    requestId: 'original',
    text: '尚未入队的问题',
    state: 'queued',
    nativeAccepted: false,
  });
  expect(tracker.read(root)).toBeUndefined();
  expect(tracker.finish(root, 'original')).toBe(false);
  expect(tracker.begin(root, 'retry', '尚未入队的问题')).toBe(true);
});

it('coalesces the transport-end read with a remount and ignores replies after login or root loss', async () => {
  for (const revoke of ['login', 'grant'] as const) {
    const { tracker, root, grant, login } = fixture();
    const transport = vi.fn(async () => new Response(null, { status: 503 }));
    tracker.begin(root, 'original', '保留原始草稿');
    await tracker.dispatch(root, 'original', 'rpc', transport);
    tracker.finish(root, 'original');
    let answerReceipt!: (response: Response) => void;
    const late = new Promise<Response>((resolve) => {
      answerReceipt = resolve;
    });
    const fetch = vi.fn(() => late);
    vi.stubGlobal('fetch', fetch);
    const dock = new AbortController();
    const pending = tracker.reconcile(root, dock.signal);
    dock.abort();
    const remount = tracker.reconcileAfterTransport(root, 'original');
    expect(fetch).toHaveBeenCalledOnce();
    expect(tracker.begin(root, 'duplicate', '不能重发')).toBe(false);
    ({ login, grant })[revoke].abort();
    answerReceipt(
      Response.json({
        receipt: {
          requestId: 'original',
          state: 'succeeded',
          nativeAccepted: true,
        },
      }),
    );
    await Promise.all([pending, remount]);
    expect(tracker.draftReceipt(root, 'original')).toBeUndefined();
    expect(tracker.read(root)).toBeUndefined();
    expect(transport).toHaveBeenCalledOnce();
  }
});

it('checks the exact terminal receipt at transport end even without a queue component', async () => {
  const { tracker, root, grant } = fixture();
  const transport = vi.fn(async () => new Response(null, { status: 503 }));
  tracker.begin(root, 'original', '保留原始草稿');
  await tracker.dispatch(root, 'original', 'rpc', transport);
  tracker.finish(root, 'original');
  const fetch = vi.fn(async () =>
    Response.json({
      receipt: {
        requestId: 'original',
        state: 'succeeded',
        nativeAccepted: true,
      },
    }),
  );
  vi.stubGlobal('fetch', fetch);
  await tracker.reconcileAfterTransport(root, 'original');
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    '/api/v1/me/native-task-queue?threadId=thread&requestId=original',
    expect.objectContaining({ method: 'GET' }),
  );
  expect(tracker.draftReceipt(root, 'original')).toBe('accepted');
  expect(transport).toHaveBeenCalledOnce();
  grant.abort();
});

it('reports one failed retirement for concurrent clicks without unlocking the original request', async () => {
  const { tracker, root, grant } = fixture();
  tracker.begin(root, 'original', '保留原始草稿');
  await tracker.dispatch(
    root,
    'original',
    'rpc',
    async () => new Response(null, { status: 503 }),
  );
  let answerRetirement!: (response: Response) => void;
  const reply = new Promise<Response>((resolve) => {
    answerRetirement = resolve;
  });
  const fetch = vi.fn(() => reply);
  vi.stubGlobal('fetch', fetch);
  const first = tracker.reconcile(root, grant.signal, 'retire-unrecorded');
  const duplicate = tracker.reconcile(root, grant.signal, 'retire-unrecorded');
  expect(first).toBe(duplicate);
  answerRetirement(new Response(null, { status: 503 }));
  await expect(first).rejects.toThrow('prompt_retirement_unavailable');
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    '/api/v1/me/native-task-queue?threadId=thread&requestId=original&action=retire-unrecorded',
    expect.objectContaining({ method: 'POST' }),
  );
  expect(tracker.read(root)).toMatchObject({
    requestId: 'original',
    phase: 'checking',
    text: '保留原始草稿',
  });
  expect(tracker.begin(root, 'duplicate', '仍不能重发')).toBe(false);
});
