import type { DEntryPrincipalControlScope } from '@allrice/d-entry-principal/types';
import { PersonVmError } from '@allrice/person-vm';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import { expect, it, vi } from 'vitest';
import {
  accountInboxFailureDiagnostic,
  promptModelMatches,
  readPromptModelSelection,
} from './tasks.js';

const selected = {
  provider: 'openai-codex',
  model: 'gpt-6.2-sol',
  reasoningEffort: 'high',
};
const method = TYPERT_REMOTE.methods['session/projections'];
const observed = (lastUsed: unknown, next: unknown) => ({
  kind: 'sequenced',
  asOfSeq: 12,
  values: { modelSelection: { lastUsed, next } },
});

it.each([
  [
    'the exact model is applied and still selected',
    observed(selected, selected),
    true,
  ],
  [
    'the next choice has a different effort',
    observed(selected, { ...selected, reasoningEffort: 'low' }),
    false,
  ],
  [
    'the next choice has a different provider',
    observed(selected, { ...selected, provider: 'openai' }),
    false,
  ],
  [
    'the next choice has a different model',
    observed(selected, { ...selected, model: 'other' }),
    false,
  ],
  ['the choice has not yet been used', observed(null, selected), false],
  [
    'the effort was not observed',
    observed(selected, { provider: selected.provider, model: selected.model }),
    false,
  ],
  [
    'native history needs migration',
    {
      kind: 'migration-required',
      values: { modelSelection: { lastUsed: selected, next: selected } },
    },
    false,
  ],
  ['the session is unavailable', null, false],
] as const)(
  'reads the scoped projection when %s',
  async (_name, snapshot, same) => {
    const invoke = vi.fn<DEntryPrincipalControlScope['invoke']>(async () => ({
      endpoint: 'session/projections',
      value: method.result.create().parse(snapshot),
    }));
    const signal = new AbortController().signal;
    const projection = await readPromptModelSelection(
      { invoke },
      'prompt-attempt',
      'root-session',
      signal,
    );
    expect(promptModelMatches(projection, selected)).toBe(same);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(
      {
        endpoint: 'session/projections',
        scopeId: 'prompt-attempt',
        args: { request: { sessionId: 'root-session' } },
      },
      signal,
    );
  },
);

it('leaves a refused scoped model proof failed', async () => {
  const refused = Error('PRINCIPAL_RESOURCE_DENIED');
  const invoke = vi
    .fn<DEntryPrincipalControlScope['invoke']>()
    .mockRejectedValue(refused);
  await expect(
    readPromptModelSelection(
      { invoke },
      'prompt-attempt',
      'root-session',
      new AbortController().signal,
    ),
  ).rejects.toBe(refused);
});

it('falls back to model synchronization when rc.2 has no projection yet', async () => {
  const invoke = vi
    .fn<DEntryPrincipalControlScope['invoke']>()
    .mockRejectedValue(
      new RemoteError(
        'session/projections-unavailable',
        'Session projections are unavailable',
        {},
      ),
    );
  const signal = new AbortController().signal;
  await expect(
    readPromptModelSelection(
      { invoke },
      'prompt-attempt',
      'root-session',
      signal,
    ),
  ).resolves.toBeNull();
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
