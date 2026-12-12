import { describe, expect, it, vi } from 'vitest';
import type { RequestContext } from '@allrice/contracts';
import {
  DataAccessError,
  IdentityError,
  ScienceCitationGateError,
  ScienceReviewBoardError,
} from '@allrice/database';
import { POST as routePost } from '../../app/api/v1/d-entry/employees/[panelEmployeeInstanceId]/science/receipts/[receiptId]/override/route';
import {
  createScienceCitationGateHandlers,
  mapScienceCitationGateError,
  type ScienceCitationGateHttpDependencies,
} from './science-citation-gate-http';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const SESSION_ID = '44444444-4444-4444-8444-444444444444';
const EMPLOYEE_ID = '55555555-5555-4555-8555-555555555555';
const RECEIPT_ID = '66666666-6666-4666-8666-666666666666';
const DIGEST = `sha256:${'a'.repeat(64)}`;

function makeContext(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    requestId: '77777777-7777-4777-8777-777777777777',
    organizationId: ORG_ID,
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    actor: { type: 'user', id: USER_ID },
    memberships: [
      {
        id: '88888888-8888-4888-8888-888888888888',
        organizationId: ORG_ID,
        workspaceId: WORKSPACE_ID,
        userId: USER_ID,
        role: 'member',
        active: true,
      },
    ],
    authenticatedAt: '2026-12-11T00:00:00.000Z',
    ...overrides,
  };
}

function sameOriginHeaders(extra: Record<string, string> = {}) {
  return {
    origin: 'http://localhost:3000',
    host: 'localhost:3000',
    'sec-fetch-site': 'same-origin',
    'content-type': 'application/json',
    'x-allrice-organization-id': ORG_ID,
    'x-allrice-workspace-id': WORKSPACE_ID,
    'x-allrice-expected-organization-id': ORG_ID,
    'x-allrice-expected-workspace-id': WORKSPACE_ID,
    'x-allrice-expected-viewer-id': USER_ID,
    'x-allrice-expected-session-id': SESSION_ID,
    'x-allrice-expected-employee-id': EMPLOYEE_ID,
    ...extra,
  };
}

function validBody(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    workspaceId: WORKSPACE_ID,
    candidateDigest: DIGEST,
    warningIds: ['warn:doi:10.1038/s41586-020-2649-2'],
    reason: 'Crossref returned 429; manually verified DOI on publisher page.',
    ...overrides,
  });
}

function makeDependencies(
  overrides: Partial<ScienceCitationGateHttpDependencies> = {},
): ScienceCitationGateHttpDependencies {
  return {
    memberContext: vi.fn(async () => makeContext()),
    applyOverride: vi.fn(async () => ({
      overrideId: '99999999-9999-4999-8999-999999999999',
      receiptId: RECEIPT_ID,
      organizationId: ORG_ID,
      workspaceId: WORKSPACE_ID,
      publishedVersionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      seriesId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      version: 1,
      fileName: 'report.md',
      candidateDigest: DIGEST,
      actorId: USER_ID,
      warningIds: ['warn:doi:10.1038/s41586-020-2649-2'],
      reason: 'Crossref returned 429; manually verified DOI on publisher page.',
      createdAt: '2026-12-11T00:00:00.000Z',
    })),
    ...overrides,
  };
}

