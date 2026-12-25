import { randomUUID } from 'node:crypto';
import type { RequestContext } from '@allrice/contracts';
import type * as DatabaseModule from '@allrice/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { controlAccountWorkbench } from './account-workbench-http';
import type * as NativeWorkerModule from './native-worker';
import { DEntryWorkerTransportUnavailable } from './native-worker';

const mocks = vi.hoisted(() => ({
  requireRequestContext: vi.fn(),
  cookies: vi.fn(),
  requestAccountWorkbench: vi.fn(),
  bindDEntryAccountHttpPublication: vi.fn(),
}));

vi.mock('next/headers', () => ({
  cookies: mocks.cookies,
}));

vi.mock('../identity/session', () => ({
  requireRequestContext: mocks.requireRequestContext,
  sessionCookieName: () => 'allrice_session',
}));

vi.mock('./brand-media-portal', () => ({
  brandMediaPortalDeadline: () => undefined,
  browserAccountPublication: () => undefined,
}));

vi.mock('./native-worker', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeWorkerModule>();
  return {
    ...actual,
    requestAccountWorkbench: mocks.requestAccountWorkbench,
  };
});

vi.mock('@allrice/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  return {
    ...actual,
    bindDEntryAccountHttpPublication: mocks.bindDEntryAccountHttpPublication,
  };
});

const context: RequestContext = {
  actor: { type: 'user', id: randomUUID() },
  sessionId: randomUUID(),
  requestId: randomUUID(),
  workspaceId: randomUUID(),
  organizationId: randomUUID(),
  authenticatedAt: '2026-12-10T00:00:00.000Z',
  memberships: [],
};

function makeRequest(
  body: Record<string, unknown>,
  headerOverrides: Record<string, string> = {},
) {
  return new Request(
    'https://staff.example/api/v1/d-entry/account/steer-queued',
    {
      method: 'POST',
      headers: {
        origin: 'https://staff.example',
        'content-type': 'application/json',
        'x-allrice-expected-viewer-id': context.actor.id,
        'x-allrice-expected-session-id': context.sessionId,
        'x-allrice-expected-organization-id': context.organizationId,
        'x-allrice-expected-workspace-id': context.workspaceId ?? '',
        ...headerOverrides,
      },
      body: JSON.stringify(body),
    },
  );
}

