import { DEntryAccountModelPolicyBusy } from '@allrice/database';
import { PersonVmError } from '@allrice/person-vm';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import { expect, it, vi } from 'vitest';
import { promptModelMatches } from '../account-capabilities/model-wire.js';
import { retryAccountPromptPreparation } from '../employee-task-queue.js';
import {
  accountInboxFailureDiagnostic,
  completeAccountModelSync,
  isAccountSkipQuiescent,
  joinAccountModelSync,
} from './tasks.js';
import type { NativeWork } from '../activity.js';

it('keeps the skip fence until the entire native root is quiet', async () => {
  const before = { busy: false, revision: 17 };
  const readTeam = vi.fn(async () => before);
  const readActivity = vi.fn(async () => ({
    complete: true,
    work: new Set<NativeWork>(),
  }));
  await expect(isAccountSkipQuiescent(readTeam, readActivity)).resolves.toBe(
    true,
  );
  readActivity.mockResolvedValueOnce({ complete: false, work: new Set() });
  await expect(isAccountSkipQuiescent(readTeam, readActivity)).resolves.toBe(
    false,
  );
  readActivity.mockResolvedValueOnce({
    complete: true,
    work: new Set(['subagent', 'job']),
  });
  await expect(isAccountSkipQuiescent(readTeam, readActivity)).resolves.toBe(
    false,
  );
  readTeam
    .mockResolvedValueOnce(before)
    .mockResolvedValueOnce({ busy: false, revision: 18 });
  await expect(isAccountSkipQuiescent(readTeam, readActivity)).resolves.toBe(
    false,
  );
});

const selected = {
  provider: 'openai-codex' as const,
  model: 'gpt-6.2-sol',
  reasoningEffort: 'high',
};
const view = (lastUsed = selected, next = selected) => ({ lastUsed, next });

it('skips the model write only when both live choices agree', () => {
  expect(promptModelMatches(view(), selected)).toBe(true);
  expect(promptModelMatches({ lastUsed: null, next: selected }, selected)).toBe(
    false,
  );
  expect(promptModelMatches({ lastUsed: selected, next: null }, selected)).toBe(
    false,
  );
  expect(
    promptModelMatches(
      view(selected, { ...selected, reasoningEffort: 'low' }),
      selected,
    ),
  ).toBe(false);
  expect(
    promptModelMatches(view({ ...selected, model: 'old' }), selected),
  ).toBe(false);
  expect(promptModelMatches(undefined, selected)).toBe(false);
});

it('waits for the original Guest exit when a model write loses its ACK', async () => {
  const operation = { id: 'operation', scopeId: 'claim', requestId: 'request' };
  const lost = new PersonVmError('PROVIDER_FAILED');
  let reportRetiring!: () => void;
  const retiring = new Promise<void>((resolve) => {
    reportRetiring = resolve;
  });
  let reportExit!: () => void;
  const exited = new Promise<void>((resolve) => {
    reportExit = resolve;
  });
  const send = vi.fn(async (beforeSend: () => void) => {
    beforeSend();
    throw lost;
  });
  const result = joinAccountModelSync(operation, send, () => {
    reportRetiring();
    return exited;
  });
  const settled = vi.fn();
  const completion = result.then(settled);
  await retiring;
  expect(settled).not.toHaveBeenCalled();
  reportExit();
  await completion;
  expect(settled).toHaveBeenCalledWith({
    ok: false,
    joined: true,
    error: lost,
  });
  expect(send).toHaveBeenCalledOnce();
});

it('joins a timed-out model write on its original Session without retiring the shared Guest', async () => {
  const operation = { id: 'operation', scopeId: 'claim', requestId: 'request' };
  const timeout = new DOMException('control deadline', 'TimeoutError');
  const retirement = vi.fn(async () => {});
  const readJoin = vi.fn(async () => ({
    ...operation,
    sessionId: 'session',
    deadline: 500,
    outcome: 'written',
  }));
  const send = vi.fn(async (beforeSend: () => void) => {
    beforeSend();
    throw timeout;
  });
  await expect(
    joinAccountModelSync(operation, send, retirement, {
      sessionId: 'session',
      deadline: 500,
      readJoin,
    }),
  ).resolves.toEqual({
    ok: false,
    joined: true,
    outcome: 'written',
    recovered: true,
    error: timeout,
  });
  expect(readJoin).toHaveBeenCalledOnce();
  expect(retirement).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledOnce();

  readJoin.mockResolvedValueOnce({
    ...operation,
    sessionId: 'another-session',
    deadline: 500,
    outcome: 'written',
  });
  readJoin.mockRejectedValueOnce(timeout);
  for (const count of [1, 2]) {
    await expect(
      joinAccountModelSync(operation, send, retirement, {
        sessionId: 'session',
        deadline: 500,
        readJoin,
      }),
    ).resolves.toEqual({ ok: false, joined: true, error: timeout });
    expect(retirement).toHaveBeenCalledTimes(count);
  }
});

