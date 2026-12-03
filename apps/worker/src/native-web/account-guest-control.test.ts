import { getEventListeners } from 'node:events';
import { ACCOUNT_OPENAI_SOL_HIGH } from '@allrice/contracts';
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import {
  nativeInboxFacts,
  readAccountGuestSessionBinding,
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
  'account-attachment-a2-terminal-team-follow-goal-profile-v7',
  'account-attachment-a2-terminal-team-follow-goal-profile-v8',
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
            'account-attachment-a2-terminal-team-follow-goal-profile-v9',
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

it('releases account read listeners and preserves the exact Guest or caller abort', async () => {
  const config = {
    host: {
      organizationId: 'organization',
      personId: 'person',
      vmId: 'vm',
      instanceId: 'instance',
      leaseEpoch: 1,
      generation: 'generation',
    },
    secret: 'fixture',
    reverseOrigin: 'http://127.0.0.1',
    egressCapability: 'fixture',
  };
  const guest = new AbortController();
  const caller = new AbortController();
  const id = 'native-session';
  const read = (lifetime = guest.signal, request = caller.signal) =>
    readAccountGuestSessionBinding(config, lifetime, id, request);
  const send = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () =>
      Response.json({ binding: { nativeSessionId: id }, peerEmployeeIds: [] }),
    );
  try {
    for (let index = 0; index < 3; index++) {
      await expect(read()).resolves.toMatchObject({
        binding: { nativeSessionId: id },
        revoked: guest.signal,
      });
      expect(getEventListeners(guest.signal, 'abort')).toHaveLength(0);
      expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0);
    }
    for (const source of ['guest', 'caller'] as const) {
      const activeGuest = new AbortController();
      const activeCaller = new AbortController();
      const reason = new Error(source);
      send.mockImplementationOnce(async (...[, init]) => {
        const active = init?.signal;
        if (!active) throw Error('Missing active read signal');
        return new Promise<never>((_, reject) =>
          active.addEventListener('abort', () => reject(active.reason), {
            once: true,
          }),
        );
      });
      const pending = read(activeGuest.signal, activeCaller.signal);
      expect(getEventListeners(activeGuest.signal, 'abort')).toHaveLength(1);
      expect(getEventListeners(activeCaller.signal, 'abort')).toHaveLength(1);
      (source === 'guest' ? activeGuest : activeCaller).abort(reason);
      await expect(pending).rejects.toBe(reason);
      expect(getEventListeners(activeGuest.signal, 'abort')).toHaveLength(0);
      expect(getEventListeners(activeCaller.signal, 'abort')).toHaveLength(0);

      const headersGuest = new AbortController();
      const headersCaller = new AbortController();
      const response = Response.json({});
      const json = vi
        .spyOn(response, 'json')
        .mockRejectedValue(
          new DOMException('The operation was aborted.', 'AbortError'),
        );
      send.mockImplementationOnce(async () => {
        (source === 'guest' ? headersGuest : headersCaller).abort(reason);
        return response;
      });
      await expect(
        read(headersGuest.signal, headersCaller.signal),
      ).rejects.toBe(reason);
      expect(json).not.toHaveBeenCalled();
      expect(getEventListeners(headersGuest.signal, 'abort')).toHaveLength(0);
      expect(getEventListeners(headersCaller.signal, 'abort')).toHaveLength(0);
    }
  } finally {
    send.mockRestore();
  }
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
    principal: { kind: 'allrice-d-entry', scopeId: 'fixture-scope' },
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

it('recovers a lost inbox reply only from one exact local request origin', () => {
  const request = {
    source: 'prompt',
    requestId: original.requestId,
    scopeId: 'fixture-scope',
  } as const;
  const matching = [insertion, start, used, completed];
  const ambiguous = createUserMessage({
    content: [{ type: 'text', text: 'different native message' }],
    source: prompt.source,
  });
  expect(nativeInboxFacts(log(matching), request)).toMatchObject({
    messageId: prompt.id,
    cursor: 0,
    terminal: 'succeeded',
  });
  expect(nativeInboxFacts(log(matching, matching.length), request)).toBeNull();
  expect(
    nativeInboxFacts(log(matching), { ...request, scopeId: 'other-scope' }),
  ).toBeNull();
  expect(nativeInboxFacts(log([used]), request)).toBeNull();
  expect(
    nativeInboxFacts(log(matching), {
      ...request,
      requestId: 'different-request',
    }),
  ).toBeNull();
  expect(
    nativeInboxFacts(
      log([
        {
          ...insertion,
          data: { ...insertion.data, inserted: [prompt, ambiguous] },
        },
      ]),
      request,
    ),
  ).toBeNull();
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