describe('controlAccountWorkbench steer-queued route', () => {
  const validBody = {
    accountId: randomUUID(),
    taskId: randomUUID(),
    threadId: randomUUID(),
  };

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireRequestContext.mockResolvedValue(context);
    mocks.cookies.mockResolvedValue({
      get: (name: string) =>
        name === 'allrice_session' ? { value: 'tok-valid' } : undefined,
    });
  });

  it('forwards valid steer-queued and returns 200 { outcome }', async () => {
    mocks.requestAccountWorkbench.mockResolvedValue(
      new Response(JSON.stringify({ outcome: 'steered' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const response = await controlAccountWorkbench(
      makeRequest(validBody),
      'steer-queued',
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ outcome: 'steered' });
    expect(mocks.requestAccountWorkbench).toHaveBeenCalledWith(
      expect.objectContaining({ context, token: 'tok-valid' }),
      'steer-queued',
      validBody,
    );
  });

  it('rejects cross-origin and expected identity header mismatches before calling Worker', async () => {
    const crossOrigin = await controlAccountWorkbench(
      makeRequest(validBody, { origin: 'https://evil.example' }),
      'steer-queued',
    );
    expect(crossOrigin.status).toBe(403);

    for (const header of [
      'x-allrice-expected-viewer-id',
      'x-allrice-expected-session-id',
      'x-allrice-expected-organization-id',
      'x-allrice-expected-workspace-id',
    ]) {
      const mismatch = await controlAccountWorkbench(
        makeRequest(validBody, { [header]: randomUUID() }),
        'steer-queued',
      );
      expect(mismatch.status).toBe(409);
      expect(await mismatch.json()).toEqual({
        error: { code: 'identity_changed' },
      });
    }
    expect(mocks.requestAccountWorkbench).not.toHaveBeenCalled();
  });

  it('preserves 403, 404, 503 steer_unconfirmed, 503 queue_busy, and maps transport loss to 503 steer_unconfirmed (S3)', async () => {
    mocks.requestAccountWorkbench.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'not_found' } }), {
        status: 404,
      }),
    );
    const missingTask = await controlAccountWorkbench(
      makeRequest(validBody),
      'steer-queued',
    );
    expect(missingTask.status).toBe(404);
    expect(await missingTask.json()).toEqual({ error: { code: 'not_found' } });

    // Pre-handler Worker 404 RESOURCE_NOT_FOUND (e.g. retired account or auth
    // denial in enter()) maps to 403 authorization_denied so browser clears
    // cached queue state instead of hiding a still-queued task (P1-3, S1, D3).
    mocks.requestAccountWorkbench.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'RESOURCE_NOT_FOUND' } }), {
        status: 404,
      }),
    );
    const retiredAccount = await controlAccountWorkbench(
      makeRequest(validBody),
      'steer-queued',
    );
    expect(retiredAccount.status).toBe(403);
    expect(await retiredAccount.json()).toEqual({
      error: { code: 'authorization_denied' },
    });

    // Worker 410 (login/browser session revoked) preserves 410 authorization_denied
    // so browser immediately calls loseAccess() (P1-2, S1, D3).
    mocks.requestAccountWorkbench.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: { code: 'authorization_denied' } }),
        { status: 410 },
      ),
    );
    const revoked = await controlAccountWorkbench(
      makeRequest(validBody),
      'steer-queued',
    );
    expect(revoked.status).toBe(410);
    expect(await revoked.json()).toEqual({
      error: { code: 'authorization_denied' },
    });

    mocks.requestAccountWorkbench.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: { code: 'authorization_denied' } }),
        {
          status: 403,
        },
      ),
    );
    expect(
      (await controlAccountWorkbench(makeRequest(validBody), 'steer-queued'))
        .status,
    ).toBe(403);

    mocks.requestAccountWorkbench.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: { code: 'steer_unconfirmed', retryable: true },
        }),
        { status: 503 },
      ),
    );
    const unconfirmed = await controlAccountWorkbench(
      makeRequest(validBody),
      'steer-queued',
    );
    expect(unconfirmed.status).toBe(503);
    expect(await unconfirmed.json()).toEqual({
      error: { code: 'steer_unconfirmed', retryable: true },
    });

    mocks.requestAccountWorkbench.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: { code: 'queue_busy', retryable: true } }),
        { status: 503 },
      ),
    );
    const busy = await controlAccountWorkbench(
      makeRequest(validBody),
      'steer-queued',
    );
    expect(busy.status).toBe(503);
    expect(await busy.json()).toEqual({
      error: { code: 'queue_busy', retryable: true },
    });

    // Transport loss after sending steer-queued returns steer_unconfirmed (never blind retry!).
    mocks.requestAccountWorkbench.mockRejectedValueOnce(
      new DEntryWorkerTransportUnavailable(new Error('socket hang up')),
    );
    const transportLoss = await controlAccountWorkbench(
      makeRequest(validBody),
      'steer-queued',
    );
    expect(transportLoss.status).toBe(503);
    expect(await transportLoss.json()).toEqual({
      error: { code: 'steer_unconfirmed', retryable: true },
    });
  });

  it('rejects invalid request payload before reaching Worker', async () => {
    const invalid = await controlAccountWorkbench(
      makeRequest({ accountId: 'not-a-uuid', taskId: validBody.taskId }),
      'steer-queued',
    );
    expect(invalid.status).toBe(400);
    expect(mocks.requestAccountWorkbench).not.toHaveBeenCalled();
  });
});