describe('science-citation-gate-http security & error mapping', () => {
  it('exports POST on the override route file', () => {
    expect(typeof routePost).toBe('function');
  });

  it('enforces same-origin on POST override writes', async () => {
    const handlers = createScienceCitationGateHandlers(makeDependencies());
    const res = await handlers.postReceiptOverride(
      new Request(
        `http://localhost:3000/api/v1/d-entry/employees/${EMPLOYEE_ID}/science/receipts/${RECEIPT_ID}/override`,
        {
          method: 'POST',
          headers: {
            origin: 'https://evil.example',
            host: 'localhost:3000',
            'sec-fetch-site': 'cross-site',
            'content-type': 'application/json',
          },
          body: validBody(),
        },
      ),
      {
        params: Promise.resolve({
          panelEmployeeInstanceId: EMPLOYEE_ID,
          receiptId: RECEIPT_ID,
        }),
      },
    );
    expect(res.status).toBe(403);
  });

  it('authenticates before validating path/body and rejects mismatched expected-* headers', async () => {
    const unauth = createScienceCitationGateHandlers(
      makeDependencies({ memberContext: vi.fn(async () => null) }),
    );
    const unauthRes = await unauth.postReceiptOverride(
      new Request(
        'http://localhost:3000/api/v1/d-entry/employees/not-a-uuid/science/receipts/bad/override',
        {
          method: 'POST',
          headers: sameOriginHeaders(),
          body: '{}',
        },
      ),
      {
        params: Promise.resolve({
          panelEmployeeInstanceId: 'not-a-uuid',
          receiptId: 'bad',
        }),
      },
    );
    expect(unauthRes.status).toBe(401);

    const handlers = createScienceCitationGateHandlers(makeDependencies());
    const mismatchCases = [
      {
        header: 'x-allrice-expected-session-id',
        value: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        loss: 'login',
      },
      {
        header: 'x-allrice-expected-viewer-id',
        value: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        loss: 'login',
      },
      {
        header: 'x-allrice-expected-organization-id',
        value: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        loss: 'workspace',
      },
      {
        header: 'x-allrice-workspace-id',
        value: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        loss: 'workspace',
      },
      {
        header: 'x-allrice-expected-employee-id',
        value: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        loss: 'employee',
      },
    ] as const;

    for (const item of mismatchCases) {
      const res = await handlers.postReceiptOverride(
        new Request(
          `http://localhost:3000/api/v1/d-entry/employees/${EMPLOYEE_ID}/science/receipts/${RECEIPT_ID}/override`,
          {
            method: 'POST',
            headers: sameOriginHeaders({ [item.header]: item.value }),
            body: validBody(),
          },
        ),
        {
          params: Promise.resolve({
            panelEmployeeInstanceId: EMPLOYEE_ID,
            receiptId: RECEIPT_ID,
          }),
        },
      );
      expect(res.status).toBe(403);
      expect(res.headers.get('x-allrice-panel-access-loss')).toBe(item.loss);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
  });

  it('rejects blocked receipts with 403 AUTHORIZATION_DENIED (without access-loss) and validates reason bounds', async () => {
    const blockedHandlers = createScienceCitationGateHandlers(
      makeDependencies({
        applyOverride: vi.fn(async () => {
          throw new ScienceCitationGateError('receipt_blocked_unoverridable');
        }),
      }),
    );

    const blockedRes = await blockedHandlers.postReceiptOverride(
      new Request(
        `http://localhost:3000/api/v1/d-entry/employees/${EMPLOYEE_ID}/science/receipts/${RECEIPT_ID}/override`,
        {
          method: 'POST',
          headers: sameOriginHeaders(),
          body: validBody(),
        },
      ),
      {
        params: Promise.resolve({
          panelEmployeeInstanceId: EMPLOYEE_ID,
          receiptId: RECEIPT_ID,
        }),
      },
    );
    expect(blockedRes.status).toBe(403);
    expect(blockedRes.headers.get('x-allrice-panel-access-loss')).toBeNull();
    const blockedBody = (await blockedRes.json()) as {
      error: { code: string; retryable: boolean; message: string };
    };
    expect(blockedBody.error.code).toBe('AUTHORIZATION_DENIED');
    expect(blockedBody.error.retryable).toBe(false);
    expect(blockedBody.error.message).toContain('硬阻断项禁止人工放行');

    // Reason < 5 chars -> 400 VALIDATION_FAILED
    const handlers = createScienceCitationGateHandlers(makeDependencies());
    const shortReasonRes = await handlers.postReceiptOverride(
      new Request(
        `http://localhost:3000/api/v1/d-entry/employees/${EMPLOYEE_ID}/science/receipts/${RECEIPT_ID}/override`,
        {
          method: 'POST',
          headers: sameOriginHeaders(),
          body: validBody({ reason: 'ok' }),
        },
      ),
      {
        params: Promise.resolve({
          panelEmployeeInstanceId: EMPLOYEE_ID,
          receiptId: RECEIPT_ID,
        }),
      },
    );
    expect(shortReasonRes.status).toBe(400);

    // Valid override succeeds with 200 and no-store headers
    const okRes = await handlers.postReceiptOverride(
      new Request(
        `http://localhost:3000/api/v1/d-entry/employees/${EMPLOYEE_ID}/science/receipts/${RECEIPT_ID}/override`,
        {
          method: 'POST',
          headers: sameOriginHeaders(),
          body: validBody(),
        },
      ),
      {
        params: Promise.resolve({
          panelEmployeeInstanceId: EMPLOYEE_ID,
          receiptId: RECEIPT_ID,
        }),
      },
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('cache-control')).toBe('private, no-store');
  });

  it('prioritizes auth/domain errors ahead of wrapped PG SQLSTATE and follows D4.8 error mapping (40P01/55P03/40001 -> 503, 23505 -> 409)', async () => {
    const wrapped403 = Object.assign(
      new DataAccessError('authorization_denied'),
      { cause: { code: '55P03' } },
    );
    const wrapped401 = Object.assign(
      new IdentityError('authentication_failed'),
      { cause: { code: '40P01' } },
    );
    const wrapped404 = Object.assign(
      new ScienceCitationGateError('receipt_not_found'),
      { cause: { code: '23505' } },
    );
    const wrappedConflict = Object.assign(
      new ScienceCitationGateError('receipt_already_published'),
      { cause: { code: '23505' } },
    );

    expect(mapScienceCitationGateError(wrapped403).status).toBe(403);
    expect(mapScienceCitationGateError(wrapped401).status).toBe(401);
    expect(mapScienceCitationGateError(wrapped404).status).toBe(404);
    expect(mapScienceCitationGateError(wrappedConflict).status).toBe(409);
    const stale = mapScienceCitationGateError(
      new ScienceReviewBoardError('invalid_annotation_state'),
    );
    expect(stale.status).toBe(409);
    expect(await stale.text()).toContain('最新版本');

    for (const code of ['40P01', '55P03', '40001', '57014', '53300'] as const) {
      const res = mapScienceCitationGateError(
        new Error('db contention', { cause: { code } }),
      );
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('1');
      expect(res.headers.get('x-allrice-panel-access-loss')).toBeNull();
      const body = (await res.json()) as {
        error: { retryable: boolean; message: string };
      };
      expect(body.error.retryable).toBe(true);
      expect(body.error.message).not.toContain(code);
      expect(body.error.message).not.toContain('SQL');
    }

    // D4.8: 23505 unique_violation maps to non-retryable 409 CONFLICT (no Retry-After).
    const dupRes = mapScienceCitationGateError(
      new Error('unique violation', { cause: { code: '23505' } }),
    );
    expect(dupRes.status).toBe(409);
    expect(dupRes.headers.get('retry-after')).toBeNull();
    expect(dupRes.headers.get('x-allrice-panel-access-loss')).toBeNull();
    const dupBody = (await dupRes.json()) as {
      error: { code: string; retryable: boolean; message: string };
    };
    expect(dupBody.error.code).toBe('CONFLICT');
    expect(dupBody.error.retryable).toBe(false);
    expect(dupBody.error.message).not.toContain('23505');
    expect(dupBody.error.message).not.toContain('SQL');

    // Stale expected-session-id triggers 403 access-loss even with malformed JSON body.
    const handlers = createScienceCitationGateHandlers(makeDependencies());
    const staleBeforeBody = await handlers.postReceiptOverride(
      new Request(
        `http://localhost:3000/api/v1/d-entry/employees/${EMPLOYEE_ID}/science/receipts/${RECEIPT_ID}/override`,
        {
          method: 'POST',
          headers: sameOriginHeaders({
            'x-allrice-expected-session-id': 'stale-session-id',
          }),
          body: '{invalid-json',
        },
      ),
      {
        params: Promise.resolve({
          panelEmployeeInstanceId: EMPLOYEE_ID,
          receiptId: RECEIPT_ID,
        }),
      },
    );
    expect(staleBeforeBody.status).toBe(403);
    expect(staleBeforeBody.headers.get('x-allrice-panel-access-loss')).toBe(
      'login',
    );
  });
});
