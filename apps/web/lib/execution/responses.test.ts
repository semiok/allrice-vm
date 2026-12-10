import { describe, expect, it, vi } from 'vitest';
import { ApiErrorSchema } from '@allrice/contracts';
import { IdentityError } from '@allrice/database';

import {
  executionErrorResponse,
  extractPgConcurrencyError,
  retryPgConcurrency,
} from './responses';

it.each([
  ['platform_employee_published_revision_immutable', '先保存为新草稿'],
  ['platform_employee_materialized_key_immutable', '名称和简介仍可更新'],
  ['platform_employee_draft_unavailable', '保存新草稿'],
  ['platform_employee_publish_snapshot_changed', '重新试用'],
  ['platform_employee_publish_policy_changed', '重新预检并确认发布范围'],
  ['platform_employee_publish_workspace_unavailable', '重新选择'],
  ['platform_employee_publish_provider_unavailable', '服务恢复'],
  ['platform_employee_publish_test_unavailable', '重新试用'],
])(
  'explains publication conflict %s without an automatic retry',
  async (reason, guidance) => {
    const response = executionErrorResponse(new Error(reason));
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error).toMatchObject({ code: 'CONFLICT', retryable: false });
    expect(body.error.message).toContain(guidance);
  },
);

describe('execution error responses', () => {
  it('returns 403 when tenant selection is outside the actor membership', async () => {
    const response = executionErrorResponse(
      new IdentityError('tenant_context_invalid'),
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'AUTHORIZATION_DENIED', retryable: false },
    });
  });

  it('returns 401 when session authentication fails', async () => {
    const response = executionErrorResponse(
      new IdentityError('authentication_failed'),
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'AUTHENTICATION_REQUIRED', retryable: false },
    });
  });

  it.each([
    ['40P01', 409, 'CONFLICT'],
    ['40001', 409, 'CONFLICT'],
    ['55P03', 503, 'DEPENDENCY_UNAVAILABLE'],
    ['23505', 409, 'CONFLICT'],
  ] as const)(
    'maps PG %s to retryable HTTP %d without exposing internal SQL details',
    async (sqlState, expectedStatus, expectedCode) => {
      const error = Object.assign(new Error('internal pg detail leaked'), {
        code: sqlState,
        constraint: 'allrice_runs_pkey',
        table: 'allrice_runs',
      });
      const response = executionErrorResponse(error);
      expect(response.status).toBe(expectedStatus);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      const body = ApiErrorSchema.parse(await response.json());
      expect(body.error).toMatchObject({
        code: expectedCode,
        retryable: true,
      });
      expect(body.error.message).not.toContain('internal pg detail');
      expect(body.error.message).not.toContain('allrice_runs');
    },
  );

  it('safely handles cyclic error.cause chains without infinite loops', () => {
    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;
    expect(extractPgConcurrencyError(cyclic)).toBeNull();
  });

  it('retries transient PG lock errors within bounded attempts and stops on abort or non-retryable errors', async () => {
    const lockErr = Object.assign(new Error('lock timeout'), { code: '55P03' });
    const flaky = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(lockErr)
      .mockRejectedValueOnce(
        Object.assign(new Error('deadlock'), { code: '40P01' }),
      )
      .mockResolvedValueOnce('recovered');
    await expect(retryPgConcurrency(flaky, { delaysMs: [1, 1] })).resolves.toBe(
      'recovered',
    );
    expect(flaky).toHaveBeenCalledTimes(3);

    const uniqueErr = Object.assign(new Error('unique violation'), {
      code: '23505',
    });
    const noUniqueRetry = vi.fn().mockRejectedValue(uniqueErr);
    await expect(
      retryPgConcurrency(noUniqueRetry, { delaysMs: [1, 1] }),
    ).rejects.toBe(uniqueErr);
    expect(noUniqueRetry).toHaveBeenCalledTimes(1);

    const withUniqueRetry = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(uniqueErr)
      .mockResolvedValueOnce('ok');
    await expect(
      retryPgConcurrency(withUniqueRetry, {
        delaysMs: [1],
        retryOnUniqueConflict: true,
      }),
    ).resolves.toBe('ok');
    expect(withUniqueRetry).toHaveBeenCalledTimes(2);

    const controller = new AbortController();
    controller.abort();
    const aborted = vi.fn().mockRejectedValue(lockErr);
    await expect(
      retryPgConcurrency(aborted, {
        delaysMs: [10],
        signal: controller.signal,
      }),
    ).rejects.toBe(lockErr);
    expect(aborted).toHaveBeenCalledTimes(1);

    // Abort firing mid-backoff must stop promptly without running a second attempt.
    const midController = new AbortController();
    const midAbortOp = vi.fn().mockRejectedValue(lockErr);
    const start = Date.now();
    const pending = retryPgConcurrency(midAbortOp, {
      delaysMs: [2000],
      signal: midController.signal,
    });
    setTimeout(() => midController.abort(), 15);
    await expect(pending).rejects.toBe(lockErr);
    expect(Date.now() - start).toBeLessThan(500);
    expect(midAbortOp).toHaveBeenCalledTimes(1);
  });
});
