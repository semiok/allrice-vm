import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { subscribeDEntryScopedChanges } from '@allrice/database';
import { openAccountStreamAuthority } from './account-stream-authority.js';

vi.mock('@allrice/database', () => ({
  subscribeDEntryScopedChanges: vi.fn(),
}));

function fixture() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const identity = {
    organizationId: randomUUID(),
    workspaceId: randomUUID(),
    personId: randomUUID(),
    employeeInstanceId: randomUUID(),
    employeeRevision: 1,
    employeeVersionId: randomUUID(),
    threadId: randomUUID(),
  };
  const login = randomUUID();
  const caller = new AbortController();
  let change = () => {};
  let disconnect: (error: unknown) => void = () => {};
  const close = vi.fn();
  const throughCommit = vi.fn(async () => {});
  const verify = vi.fn(async (signal: AbortSignal) => signal.throwIfAborted());
  const lost = vi.fn();
  vi.mocked(subscribeDEntryScopedChanges).mockImplementationOnce(
    async (requested, session, signal, notified, failed, threadId) => {
      expect(requested).toBe(identity);
      expect(session).toBe(login);
      expect(threadId).toBe(identity.threadId);
      expect(signal.aborted).toBe(false);
      change = notified;
      disconnect = failed;
      return { close, throughCommit };
    },
  );
  return {
    caller,
    open: (options?: Parameters<typeof openAccountStreamAuthority>[5]) =>
      openAccountStreamAuthority(
        identity,
        login,
        caller.signal,
        verify,
        lost,
        options,
      ),
    verify,
    close,
    throughCommit,
    invalidate: () => change(),
    disconnect: (error: unknown) => disconnect(error),
    lost,
  };
}

afterEach(() => vi.useRealTimers());

it('holds one verified proof while forwarding 120 ordered frames', async () => {
  const f = fixture();
  const watch = await f.open();
  try {
    for (let index = 0; index < 120; index++) {
      expect(watch.pending()).toBeUndefined();
      watch.assertCurrent();
    }
    expect(f.verify).toHaveBeenCalledTimes(1);
    expect(f.throughCommit).toHaveBeenCalledTimes(1);
  } finally {
    await watch.close();
  }
  expect(f.close).toHaveBeenCalledTimes(1);
  expect(f.lost).not.toHaveBeenCalled();
});

it.each(['employee archived', 'thread archived', 'logout', 'VM stopped'])(
  'blocks before a queued frame can leave on %s',
  async (reason) => {
    const f = fixture();
    const watch = await f.open();
    const denied = Error(reason);
    try {
      f.verify.mockRejectedValueOnce(denied);
      f.invalidate();
      expect(() => watch.assertCurrent()).toThrow('AUTHORITY_PENDING');
      await expect(watch.pending()).rejects.toBe(denied);
      expect(watch.signal.reason).toBe(denied);
      expect(f.lost).toHaveBeenCalledExactlyOnceWith(denied);
      expect(performance.now()).toBeLessThan(1_000);
    } finally {
      await watch.close();
    }
  },
);

it('stops by 950 ms when a commit hint is missing and the renewal stalls', async () => {
  const f = fixture();
  const watch = await f.open();
  let finish!: () => void;
  f.verify.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  try {
    await vi.advanceTimersByTimeAsync(649);
    watch.assertCurrent();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.verify).toHaveBeenCalledTimes(2);
    expect(() => watch.assertCurrent()).toThrow('AUTHORITY_PENDING');
    await vi.advanceTimersByTimeAsync(300);
    expect(watch.signal.aborted).toBe(true);
    expect(f.lost).toHaveBeenCalledOnce();
    expect(() => watch.assertCurrent()).toThrow('AUTHORITY_EXPIRED');
    expect(performance.now()).toBe(950);
  } finally {
    finish();
    await watch.close();
  }
});

it('pauses terminal delivery past the previous proof deadline while a timely renewal checks PostgreSQL', async () => {
  const f = fixture();
  const watch = await f.open({ pauseForRenewal: true });
  let finish!: () => void;
  f.throughCommit.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  try {
    await vi.advanceTimersByTimeAsync(1_100);
    const delivered = vi.fn(() => watch.assertCurrent());
    const waiting = watch.pending()!.then(delivered);
    expect(watch.signal.aborted).toBe(false);
    expect(() => watch.assertCurrent()).toThrow('AUTHORITY_PENDING');
    expect(delivered).not.toHaveBeenCalled();
    finish();
    await waiting;
    expect(delivered).toHaveBeenCalledOnce();
    expect(f.lost).not.toHaveBeenCalled();
  } finally {
    finish?.();
    await watch.close();
  }
});

