import { expect, it, vi } from 'vitest';
import type { RequestContext } from '@allrice/contracts';
import type { DEntryPrincipalIssue } from '@allrice/d-entry-principal/types';
import { once } from 'node:events';
import {
  joinFailedAccountPrompt,
  withAccountPromptScope,
} from './account-prompt-scope.js';
import { deferredPromptFact } from './prompt-observation.js';

it('quarantines the Host and keeps the write fence until a failed job cancellation joins', async () => {
  const lifetime = new AbortController();
  const scopeFailure = Error('fixture scope acknowledgement lost');
  const closeScope = vi.fn(async () => {
    throw scopeFailure;
  });
  const quarantine = vi.fn();
  let finish!: () => void;
  const exited = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const joinJob = vi
    .fn<(signal: AbortSignal) => Promise<void>>(async () => exited)
    .mockImplementationOnce(async () => {
      // Model a shutdown after the Host has been fenced and the first
      // provider join fails. Its abort must not certify a physical exit.
      lifetime.abort();
      throw Error('fixture provider unavailable');
    });
  const releaseAuthority = vi.fn();
  const held = joinFailedAccountPrompt({
    closeScope,
    joinJob,
    quarantine,
    cleanupTimeoutMs: 3_000,
    exactStop: new AbortController().signal,
  }).finally(releaseAuthority);
  try {
    await vi.waitFor(() => expect(joinJob).toHaveBeenCalledTimes(2));
    expect(quarantine).toHaveBeenCalledExactlyOnceWith(scopeFailure);
    expect(lifetime.signal.aborted).toBe(true);
    expect(releaseAuthority).not.toHaveBeenCalled();
    expect(joinJob.mock.calls[1]?.[0].aborted).toBe(false);
  } finally {
    finish();
    await expect(held).resolves.toBe(false);
    lifetime.abort();
  }
  expect(releaseAuthority).toHaveBeenCalledOnce();
});

it('satisfies a held join using confirmed exit of the exact VM', async () => {
  const exactStop = new AbortController();
  const quarantine = vi.fn();
  const joinJob = vi.fn(async (signal: AbortSignal) => {
    if (!signal.aborted) await once(signal, 'abort');
    signal.throwIfAborted();
  });
  const joining = joinFailedAccountPrompt({
    closeScope: async () => {
      throw Error('fixture scope close lost');
    },
    joinJob,
    quarantine,
    cleanupTimeoutMs: 3_000,
    exactStop: exactStop.signal,
  });
  try {
    await vi.waitFor(() => expect(joinJob).toHaveBeenCalledOnce());
    expect(quarantine).toHaveBeenCalledOnce();
  } finally {
    exactStop.abort();
    await expect(joining).resolves.toBe(false);
  }
  expect(joinJob).toHaveBeenCalledOnce();
});

it('reports a joined scope while its original Guest remains available', async () => {
  const joinJob = vi.fn();
  const quarantine = vi.fn();
  await expect(
    joinFailedAccountPrompt({
      closeScope: async () => {},
      joinJob,
      quarantine,
      cleanupTimeoutMs: 3_000,
      exactStop: new AbortController().signal,
    }),
  ).resolves.toBe(true);
  expect(joinJob).not.toHaveBeenCalled();
  expect(quarantine).not.toHaveBeenCalled();
});

it('closes the prompt observer after a proved no-intake result', async () => {
  const terminal = deferredPromptFact<'ended'>();
  const closeActivity = vi.fn(async () => {});
  const closeObserver = vi.fn(async () => {
    terminal.resolve('ended');
  });
  const { signal } = new AbortController();
  const owner = {
    modelAdapterId: 'fixture-model',
    revoked: signal,
    acquirePrincipal: () => ({ run: async () => ({}), close: closeActivity }),
    observeAccountPrompt: () => ({
      ready: Promise.resolve(),
      settled: terminal.promise,
      close: closeObserver,
    }),
  } as unknown as Parameters<typeof withAccountPromptScope>[0];
  const rejection = { kind: 'not-accepted' as const, retryable: true };
  await expect(
    withAccountPromptScope(
      owner,
      {
        access: 'execute',
        scopeId: 'fixture-scope',
        root: { nativeSessionId: 'fixture-root' },
      } as DEntryPrincipalIssue,
      {} as RequestContext,
      'fixture-request',
      { memory: true },
      signal,
      async () => rejection,
    ),
  ).resolves.toBe(rejection);
  expect(closeObserver).toHaveBeenCalledOnce();
  expect(closeActivity).toHaveBeenCalledOnce();
});

