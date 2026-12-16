import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { subscribeDEntryScopedChanges } from '@allrice/database';
import type * as AccountDatabase from '@allrice/database';
import { openAccountStreamAuthority } from './account-stream-authority.js';
import { FollowAuthorityPending } from './follow-authority.js';

vi.mock('@allrice/database', async (actual) => ({
  ...(await actual<typeof AccountDatabase>()),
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

it.each([{ modelDelivery: true }, { workbenchDelivery: true }] as const)(
  'waits through a slow subscription before using its first fresh proof (%j)',
  async (options) => {
    const f = fixture();
    vi.mocked(subscribeDEntryScopedChanges)
      .mockReset()
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 4_000));
        return { close: f.close, throughCommit: f.throughCommit };
      });
    const opened = f.open(options);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(f.verify).not.toHaveBeenCalled();
    expect(f.lost).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const watch = await opened;
    try {
      expect(f.verify).toHaveBeenCalledOnce();
      expect(watch.canDispatch()).toBe(true);
    } finally {
      await watch.close();
    }
  },
);

it('holds workbench delivery during multiple slow reads caused by committed changes', async () => {
  const f = fixture();
  const watch = await f.open({ workbenchDelivery: true });
  f.verify.mockImplementation(async (signal) => {
    await new Promise<void>((resolve) => setTimeout(resolve, 425));
    signal.throwIfAborted();
  });
  try {
    await vi.advanceTimersByTimeAsync(1_300);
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

it('pauses a delivery when a new proof is needed at the actual write edge', async () => {
  const f = fixture();
  const watch = await f.open({ workbenchDelivery: true });
  const delivered = vi.fn();
  let calls = 0;
  try {
    await watch.deliver(async (assertObserved, waited) => {
      if (++calls === 1) {
        expect(waited).toBe(false);
        f.invalidate();
      } else {
        expect(waited).toBe(true);
      }
      assertObserved();
      delivered();
    });
    expect(delivered).toHaveBeenCalledOnce();
    expect(f.verify).toHaveBeenCalledTimes(2);
  } finally {
    await watch.close();
  }
});

it('realigns slow Worker and Guest observations that otherwise never overlap', async () => {
  const f = fixture();
  f.verify.mockImplementation(async (signal) => {
    await new Promise<void>((resolve) => setTimeout(resolve, 600));
    signal.throwIfAborted();
  });
  const opened = f.open({ workbenchDelivery: true });
  await vi.advanceTimersByTimeAsync(600);
  const watch = await opened;
  const send = vi.fn();
  try {
    const result = watch.deliver(async (guard) => {
      // Guest catalog starts at 450 and renews on the same 950 ms
      // cadence, with each read consuming 600 ms of its own window.
      const start = 450 + 950 * Math.floor((performance.now() - 450) / 950);
      const wait = start + 600 - performance.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      expect(performance.now()).toBeLessThan(start + 950);
      guard(true);
      send();
    });
    await vi.advanceTimersByTimeAsync(949);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(send).toHaveBeenCalledOnce();
    expect(f.verify).toHaveBeenCalledTimes(3);
    expect(f.lost).not.toHaveBeenCalled();
  } finally {
    const close = watch.close();
    await vi.advanceTimersByTimeAsync(600);
    await close;
  }
});

it.each([false, true])(
  'uses a completed periodic Worker proof only without a concurrent authority change (%s)',
  async (changed) => {
    const f = fixture();
    f.verify.mockImplementation(async (signal) => {
      await new Promise<void>((resolve) => setTimeout(resolve, 300));
      signal.throwIfAborted();
    });
    const opened = f.open({ workbenchDelivery: true });
    await vi.advanceTimersByTimeAsync(450);
    const watch = await opened;
    const send = vi.fn();
    const delivery = new AbortController();
    try {
      const result = watch.deliver(async (guard) => {
        // Simulate a real Guest confirmation across 75 ms on each wire leg.
        // Its first reply arrives at t=1270, after Worker renewed at t=1250.
        const arrival = performance.now() + 75;
        const start = 495 + 950 * Math.floor((arrival - 495) / 950);
        const response = Math.max(arrival, start + 700) + 75;
        await new Promise((resolve) =>
          setTimeout(resolve, response - performance.now()),
        );
        if (performance.now() >= start + 950 - 75)
          throw new FollowAuthorityPending();
        guard(true);
        send();
      }, delivery.signal);
      await vi.advanceTimersByTimeAsync(200);
      if (changed) f.invalidate();
      await vi.advanceTimersByTimeAsync(620);
      expect(send).toHaveBeenCalledTimes(changed ? 0 : 1);
      if (changed) await vi.advanceTimersByTimeAsync(950);
      await result;
      expect(send).toHaveBeenCalledOnce();
      expect(f.lost).not.toHaveBeenCalled();
    } finally {
      delivery.abort();
      const close = watch.close();
      await vi.advanceTimersByTimeAsync(1_200);
      await close;
    }
  },
);

it('holds model bytes until a renewed proof settles after the previous proof expires', async () => {
  const f = fixture();
  const watch = await f.open({ modelDelivery: true });
  let complete!: () => void;
  f.verify.mockImplementationOnce(
    () => new Promise<void>((resolve) => (complete = resolve)),
  );
  try {
    await vi.advanceTimersByTimeAsync(949);
    expect(watch.canDispatch()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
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

it('allows a canceled gateway permit to stop waiting while the authority still joins its read', async () => {
  const f = fixture();
  const watch = await f.open({ modelDelivery: true });
  let release!: () => void;
  f.verify.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const permit = new AbortController();
  const canceled = Error('permit closed');
  try {
    await vi.advanceTimersByTimeAsync(950);
    const wait = watch.pending(permit.signal);
    expect(wait).toBeDefined();
    permit.abort(canceled);
    await expect(wait).rejects.toBe(canceled);
    expect(watch.signal.aborted).toBe(false);
    let joined = false;
    const close = watch.close().then(() => {
      joined = true;
    });
    await Promise.resolve();
    expect(joined).toBe(false);
    release();
    await close;
  } finally {
    release?.();
    await watch.close();
  }
});

it('joins 13 waiters to one expired proof read and fences preparations across a settled change', async () => {
  const f = fixture();
  const watch = await f.open({ modelDelivery: true });
  let finish!: () => void;
  f.verify.mockImplementationOnce(
    () => new Promise<void>((resolve) => (finish = resolve)),
  );
  try {
    const prepared = watch.firstWriteProof();
    await vi.advanceTimersByTimeAsync(949);
    expect(prepared()).toMatchObject({
      ageMs: 949,
      remainingMs: 1,
      pending: false,
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(prepared()).toEqual({
      reason: 'proof_expired',
      ageMs: 950,
      remainingMs: 0,
      pending: true,
      changePending: false,
    });
    const waiting = Array.from({ length: 13 }, () => watch.pending());
    expect(waiting.every(Boolean)).toBe(true);
    finish();
    await Promise.all(waiting);
    expect(f.verify).toHaveBeenCalledTimes(2);
    expect(prepared().reason).toBeUndefined();
    f.invalidate();
    expect(prepared()).toMatchObject({
      reason: 'proof_changed',
      changePending: true,
    });
    await watch.pending();
    expect(prepared()).toMatchObject({
      reason: 'proof_changed',
      changePending: false,
    });
    expect(watch.firstWriteProof()().reason).toBeUndefined();
    expect(f.verify).toHaveBeenCalledTimes(3);
  } finally {
    finish?.();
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

it.each([{ modelDelivery: true }, { workbenchDelivery: true }] as const)(
  'keeps delivery paused past three seconds and resumes from fresh proof (%j)',
  async (options) => {
    const f = fixture();
    const watch = await f.open(options);
    let complete!: () => void;
    f.verify.mockImplementationOnce(
      () => new Promise<void>((resolve) => (complete = resolve)),
    );
    const delivered = vi.fn();
    try {
      await vi.advanceTimersByTimeAsync(950);
      const sending = watch.deliver(async (assertObserved) => {
        assertObserved();
        delivered();
      });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(f.lost).not.toHaveBeenCalled();
      expect(watch.canDispatch()).toBe(false);
      expect(delivered).not.toHaveBeenCalled();
      complete();
      await sending;
      expect(f.verify).toHaveBeenCalledTimes(3);
      expect(delivered).toHaveBeenCalledOnce();
    } finally {
      complete?.();
      await watch.close();
    }
  },
);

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

it('reads the exact grant again after the scoped commit feed reconnects', async () => {
  const f = fixture();
  const watch = await f.open({ workbenchDelivery: true });
  const afterReconnect = vi.fn(async () => {});
  const restoredClose = vi.fn();
  vi.mocked(subscribeDEntryScopedChanges)
    .mockRejectedValueOnce(Error('Connection terminated unexpectedly'))
    .mockImplementationOnce(async () => ({
      close: restoredClose,
      throughCommit: afterReconnect,
    }));
  try {
    const revoked = Error('login revoked while the feed was offline');
    f.verify.mockResolvedValueOnce(undefined).mockRejectedValueOnce(revoked);
    f.disconnect(Error('temporary listener disconnect'));
    expect(watch.canDispatch()).toBe(false);
    const delivered = vi.fn();
    await expect(
      watch.deliver(async (assertObserved) => {
        assertObserved();
        delivered();
      }),
    ).rejects.toBe(revoked);
    expect(delivered).not.toHaveBeenCalled();
    expect(afterReconnect).not.toHaveBeenCalled();
    expect(f.close).toHaveBeenCalledOnce();
  } finally {
    await watch.close();
  }
  expect(restoredClose).toHaveBeenCalledOnce();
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

it.each([
  { duration: 500, nextRead: 950 },
  { duration: 700, nextRead: 950 },
])(
  'lets a successful $duration ms proof complete a slow dispatch check',
  async ({ duration, nextRead }) => {
    const f = fixture();
    f.verify.mockImplementation(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, duration));
    });
    const opening = f.open({ modelDelivery: true });
    await vi.advanceTimersByTimeAsync(duration);
    const watch = await opening;
    try {
      expect(watch.canDispatch()).toBe(true);
      await vi.advanceTimersByTimeAsync(nextRead - duration - 1);
      expect(watch.canDispatch()).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(watch.canDispatch()).toBe(false);
      expect(f.verify).toHaveBeenCalledTimes(2);
    } finally {
      const closed = watch.close();
      await vi.advanceTimersByTimeAsync(duration);
      await closed;
    }
  },
);