it('keeps terminal bytes fenced when a revocation commits during a delayed renewal', async () => {
  const f = fixture();
  const watch = await f.open({ pauseForRenewal: true });
  let finish!: () => void;
  f.throughCommit.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  try {
    await vi.advanceTimersByTimeAsync(1_100);
    const denied = Error('employee archived');
    f.verify.mockRejectedValueOnce(denied);
    f.invalidate();
    const delivered = vi.fn(() => watch.assertCurrent());
    const waiting = watch.pending()!.then(delivered);
    finish();
    await expect(waiting).rejects.toBe(denied);
    expect(delivered).not.toHaveBeenCalled();
    expect(f.lost).toHaveBeenCalledExactlyOnceWith(denied);
  } finally {
    finish?.();
    await watch.close();
  }
});

it('ends a terminal renewal within its original budget even if a change requires a second read', async () => {
  const f = fixture();
  const watch = await f.open({ pauseForRenewal: true });
  let finish!: () => void;
  f.throughCommit.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  f.verify
    .mockImplementationOnce(async (signal) => signal.throwIfAborted())
    .mockImplementationOnce(
      (signal) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        }),
    );
  try {
    await vi.advanceTimersByTimeAsync(1_100);
    f.invalidate();
    finish();
    await vi.advanceTimersByTimeAsync(499);
    expect(f.verify).toHaveBeenCalledTimes(3);
    expect(() => watch.assertCurrent()).toThrow('AUTHORITY_PENDING');
    expect(f.lost).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(() => watch.assertCurrent()).toThrow('AUTHORITY_EXPIRED');
    expect(f.lost).toHaveBeenCalledOnce();
  } finally {
    finish?.();
    await watch.close();
  }
});

it('aborts delivery when its first proof stalls and joins the read', async () => {
  const f = fixture();
  let finish!: () => void;
  f.verify.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const opened = f.open();
  let settled = false;
  const result = opened.finally(() => {
    settled = true;
  });
  void result.catch(() => {});
  await vi.advanceTimersByTimeAsync(950);
  try {
    expect(f.lost).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'D_ENTRY_FOLLOW_AUTHORITY_EXPIRED' }),
    );
    expect(settled).toBe(false);
  } finally {
    finish();
  }
  await expect(result).rejects.toThrow('D_ENTRY_FOLLOW_AUTHORITY_EXPIRED');
  expect(f.close).toHaveBeenCalled();
});

it('invalidates a model delivery before a stalled subscription becomes ready', async () => {
  const f = fixture();
  let ready!: () => void;
  vi.mocked(subscribeDEntryScopedChanges)
    .mockReset()
    .mockImplementationOnce(async (_identity, _login, signal) => {
      await new Promise<void>((resolve) => {
        ready = resolve;
      });
      signal.throwIfAborted();
      throw Error('subscription should be canceled');
    });
  const opened = f.open({ boundStartup: true });
  void opened.catch(() => {});
  await vi.advanceTimersByTimeAsync(950);
  try {
    expect(f.lost).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'D_ENTRY_FOLLOW_AUTHORITY_EXPIRED' }),
    );
  } finally {
    ready();
  }
  await expect(opened).rejects.toThrow('D_ENTRY_FOLLOW_AUTHORITY_EXPIRED');
  expect(f.verify).not.toHaveBeenCalled();
});

it('shares the model startup deadline across the subscription and first proof', async () => {
  const f = fixture();
  vi.mocked(subscribeDEntryScopedChanges)
    .mockReset()
    .mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2_500));
      return { close: f.close, throughCommit: f.throughCommit };
    });
  let complete!: () => void;
  f.verify.mockImplementationOnce(
    () => new Promise<void>((resolve) => (complete = resolve)),
  );
  const opened = f.open({ modelDelivery: true });
  void opened.catch(() => {});
  try {
    await vi.advanceTimersByTimeAsync(2_999);
    expect(f.verify).toHaveBeenCalledOnce();
    expect(f.lost).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.lost).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'D_ENTRY_FOLLOW_AUTHORITY_EXPIRED' }),
    );
  } finally {
    complete?.();
    await expect(opened).rejects.toThrow('D_ENTRY_FOLLOW_AUTHORITY_EXPIRED');
  }
});

it('holds workbench delivery during multiple slow reads caused by committed changes', async () => {
  const f = fixture();
  const watch = await f.open({ workbenchDelivery: true });
  f.verify.mockImplementation(async (signal) => {
    await new Promise<void>((resolve) => setTimeout(resolve, 425));
    signal.throwIfAborted();
  });
  try {
    await vi.advanceTimersByTimeAsync(1_000);
    f.invalidate();
    await vi.advanceTimersByTimeAsync(425);
    f.invalidate();
    const deliver = vi.fn(() => watch.assertCurrent());
    const waiting = watch.pending()!.then(deliver);
    await vi.advanceTimersByTimeAsync(499);
    expect(deliver).not.toHaveBeenCalled();
    expect(() => watch.assertCurrent()).toThrow('AUTHORITY_PENDING');
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(f.verify).toHaveBeenCalledTimes(4);
    expect(deliver).toHaveBeenCalledOnce();
    expect(f.lost).not.toHaveBeenCalled();
  } finally {
    const close = watch.close();
    await vi.advanceTimersByTimeAsync(425);
    await close;
  }
});