it('retains the accepted native tool scope after PostgreSQL loses the transaction reply', async () => {
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const closeActivity = vi.fn(async () => {});
  const closeObserver = vi.fn(async () => {});
  const active = new AbortController();
  const owner = {
    modelAdapterId: 'fixture-model',
    revoked: active.signal,
    acquirePrincipal: () => ({ run: async () => ({}), close: closeActivity }),
    observeAccountPrompt: () => ({
      ready: Promise.resolve(),
      settled,
      close: closeObserver,
    }),
  } as unknown as Parameters<typeof withAccountPromptScope>[0];
  try {
    await expect(
      withAccountPromptScope(
        owner,
        {
          access: 'execute',
          scopeId: 'fixture-scope',
          root: { nativeSessionId: 'fixture-root' },
        } as DEntryPrincipalIssue,
        {} as RequestContext,
        'fixture-request',
        { memory: true, vocational: true },
        active.signal,
        async (...args) => {
          const markInboxAccepted = args[2];
          markInboxAccepted();
          throw Error('fixture PG commit reply lost');
        },
      ),
    ).rejects.toThrow('fixture PG commit reply lost');
    expect(closeObserver).not.toHaveBeenCalled();
    expect(closeActivity).not.toHaveBeenCalled();
  } finally {
    settle();
  }
  await vi.waitFor(() => expect(closeActivity).toHaveBeenCalledOnce());
});

