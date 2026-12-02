import { ACCOUNT_OPENAI_SOL_HIGH } from '@allrice/contracts';
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import {
  nativeInboxFacts,
  submitAccountWriteReceipt,
} from './account-guest-control.js';
import { accountModelAdapterForGuest } from './account-model-selection.js';
import type { NativeWebModelAdapter } from './launch.js';
import { requireAccountGuestProviders } from './production-account-control.js';

it.each([
  'account-attachment-a2-terminal-v2',
  'account-attachment-a2-terminal-team-v2',
  'account-attachment-a2-terminal-team-v3',
  'account-attachment-a2-terminal-team-follow-v4',
  'account-attachment-a2-terminal-team-follow-v5',
  'account-attachment-a2-terminal-team-follow-v6',
  'account-attachment-a2-terminal-team-follow-goal-profile-v6',
])(
  'joins a retained Guest with provider proof %s before replacement',
  async (providers) => {
    const active = new AbortController();
    let confirmStop!: () => void;
    const stopped = new Promise<void>((resolve) => {
      confirmStop = resolve;
    });
    const stop = vi.fn(() => stopped);
    await expect(
      requireAccountGuestProviders(
        {
          providers:
            'account-attachment-a2-terminal-team-follow-goal-profile-v7',
        },
        stop,
        active.signal,
      ),
    ).resolves.toBeUndefined();
    expect(stop).not.toHaveBeenCalled();

    const settled = vi.fn();
    const incompatible = requireAccountGuestProviders(
      { providers },
      stop,
      active.signal,
    ).catch(settled);
    await Promise.resolve();
    expect(stop).toHaveBeenCalledOnce();
    expect(settled).not.toHaveBeenCalled();
    confirmStop();
    await incompatible;
    expect(settled).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'RUNTIME_NOT_READY' }),
    );
  },
);

it('preserves cancellation after joining an incompatible retained Guest', async () => {
  const active = new AbortController();
  const reason = new Error('Authority lost after Guest join');
  const stop = vi.fn(async () => active.abort(reason));

  await expect(
    requireAccountGuestProviders(
      { providers: 'account-attachment-a2-terminal-v2' },
      stop,
      active.signal,
    ),
  ).rejects.toBe(reason);
  expect(stop).toHaveBeenCalledOnce();
});

it('offers Sol High only to a current Guest that proves the staged model contract', () => {
  let current = true;
  const adapter = {
    accountModelSelection: {
      connectionId: 'codex-connection',
      openAiSolHigh: () => current,
    },
  } as NativeWebModelAdapter;
  const { provider, model, reasoningEffort } = ACCOUNT_OPENAI_SOL_HIGH;
  for (const evidence of [
    {},
    { openAiSolHigh: { provider, model, reasoningEffort: 'low' } },
  ]) {
    expect(
      accountModelAdapterForGuest(adapter, evidence)?.accountModelSelection,
    ).toEqual({ connectionId: 'codex-connection' });
  }
  const installed = accountModelAdapterForGuest(adapter, {
    openAiSolHigh: { provider, model, reasoningEffort },
  });
  expect(installed?.accountModelSelection?.openAiSolHigh?.()).toBe(true);
  current = false;
  expect(installed?.accountModelSelection?.openAiSolHigh?.()).toBe(false);
});

const prompt = createUserMessage({
  content: [{ type: 'text', text: 'original input' }],
  source: {
    kind: 'user',
    rpcId: 'issued-request' as SessionRequestId,
  },
});

function log(events: readonly SessionEvent[], inherited = 0) {
  return { events, inheritedEventCount: SessionLogOffset(inherited) };
}

const insertion: SessionEvent = {
  type: 'agent/inbox/spliced',
  seq: SessionSeq(0),
  time: 0,
  data: { target: 'next-turn', start: 0, inserted: [prompt] },
};
const start: SessionEvent = {
  type: 'turn/start',
  seq: SessionSeq(1),
  time: 1,
  data: { turn: 1 },
};
const used: SessionEvent = {
  type: 'user/message',
  surfaceOp: 'append',
  seq: SessionSeq(2),
  time: 2,
  data: prompt,
};
const completed: SessionEvent = {
  type: 'turn/end',
  seq: SessionSeq(3),
  time: 3,
  data: { turn: 1, reason: { kind: 'completed' } },
};
const original = {
  messageId: prompt.id,
  requestId: 'issued-request',
  source: 'prompt',
} as const;

it('acknowledges the original inbox splice before the model consumes it', () => {
  expect(nativeInboxFacts(log([insertion]), original)).toEqual({
    messageId: prompt.id,
    cursor: 0,
    observedCursor: 0,
    terminal: null,
  });
  expect(
    nativeInboxFacts(log([insertion, start, used, completed]), original),
  ).toEqual({
    messageId: prompt.id,
    cursor: 0,
    observedCursor: 3,
    terminal: 'succeeded',
  });
});

it('rejects another request, a mislabeled schedule and inherited events', () => {
  const events = [insertion, start, used, completed];
  expect(
    nativeInboxFacts(log(events), {
      ...original,
      requestId: 'forged',
    }),
  ).toBeNull();
  expect(
    nativeInboxFacts(log(events), {
      ...original,
      source: 'schedule',
    }),
  ).toBeNull();
  expect(nativeInboxFacts(log(events, events.length), original)).toBeNull();
});

it('does not attach another turn terminal to the accepted message', () => {
  const other = { ...completed, data: { ...completed.data, turn: 2 } };
  expect(
    nativeInboxFacts(log([insertion, start, used, other]), original),
  ).toMatchObject({ cursor: 0, observedCursor: 3, terminal: null });
});

it('delivers the original namespace receipt after transient response loss', async () => {
  const closing = new AbortController();
  const lost = Error('receipt response lost after commit');
  const send = vi
    .fn<(signal: AbortSignal) => Promise<void>>()
    .mockRejectedValueOnce(lost)
    .mockRejectedValueOnce(Error('Worker restarting'))
    .mockResolvedValue(undefined);
  try {
    await expect(submitAccountWriteReceipt(send, closing.signal)).rejects.toBe(
      lost,
    );
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    expect(send.mock.calls.every(([signal]) => !signal.aborted)).toBe(true);
  } finally {
    closing.abort();
  }
});

it('allows one final send during retirement and leaves no retry timer active', async () => {
  const closing = new AbortController();
  const lost = Error('old Guest lost egress');
  const send = vi
    .fn<(signal: AbortSignal) => Promise<void>>()
    .mockRejectedValue(lost);
  await expect(submitAccountWriteReceipt(send, closing.signal)).rejects.toBe(
    lost,
  );
  closing.abort();
  await expect(submitAccountWriteReceipt(send, closing.signal)).rejects.toBe(
    lost,
  );
  await delay(160);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls.every(([signal]) => !signal.aborted)).toBe(true);
});