it('does not start a queued model read after its renewal deadline', async () => {
  const f = fixture();
  const watch = await f.open({ modelDelivery: true });
  try {
    f.invalidate();
    // Simulate the renewal microtask resuming before overdue timer callbacks.
    const now = vi.spyOn(performance, 'now').mockReturnValue(3_100);
    try {
      await expect(watch.pending()).rejects.toThrow('AUTHORITY_EXPIRED');
      expect(f.verify).toHaveBeenCalledOnce();
    } finally {
      now.mockRestore();
    }
  } finally {
    await watch.close();
  }
});

it('holds model bytes until a renewed proof settles after the previous proof expires', async () => {
  const f = fixture();
  const watch = await f.open({ modelDelivery: true });
  let complete!: () => void;
  f.verify.mockImplementationOnce(
    () => new Promise<void>((resolve) => (complete = resolve)),
  );
  try {
    await vi.advanceTimersByTimeAsync(950);
    expect(() => watch.assertCurrent()).toThrow('AUTHORITY_PENDING');
    expect(watch.canDispatch()).toBe(false);
    expect(f.lost).not.toHaveBeenCalled();
    complete();
    await watch.pending();
    watch.assertCurrent();
    expect(watch.canDispatch()).toBe(true);
  } finally {
    complete?.();
    await watch.close();
  }
});

it.each([{ modelDelivery: true }, { workbenchDelivery: true }] as const)(
  'rejects an aged proof and fences a new scope change (%j)',
  async (options) => {
    const f = fixture();
    let complete!: () => void;
    f.verify.mockImplementationOnce(
      () => new Promise<void>((resolve) => (complete = resolve)),
    );
    const opened = f.open(options);
    await vi.advanceTimersByTimeAsync(1_050);
    expect(f.lost).not.toHaveBeenCalled();
    complete();
    const watch = await opened;
    try {
      expect(f.verify).toHaveBeenCalledTimes(2);
      const revoked = Error('logout after the first proof');
      f.verify.mockRejectedValueOnce(revoked);
      f.invalidate();
      expect(watch.canDispatch()).toBe(false);
      await expect(watch.pending()).rejects.toBe(revoked);
    } finally {
      await watch.close();
    }
  },
);

it('ends a completely stalled model renewal at the bounded proof wait', async () => {
  const f = fixture();
  const watch = await f.open({ modelDelivery: true });
  let complete!: () => void;
  f.verify.mockImplementationOnce(
    () => new Promise<void>((resolve) => (complete = resolve)),
  );
  try {
    await vi.advanceTimersByTimeAsync(3_649);
    expect(f.lost).not.toHaveBeenCalled();
    expect(watch.canDispatch()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.lost).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'D_ENTRY_FOLLOW_AUTHORITY_EXPIRED' }),
    );
  } finally {
    complete?.();
    await watch.close();
  }
});

it('retires immediately on a disconnected commit feed', async () => {
  const f = fixture();
  const watch = await f.open();
  const error = Error('listener disconnected');
  f.disconnect(error);
  expect(() => watch.assertCurrent()).toThrow(error);
  await watch.close();
  expect(f.close).toHaveBeenCalledOnce();
  expect(f.lost).toHaveBeenCalledExactlyOnceWith(error);
});

it('retires immediately with the original document', async () => {
  const next = fixture();
  const document = await next.open();
  next.caller.abort(Error('document retired'));
  expect(() => document.assertCurrent()).toThrow('document retired');
  await document.close();
  expect(next.close).toHaveBeenCalledOnce();
  expect(next.lost).not.toHaveBeenCalled();
});

it('schedules a successful but slow renewal relative to the last check start', async () => {
  const f = fixture();
  f.verify.mockImplementation(
    (signal) =>
      new Promise<void>((resolve, reject) => {
        setTimeout(
          () => (signal.aborted ? reject(signal.reason) : resolve()),
          175,
        );
      }),
  );
  const opening = f.open();
  await vi.advanceTimersByTimeAsync(175);
  const watch = await opening;
  try {
    await vi.advanceTimersByTimeAsync(650);
    expect(f.verify).toHaveBeenCalledTimes(2);
    watch.assertCurrent();
    expect(f.lost).not.toHaveBeenCalled();
  } finally {
    await watch.close();
  }
});