it('retains the model write fence when a queued Guest command cannot join', async () => {
  const operation = { id: 'operation', scopeId: 'claim', requestId: 'request' };
  const joinError = Error('physical exit unconfirmed');
  const timeout = new DOMException('control deadline', 'TimeoutError');
  const stopped = vi.fn().mockRejectedValue(joinError);
  await expect(
    joinAccountModelSync(
      operation,
      async (beforeSend) => {
        beforeSend();
        throw timeout;
      },
      stopped,
    ),
  ).resolves.toEqual({ ok: false, joined: false, error: timeout, joinError });
  expect(stopped).toHaveBeenCalledOnce();

  stopped.mockClear();
  await expect(
    joinAccountModelSync(
      operation,
      async () => {
        throw timeout;
      },
      stopped,
    ),
  ).resolves.toEqual({ ok: false, joined: true, error: timeout });
  expect(stopped).not.toHaveBeenCalled();
});

it('reprepares only an exact Guest deferral before its native model write', async () => {
  const operation = { id: 'operation', scopeId: 'claim', requestId: 'request' };
  const retire = vi.fn(async () => {});
  const attempt = (receipt: unknown) =>
    joinAccountModelSync(
      operation,
      async (beforeSend) => {
        beforeSend();
        return receipt;
      },
      retire,
    );
  const deferred = await attempt({ ...operation, outcome: 'deferred' });
  expect(deferred).toMatchObject({
    ok: false,
    joined: true,
    outcome: 'deferred',
  });
  expect(
    'error' in deferred && retryAccountPromptPreparation(deferred.error),
  ).toBe(true);
  await expect(
    attempt({ ...operation, outcome: 'unchanged' }),
  ).resolves.toEqual({
    ok: true,
    joined: true,
    outcome: 'unchanged',
  });
  expect(retire).not.toHaveBeenCalled();
  const wrong = await attempt({
    ...operation,
    scopeId: 'other-claim',
    outcome: 'deferred',
  });
  expect(wrong).not.toHaveProperty('outcome');
  expect(retire).toHaveBeenCalledOnce();
});

it('continues exact model-sync cleanup after a database outage leaves the inbox fence', async () => {
  const offline = Error('test database offline');
  const settle = vi
    .fn()
    .mockRejectedValueOnce(offline)
    .mockRejectedValueOnce(offline)
    .mockResolvedValue(undefined);
  const report = vi.fn();
  await expect(completeAccountModelSync(settle, report)).resolves.toBe(false);
  expect(settle).toHaveBeenCalledOnce();
  const host = new AbortController();
  await expect(
    completeAccountModelSync(settle, report, host.signal),
  ).resolves.toBe(true);
  expect(settle).toHaveBeenCalledTimes(3);
  expect(report).toHaveBeenCalledTimes(2);
  expect(
    retryAccountPromptPreparation(new DEntryAccountModelPolicyBusy()),
  ).toBe(true);
});

it('absorbs one lost settlement ACK while the inbox writer is still open', async () => {
  const lost = Error('test commit ACK lost');
  const state = vi
    .fn()
    .mockRejectedValueOnce(lost)
    .mockResolvedValue(undefined);
  const report = vi.fn();
  const writer = new AbortController();
  await expect(
    completeAccountModelSync(state, report, writer.signal, 2),
  ).resolves.toBe(true);
  expect(state).toHaveBeenCalledTimes(2);
  expect(report).toHaveBeenCalledWith(lost);
});

it('retains nested native offer and cancellation codes without logging reply data', () => {
  const disconnect = Object.assign(Error('private transport URL'), {
    code: 'ECONNRESET',
  });
  const loss = new PersonVmError('PROVIDER_FAILED', {
    cause: new TypeError('private input', { cause: disconnect }),
  });
  const error = Error('PRINCIPAL_JOIN_UNKNOWN', { cause: loss });
  const canceled = new AbortController();
  canceled.abort(new RemoteError('gateway/internal', 'private reply', {}));
  const output = accountInboxFailureDiagnostic(error, canceled.signal);
  expect(output.failureChain).toEqual([
    { errorType: 'Error', errorCode: 'PRINCIPAL_JOIN_UNKNOWN' },
    { errorType: 'PersonVmError', errorCode: 'PROVIDER_FAILED' },
    { errorType: 'TypeError', errorCode: undefined },
    { errorType: 'SystemError', errorCode: 'ECONNRESET' },
  ]);
  expect(output.cancellationChain).toEqual([
    { errorType: 'RemoteError', errorCode: 'gateway/internal' },
  ]);
  expect(JSON.stringify(output)).not.toContain('private');
});
