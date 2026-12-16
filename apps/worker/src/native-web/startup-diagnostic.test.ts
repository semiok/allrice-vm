import { expect, it } from 'vitest';
import {
  accountControlDiagnostic,
  nativeFirstWriteDiagnostic,
  nativeSetupError,
} from './startup-diagnostic.js';
import { AccountAuthorityLeaseBusy } from '../person-vm/model-authorization/authority-read.js';

it.each([
  ['ACCOUNT_PG_READER_PREDECESSOR_UNCONFIRMED', 'PostgresReaderCustodyError'],
  ['ACCOUNT_PG_READER_PREDECESSOR_ACTIVE', 'PostgresReaderCustodyError'],
  ['DATABASE_SHORT_READ_WAIT_TIMEOUT', 'PostgresShortReadError'],
  ['DATABASE_SHORT_READ_STARTUP_TIMEOUT', 'PostgresShortReadError'],
  ['DATABASE_SHORT_READ_CAPACITY_UNAVAILABLE', 'PostgresShortReadError'],
  ['DATABASE_SHORT_READ_DEADLINE', 'PostgresShortReadError'],
  ['CONNECT_TIMEOUT', 'PostgresConnectionError'],
])(
  'reports %s at startup without copying connection details',
  (errorCode, errorType) => {
    const error = Object.assign(
      new Error('postgres://private-username:private-password@internal'),
      { code: errorCode },
    );
    expect(nativeSetupError(error)).toEqual({ errorCode, errorType });
    const diagnostic = accountControlDiagnostic(error);
    expect(diagnostic).toMatchObject({ errorCode, errorType });
    expect(JSON.stringify(diagnostic)).not.toContain('private');
  },
);

it.each([
  [Error('D_ENTRY_FOLLOW_AUTHORITY_PENDING'), 'proof_pending'],
  [Error('D_ENTRY_FOLLOW_AUTHORITY_EXPIRED'), 'proof_expired'],
  [Error('D_ENTRY_FOLLOW_AUTHORITY_CHANGED'), 'proof_changed'],
  [new AccountAuthorityLeaseBusy(), 'authority_lease_busy'],
  [Error('D_ENTRY_ACCOUNT_MODEL_POLICY_BUSY'), 'authority_lease_busy'],
  [
    Object.assign(
      Error('could not obtain lock on row in relation "private fixture"'),
      { code: '55P03' },
    ),
    'authority_lease_busy',
  ],
  [
    Object.assign(Error('private server capacity'), { code: '53300' }),
    'pool_wait',
  ],
  [
    Object.assign(Error('private checkout'), {
      code: 'DATABASE_SHORT_READ_WAIT_TIMEOUT',
    }),
    'pool_wait',
  ],
  [
    Object.assign(Error('private lock target'), { code: '55P03' }),
    'lock_timeout',
  ],
  [
    Object.assign(Error('canceling statement due to statement timeout'), {
      code: '57014',
    }),
    'statement_timeout',
  ],
  [
    Object.assign(Error('private cancelled statement'), { code: '57014' }),
    'cancelled',
  ],
  [Error('D_ENTRY_BUSINESS_ATTRIBUTION_DENIED'), 'authorization_denied'],
  [new DOMException('private cancellation', 'AbortError'), 'cancelled'],
] as const)(
  'classifies a wrapped first-write failure as %s / %s',
  (cause, reason) => {
    const error = Error('private prompt', { cause });
    const projected = nativeFirstWriteDiagnostic(error);
    expect(projected.reason).toBe(reason);
    expect(JSON.stringify(projected)).not.toContain('private');
  },
);

it('preserves the exact plain follow error code using only the fixed diagnostic vocabulary', () => {
  expect(
    nativeFirstWriteDiagnostic(Error('D_ENTRY_FOLLOW_AUTHORITY_PENDING')),
  ).toMatchObject({
    reason: 'proof_pending',
    errorCode: 'D_ENTRY_FOLLOW_AUTHORITY_PENDING',
  });
  expect(
    nativeFirstWriteDiagnostic(
      Error('D_ENTRY_FOLLOW_AUTHORITY_PENDING private'),
    ),
  ).toEqual({ errorType: 'Error' });
});
