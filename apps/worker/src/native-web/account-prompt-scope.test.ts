import { expect, it, vi } from 'vitest';
import type { RequestContext } from '@allrice/contracts';
import type { DEntryPrincipalIssue } from '@allrice/d-entry-principal/types';
import { once } from 'node:events';
import {
  joinFailedAccountPrompt,
  withAccountPromptScope,
} from './account-prompt-scope.js';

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
    await held;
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
    await joining;
  }
  expect(joinJob).toHaveBeenCalledOnce();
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
