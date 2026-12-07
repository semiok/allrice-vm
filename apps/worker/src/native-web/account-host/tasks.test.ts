import { PersonVmError } from '@allrice/person-vm';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import { expect, it } from 'vitest';
import { promptModelMatches } from '../account-capabilities/model-wire.js';
import { accountInboxFailureDiagnostic } from './tasks.js';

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
