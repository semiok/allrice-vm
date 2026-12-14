import { expect, it } from 'vitest';
import {
  accountControlDiagnostic,
  nativeSetupError,
} from './startup-diagnostic.js';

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
