import { DEntryAccountReadDeadline, DataAccessError } from '@allrice/database';
import { expect, it } from 'vitest';
import { threadDiagnosticsError } from './thread-diagnostics-response';

it.each([
  ['request timeout', new DOMException('fixture detail', 'TimeoutError')],
  ['publication deadline', new DEntryAccountReadDeadline()],
  [
    'canceled statement',
    new Error('fixture detail', { cause: { code: '57014' } }),
  ],
  ['connection saturation', { code: '53300' }],
  ['connection timeout', { code: 'CONNECT_TIMEOUT' }],
  ['lock timeout', { code: '55P03' }],
])('returns a private 503 for %s', async (_name, error) => {
  const response = threadDiagnosticsError(error);
  expect(response.status).toBe(503);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(await response.text()).not.toContain('fixture detail');
});

it('preserves administration authorization errors', () => {
  const response = threadDiagnosticsError(
    new DataAccessError('authorization_denied'),
  );
  expect(response.status).toBe(403);
});
