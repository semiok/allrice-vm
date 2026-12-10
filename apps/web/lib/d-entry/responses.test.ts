import { describe, expect, it } from 'vitest';
import { ApiErrorSchema } from '@allrice/contracts';
import {
  DataAccessError,
  EmployeeInstanceError,
  IdentityError,
  QueueError,
} from '@allrice/database';
import { DEntryDependencyUnavailable } from './release-policy';
import { dEntryErrorResponse } from './responses';

describe('dEntryErrorResponse PostgreSQL concurrency mapping', () => {
  it.each([
    ['40P01', 409, 'CONFLICT'],
    ['40001', 409, 'CONFLICT'],
    ['55P03', 503, 'DEPENDENCY_UNAVAILABLE'],
    ['23505', 409, 'CONFLICT'],
  ] as const)(
    'maps PG %s to retryable HTTP %d with private no-store cache header',
    async (sqlState, expectedStatus, expectedCode) => {
      const error = Object.assign(
        new Error('ERROR: could not obtain lock on row in relation "secret"'),
        {
          code: sqlState,
          constraint_name: 'allrice_d_entry_secret_constraint',
          table_name: 'allrice_d_entry_task_queue',
        },
      );
      const response = dEntryErrorResponse(error);
      expect(response.status).toBe(expectedStatus);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      const body = ApiErrorSchema.parse(await response.json());
      expect(body.error).toMatchObject({
        code: expectedCode,
        retryable: true,
      });
      expect(body.error.message).not.toContain('secret');
      expect(body.error.message).not.toContain('allrice_d_entry_task_queue');
    },
  );

  it('preserves existing domain error handling for D-entry and employee instances', async () => {
    const unavailable = dEntryErrorResponse(
      new DEntryDependencyUnavailable('release-policy'),
    );
    expect(unavailable.status).toBe(503);
    expect(ApiErrorSchema.parse(await unavailable.json()).error).toMatchObject({
      code: 'DEPENDENCY_UNAVAILABLE',
      retryable: false,
    });

    const archived = dEntryErrorResponse(
      new EmployeeInstanceError('instance_archived'),
    );
    expect(archived.status).toBe(409);
    expect(ApiErrorSchema.parse(await archived.json()).error).toMatchObject({
      code: 'EMPLOYEE_INSTANCE_ARCHIVED',
      retryable: false,
    });
  });

  it('keeps domain/auth/queue error precedence even when error.cause carries a PG concurrency code', async () => {
    const cases = [
      [
        Object.assign(new IdentityError('authorization_denied'), {
          cause: Object.assign(new Error('deadlock detected'), {
            code: '40P01',
          }),
        }),
        403,
        'AUTHORIZATION_DENIED',
      ],
      [
        Object.assign(new DataAccessError('not_found'), {
          cause: Object.assign(new Error('lock_not_available'), {
            code: '55P03',
          }),
        }),
        404,
        'RESOURCE_NOT_FOUND',
      ],
      [
        Object.assign(new QueueError('policy_denied'), {
          cause: Object.assign(new Error('unique_violation'), {
            code: '23505',
          }),
        }),
        403,
        'AUTHORIZATION_DENIED',
      ],
    ] as const;

    for (const [domainError, expectedStatus, expectedCode] of cases) {
      const response = dEntryErrorResponse(domainError);
      expect(response.status).toBe(expectedStatus);
      expect(ApiErrorSchema.parse(await response.json()).error).toMatchObject({
        code: expectedCode,
        retryable: false,
      });
    }
  });
});