it('keeps the original scope through both a lost offer reply and observer disconnect', async () => {
  const native = deferredPromptFact<'ended'>();
  const journal = deferredPromptFact<void>();
  const closeActivity = vi.fn(async () => {});
  const closeObserver = vi.fn(async () => {});
  const { signal } = new AbortController();
  const owner = {
    modelAdapterId: 'fixture-model',
    revoked: signal,
    acquirePrincipal: () => ({ run: async () => ({}), close: closeActivity }),
    observeAccountPrompt: () => ({
      ready: Promise.resolve(),
      settled: native.promise,
      close: closeObserver,
    }),
  } as unknown as Parameters<typeof withAccountPromptScope>[0];
  const send = vi.fn<Parameters<typeof withAccountPromptScope>[6]>(
    async (_scope, _observer, _accepted, begin, retain) => {
      begin(signal);
      retain();
      throw Error('fixture lost the offer ACK');
    },
  );
  await expect(
    withAccountPromptScope(
      owner,
      {
        access: 'execute',
        scopeId: 'original-scope',
        root: { nativeSessionId: 'fixture-root' },
      } as DEntryPrincipalIssue,
      {} as RequestContext,
      'original-request',
      { memory: true },
      signal,
      send,
      signal,
      journal.promise,
    ),
  ).rejects.toThrow('fixture lost the offer ACK');
  native.reject(Error('fixture observation disconnected'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(closeActivity).not.toHaveBeenCalled();
  expect(closeObserver).not.toHaveBeenCalled();
  journal.resolve();
  await vi.waitFor(() => expect(closeActivity).toHaveBeenCalledOnce());
  expect(closeObserver).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
});

it.each(['scope', 'observer'] as const)(
  'opens both preparations and waits for the %s before offering the prompt',
  async (last) => {
    const scope = deferredPromptFact<object>();
    const ready = deferredPromptFact<void>();
    const terminal = deferredPromptFact<'ended'>();
    const lifetime = new AbortController();
    const run = vi.fn(() => scope.promise);
    const close = vi.fn(async () => {});
    const observe = vi.fn(() => ({
      ready: ready.promise,
      settled: terminal.promise,
      close,
    }));
    const owner = {
      modelAdapterId: 'fixture-model',
      revoked: lifetime.signal,
      acquirePrincipal: () => ({ run, close }),
      observeAccountPrompt: observe,
    } as unknown as Parameters<typeof withAccountPromptScope>[0];
    const send = vi.fn(async () => ({ kind: 'accepted' as const }));
    const offer = withAccountPromptScope(
      owner,
      {
        access: 'execute',
        scopeId: 'fixture-scope',
        root: { nativeSessionId: 'fixture-root' },
      } as DEntryPrincipalIssue,
      {} as RequestContext,
      'fixture-request',
      { memory: true },
      lifetime.signal,
      send,
    );
    try {
      await vi.waitFor(() => {
        expect(run).toHaveBeenCalledOnce();
        expect(observe).toHaveBeenCalledOnce();
      });
      if (last === 'scope') ready.resolve();
      else scope.resolve({});
      await new Promise<void>((done) => setImmediate(done));
      expect(send).not.toHaveBeenCalled();
    } finally {
      ready.resolve();
      scope.resolve({});
      try {
        await offer;
      } finally {
        terminal.resolve('ended');
      }
    }
    expect(send).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  },
);

it('joins the scope and observer on cancelled preparation before offering a prompt', async () => {
  const scope = deferredPromptFact<object>();
  const ready = deferredPromptFact<void>();
  const terminal = deferredPromptFact<'ended'>();
  const joined = deferredPromptFact<void>();
  const prepare = new AbortController();
  const cancelled = Error('fixture preparation cancelled');
  const lifetime = new AbortController();
  const closeActivity = vi.fn(() => joined.promise);
  const closeObserver = vi.fn(async () => {
    ready.resolve();
    terminal.resolve('ended');
  });
  const run = vi.fn(() => scope.promise);
  const owner = {
    modelAdapterId: 'fixture-model',
    revoked: lifetime.signal,
    acquirePrincipal: () => ({ run, close: closeActivity }),
    observeAccountPrompt: () => ({
      ready: ready.promise,
      settled: terminal.promise,
      close: closeObserver,
    }),
  } as unknown as Parameters<typeof withAccountPromptScope>[0];
  const send = vi.fn(async () => ({ kind: 'accepted' as const }));
  const finished = vi.fn();
  const offer = withAccountPromptScope(
    owner,
    {
      access: 'execute',
      scopeId: 'fixture-scope',
      root: { nativeSessionId: 'fixture-root' },
    } as DEntryPrincipalIssue,
    {} as RequestContext,
    'fixture-request',
    { memory: true },
    lifetime.signal,
    send,
    prepare.signal,
  ).finally(finished);
  const rejected = expect(offer).rejects.toBe(cancelled);
  try {
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    prepare.abort(cancelled);
    await vi.waitFor(() => expect(closeActivity).toHaveBeenCalledOnce());
    expect(closeObserver).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(finished).not.toHaveBeenCalled();
  } finally {
    prepare.abort(cancelled);
    scope.resolve({});
    joined.resolve();
  }
  await rejected;
});

it.each(['scope opening', 'inbox fence'] as const)(
  'does not offer after the ready observer disconnects during %s',
  async (phase) => {
    const scope = deferredPromptFact<object>();
    const terminal = deferredPromptFact<'ended'>();
    const fence = deferredPromptFact<void>();
    const active = new AbortController();
    const run = vi.fn(() => scope.promise);
    const closeActivity = vi.fn(async () => {});
    const closeObserver = vi.fn(async () => {});
    const owner = {
      modelAdapterId: 'fixture-model',
      revoked: active.signal,
      acquirePrincipal: () => ({ run, close: closeActivity }),
      observeAccountPrompt: () => ({
        ready: Promise.resolve(),
        settled: terminal.promise,
        close: closeObserver,
      }),
    } as unknown as Parameters<typeof withAccountPromptScope>[0];
    const invoke = vi.fn();
    const send = vi.fn<Parameters<typeof withAccountPromptScope>[6]>(
      async (_scope, _observer, _accepted, beginInboxOffer) => {
        await fence.promise;
        invoke(beginInboxOffer(active.signal));
        return { kind: 'accepted' };
      },
    );
    const offer = withAccountPromptScope(
      owner,
      {
        access: 'execute',
        scopeId: 'fixture-scope',
        root: { nativeSessionId: 'fixture-root' },
      } as DEntryPrincipalIssue,
      {} as RequestContext,
      'fixture-request',
      { memory: true },
      active.signal,
      send,
    );
    const refused = expect(offer).rejects.toMatchObject({
      code: 'PROVIDER_FAILED',
    });
    try {
      await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
      if (phase === 'inbox fence') {
        scope.resolve({});
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      }
      terminal.reject(Error('fixture observer disconnected'));
    } finally {
      scope.resolve({});
      fence.resolve();
      await refused;
    }
    expect(invoke).not.toHaveBeenCalled();
    expect(closeObserver).toHaveBeenCalledOnce();
    expect(closeActivity).toHaveBeenCalledOnce();
    if (phase === 'scope opening') expect(send).not.toHaveBeenCalled();
  },
);
