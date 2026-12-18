import { describe, expect, it, vi } from 'vitest';
import {
  MATERIALS_SCIENCE_PACK_ID,
  type RequestContext,
} from '@allrice/contracts';
import {
  DataAccessError,
  EmployeeWorkspaceAccessLost,
  ScienceReviewBoardError,
  withDEntryAccountHttpPublication,
} from '@allrice/database';
import * as nextHeaders from 'next/headers';
import * as webIdentity from '../identity/session';
import * as nativeWorker from './native-worker';
import {
  createScienceReviewBoardHandlers,
  mapScienceReviewBoardError,
  type ScienceReviewBoardHttpDependencies,
} from './science-review-board-http';

vi.mock('next/headers', async (original) => ({
  ...(await original<typeof nextHeaders>()),
  cookies: vi.fn(),
}));

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const WS_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const SESSION_ID = '44444444-4444-4444-8444-444444444444';
const EMP_ID = '55555555-5555-4555-8555-555555555555';
const SERIES_ID = '66666666-6666-4666-8666-666666666666';
const VERSION_ID = '77777777-7777-4777-8777-777777777777';
const VERSION_V2_ID = '88888888-8888-4888-8888-888888888888';
const ANNOT_ID = '99999999-9999-4999-8999-999999999999';
const CHECKSUM = `sha256:${'a'.repeat(64)}`;

function memberContext(): RequestContext {
  return {
    requestId: 'req-science-board-test',
    organizationId: ORG_ID,
    workspaceId: WS_ID,
    sessionId: SESSION_ID,
    authenticatedAt: '2026-12-11T00:00:00.000Z',
    actor: { type: 'user', id: USER_ID },
    memberships: [
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        organizationId: ORG_ID,
        workspaceId: WS_ID,
        userId: USER_ID,
        role: 'member',
        active: true,
      },
    ],
  };
}

function validIdentityHeaders() {
  return {
    origin: 'https://allrice.example.test',
    host: 'allrice.example.test',
    'x-allrice-organization-id': ORG_ID,
    'x-allrice-workspace-id': WS_ID,
    'x-allrice-expected-organization-id': ORG_ID,
    'x-allrice-expected-workspace-id': WS_ID,
    'x-allrice-expected-viewer-id': USER_ID,
    'x-allrice-expected-session-id': SESSION_ID,
  };
}

describe('science-review-board-http handlers', () => {
  it('discloses a complete plain-text preview only after its final live qualification', async () => {
    const bytes = Buffer.from('# 参考来源\n<p>纯文本</p>\n');
    const preview = {
      fileName: 'sources.md',
      mediaType: 'text/markdown',
      sizeBytes: bytes.length,
      maximum: 1024,
      open: async () => new Blob([bytes]).stream(),
      reauthorize: vi.fn(),
    };
    const openDraftPreview = vi.fn<
      ScienceReviewBoardHttpDependencies['openDraftPreview']
    >(async () => preview);
    const handlers = createScienceReviewBoardHandlers({
      memberContext: async () => memberContext(),
      openDraftPreview,
    });
    const url = `https://allrice.example.test/preview?workspaceId=${WS_ID}&threadId=${SERIES_ID}`;
    const route = {
      params: Promise.resolve({
        panelEmployeeInstanceId: EMP_ID,
        receiptId: VERSION_ID,
      }),
    };
    const headers = {
      ...validIdentityHeaders(),
      'x-allrice-candidate-digest': CHECKSUM,
    };
    const read = (extra?: Record<string, string>) =>
      handlers.previewDraft(
        new Request(url, { headers: { ...headers, ...extra } }),
        route,
      );

    const ok = await read();
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('private, no-store');
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff');
    expect(ok.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(Buffer.from(await ok.arrayBuffer())).toEqual(bytes);
    expect(openDraftPreview.mock.calls[0]?.[1]).toEqual({
      workspaceId: WS_ID,
      employeeInstanceId: EMP_ID,
      threadId: SERIES_ID,
      receiptId: VERSION_ID,
      candidateDigest: CHECKSUM,
    });
    expect(preview.reauthorize).toHaveBeenCalledTimes(1);

    preview.reauthorize.mockRejectedValueOnce(
      new DataAccessError('authorization_denied'),
    );
    const revoked = await read();
    expect(revoked.status).toBe(403);
    expect((await revoked.arrayBuffer()).byteLength).toBe(0);

    openDraftPreview.mockClear();
    const ranged = await read({ Range: 'bytes=0-5' });
    expect(ranged.status).toBe(400);
    expect((await ranged.arrayBuffer()).byteLength).toBe(0);
    const switched = await read({
      'x-allrice-expected-employee-id': VERSION_V2_ID,
    });
    expect(switched.status).toBe(403);
    expect((await switched.arrayBuffer()).byteLength).toBe(0);
    expect(openDraftPreview).not.toHaveBeenCalled();
  });

  it.each([
    ['image/png', Buffer.from('<svg onload="alert(1)"></svg>')],
    ['text/markdown', Buffer.from([0xc3, 0x28])],
  ])(
    'returns zero bytes for mislabeled or malformed %s data',
    async (mediaType, bytes) => {
      const reauthorize = vi.fn();
      const handlers = createScienceReviewBoardHandlers({
        memberContext: async () => memberContext(),
        openDraftPreview: async () => ({
          fileName: 'candidate',
          mediaType,
          sizeBytes: bytes.length,
          maximum: 1024,
          open: async () => new Blob([bytes]).stream(),
          reauthorize,
        }),
      });
      const response = await handlers.previewDraft(
        new Request(
          `https://allrice.example.test/preview?workspaceId=${WS_ID}&threadId=${SERIES_ID}`,
          {
            headers: {
              ...validIdentityHeaders(),
              'x-allrice-candidate-digest': CHECKSUM,
            },
          },
        ),
        {
          params: Promise.resolve({
            panelEmployeeInstanceId: EMP_ID,
            receiptId: VERSION_ID,
          }),
        },
      );
      expect(response.status).toBe(404);
      expect((await response.arrayBuffer()).byteLength).toBe(0);
      expect(reauthorize).not.toHaveBeenCalled();
    },
  );

  it('enforces sameOriginBrowserWrite on POST and PATCH endpoints', async () => {
    const addAnnotation = vi.fn();
    const markAnnotationAddressed = vi.fn();
    const createRevisionDraft = vi.fn();
    const handlers = createScienceReviewBoardHandlers({
      memberContext: async () => memberContext(),
      addAnnotation,
      markAnnotationAddressed,
      createRevisionDraft,
    });

    const crossOriginHeaders = {
      ...validIdentityHeaders(),
      origin: 'https://evil.example.net',
      'content-type': 'application/json',
    };

    const postAnnotRes = await handlers.postAnnotation(
      new Request(
        `https://allrice.example.test/api/v1/d-entry/employees/${EMP_ID}/science/bundles/${VERSION_ID}/annotations`,
        {
          method: 'POST',
          headers: crossOriginHeaders,
          body: JSON.stringify({
            workspaceId: WS_ID,
            checksum: CHECKSUM,
            anchor: {
              kind: 'rect',
              panelId: 'main',
              x0: 0.1,
              y0: 0.1,
              x1: 0.5,
              y1: 0.5,
            },
            body: 'Cross-origin attempt',
          }),
        },
      ),
      {
        params: Promise.resolve({
          panelEmployeeInstanceId: EMP_ID,
          bundleId: VERSION_ID,
        }),
      },
    );
    expect(postAnnotRes.status).toBe(403);
    expect(addAnnotation).not.toHaveBeenCalled();

    const patchAnnotRes = await handlers.patchAnnotation(
      new Request(
        `https://allrice.example.test/api/v1/d-entry/employees/${EMP_ID}/science/bundles/${VERSION_ID}/annotations`,
        {
          method: 'PATCH',
          headers: crossOriginHeaders,
          body: JSON.stringify({
            workspaceId: WS_ID,
            annotationId: ANNOT_ID,
            resultVersionId: VERSION_V2_ID,
            resolution: 'Cross-origin patch',
          }),
        },
      ),
      {
        params: Promise.resolve({
          panelEmployeeInstanceId: EMP_ID,
          bundleId: VERSION_ID,
        }),
      },
    );
    expect(patchAnnotRes.status).toBe(403);
    expect(markAnnotationAddressed).not.toHaveBeenCalled();

    const draftRes = await handlers.postRevisionDraft(
      new Request(
        `https://allrice.example.test/api/v1/d-entry/employees/${EMP_ID}/science/bundles/${VERSION_ID}/revision-draft`,
        {
          method: 'POST',
          headers: crossOriginHeaders,
          body: JSON.stringify({
            workspaceId: WS_ID,
            annotationIds: [ANNOT_ID],
          }),
        },
      ),
      {
        params: Promise.resolve({
          panelEmployeeInstanceId: EMP_ID,
          bundleId: VERSION_ID,
        }),
      },
    );
    expect(draftRes.status).toBe(403);
    expect(createRevisionDraft).not.toHaveBeenCalled();
  });

  it('rejects mismatched expected-* identity headers with 403 + x-allrice-panel-access-loss', async () => {
    const listBundles = vi.fn();
    const handlers = createScienceReviewBoardHandlers({
      memberContext: async () => memberContext(),
      listBundles,
    });

    const cases: Array<[string, string, string]> = [
      [
        'x-allrice-expected-session-id',
        '99999999-9999-4999-8999-000000000001',
        'login',
      ],
      [
        'x-allrice-expected-viewer-id',
        '99999999-9999-4999-8999-000000000002',
        'login',
      ],
      [
        'x-allrice-expected-organization-id',
        '99999999-9999-4999-8999-000000000003',
        'workspace',
      ],
      [
        'x-allrice-expected-workspace-id',
        '99999999-9999-4999-8999-000000000004',
        'workspace',
      ],
    ];

    for (const [header, wrongValue, expectedScope] of cases) {
      const response = await handlers.listBundles(
        new Request(
          `https://allrice.example.test/api/v1/d-entry/employees/${EMP_ID}/science/bundles?workspaceId=${WS_ID}`,
          {
            method: 'GET',
            headers: {
              ...validIdentityHeaders(),
              [header]: wrongValue,
            },
          },
        ),
        { params: Promise.resolve({ panelEmployeeInstanceId: EMP_ID }) },
      );
      expect(response.status).toBe(403);
      expect(response.headers.get('x-allrice-panel-access-loss')).toBe(
        expectedScope,
      );
    }
    expect(listBundles).not.toHaveBeenCalled();
  });

  it('withdraws a completed list when its live access changes before disclosure', async () => {
    const listBundles = vi.fn().mockResolvedValue({
      bundles: [{ title: 'PRIVATE RESULT' }],
      draftReceipts: [],
    });
    const reauthorizeBoard = vi.fn(async () => {
      expect(listBundles).toHaveBeenCalledTimes(1);
      throw new ScienceReviewBoardError('pack_not_enabled');
    });
    const handlers = createScienceReviewBoardHandlers({
      memberContext: async () => memberContext(),
      listBundles,
      reauthorizeBoard,
    });
    const response = await handlers.listBundles(
      new Request(`https://allrice.example.test/bundles?workspaceId=${WS_ID}`, {
        headers: validIdentityHeaders(),
      }),
      { params: Promise.resolve({ panelEmployeeInstanceId: EMP_ID }) },
    );
    expect(reauthorizeBoard).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain('PRIVATE RESULT');
  });

  it.each([
    ['binds the exact source for HTTP publication', 200],
    ['withholds the result when the original delivery loses access', 404],
  ])('DOI recheck %s', async (_label, status) => {
    const session = vi
      .spyOn(webIdentity, 'getRequestContext')
      .mockResolvedValue(memberContext());
    const cookies = vi.mocked(nextHeaders.cookies).mockResolvedValue({
      get: () => ({ value: 'fixture-session-token' }),
    } as Awaited<ReturnType<typeof nextHeaders.cookies>>);
    const doi = '10.1038/fixture-recheck';
    const receiptId = ANNOT_ID;
    const providerResult = vi
      .spyOn(nativeWorker, 'requestScienceCitationRecheck')
      .mockResolvedValue(
        Response.json({
          organizationId: ORG_ID,
          workspaceId: WS_ID,
          employeeInstanceId: EMP_ID,
          viewerId: USER_ID,
          seriesId: SERIES_ID,
          versionId: VERSION_ID,
          receiptId,
          items: [{ entryIndex: 0, doi, verdict: 'verified' }],
        }),
      );
    const reauthorizeBoard = vi.fn(async () => {
      expect(providerResult).toHaveBeenCalledOnce();
      if (status === 404) throw new ScienceReviewBoardError('bundle_not_found');
      return true;
    });
    try {
      const { response, proof } = await withDEntryAccountHttpPublication(
        async (current) => {
          const response = await createScienceReviewBoardHandlers({
            reauthorizeBoard,
          }).recheckCitations(
            new Request('https://allrice.example.test/recheck', {
              method: 'POST',
              headers: {
                ...validIdentityHeaders(),
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                workspaceId: WS_ID,
                versionId: VERSION_ID,
                receiptId,
                entries: [{ entryIndex: 0, doi }],
              }),
            }),
            {
              params: Promise.resolve({
                panelEmployeeInstanceId: EMP_ID,
                bundleId: SERIES_ID,
              }),
            },
          );
          return { response, proof: current() };
        },
      );
      expect(reauthorizeBoard).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: SESSION_ID }),
        {
          workspaceId: WS_ID,
          employeeInstanceId: EMP_ID,
          versionIds: [VERSION_ID],
          requireRelease: true,
        },
        expect.any(AbortSignal),
      );
      expect(response.status).toBe(status);
      if (status === 200) {
        expect(proof).toEqual({
          organizationId: ORG_ID,
          personId: USER_ID,
          workspaceId: WS_ID,
          loginSessionId: SESSION_ID,
          sources: [],
          scienceCitation: {
            employeeInstanceId: EMP_ID,
            versionId: VERSION_ID,
            receiptId,
          },
        });
        expect(await response.json()).toMatchObject({ receiptId });
      } else {
        expect(proof).toBeUndefined();
        expect(response.headers.get('x-allrice-panel-access-loss')).toBe(
          'item',
        );
        expect(await response.text()).not.toContain(doi);
      }
    } finally {
      providerResult.mockRestore();
      cookies.mockReset();
      session.mockRestore();
    }
  });

  it.each(['warn', 'blocked'])(
    'withdraws a %s draft when its last access check fails',
    async (partition) => {
      const listBundles = vi.fn().mockResolvedValue({
        bundles: [],
        draftReceipts: [{ receiptId: VERSION_ID, title: 'PRIVATE DRAFT' }],
      });
      const reauthorizeBoard = vi.fn(async () => {
        throw new ScienceReviewBoardError('bundle_not_found');
      });
      const handlers = createScienceReviewBoardHandlers({
        memberContext: async () => memberContext(),
        listBundles,
        reauthorizeBoard,
      });
      const response = await handlers.listBundles(
        new Request(
          `https://allrice.example.test/bundles?workspaceId=${WS_ID}&partition=${partition}`,
          {
            headers: validIdentityHeaders(),
          },
        ),
        { params: Promise.resolve({ panelEmployeeInstanceId: EMP_ID }) },
      );
      expect(reauthorizeBoard).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          versionIds: [],
          receiptIds: [VERSION_ID],
        }),
        expect.any(AbortSignal),
      );
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain('PRIVATE DRAFT');
    },
  );

  it('routes valid GET list, GET series, POST annotation, PATCH addressed, and POST revision-draft cleanly', async () => {
    const listBundles = vi.fn().mockResolvedValue({
      organizationId: ORG_ID,
      workspaceId: WS_ID,
      viewerId: USER_ID,
      employeeInstanceId: EMP_ID,
      canWrite: true,
      bundles: [],
      draftReceipts: [],
      nextCursor: null,
    });
    const readSeries = vi.fn().mockResolvedValue({
      organizationId: ORG_ID,
      workspaceId: WS_ID,
      viewerId: USER_ID,
      employeeInstanceId: EMP_ID,
      canWrite: true,
      seriesId: SERIES_ID,
      manifestType: 'research-figure-bundle',
      title: 'NCM811 Retention',
      versions: [],
    });
    const addAnnotation = vi.fn().mockResolvedValue({
      organizationId: ORG_ID,
      workspaceId: WS_ID,
      viewerId: USER_ID,
      employeeInstanceId: EMP_ID,
      seriesId: SERIES_ID,
      annotation: {
        id: ANNOT_ID,
        versionId: VERSION_ID,
        actorId: USER_ID,
        checksum: CHECKSUM,
        revision: 1,
        state: 'submitted',
        anchor: {
          kind: 'rect',
          panelId: 'main',
          x0: 0.1,
          y0: 0.2,
          x1: 0.5,
          y1: 0.6,
        },
        body: 'Add error bars',
        axisLabel: null,
        resultVersionId: null,
        resolution: null,
        createdAt: '2026-12-11T00:00:00.000Z',
        submittedAt: '2026-12-11T00:00:00.000Z',
        updatedAt: '2026-12-11T00:00:00.000Z',
      },
      idempotentReplay: false,
    });
    const markAnnotationAddressed = vi.fn().mockResolvedValue({
      organizationId: ORG_ID,
      workspaceId: WS_ID,
      viewerId: USER_ID,
      employeeInstanceId: EMP_ID,
      seriesId: SERIES_ID,
      annotation: {
        id: ANNOT_ID,
        versionId: VERSION_ID,
        actorId: USER_ID,
        checksum: CHECKSUM,
        revision: 1,
        state: 'addressed',
        anchor: {
          kind: 'rect',
          panelId: 'main',
          x0: 0.1,
          y0: 0.2,
          x1: 0.5,
          y1: 0.6,
        },
        body: 'Add error bars',
        axisLabel: null,
        resultVersionId: VERSION_V2_ID,
        resolution: 'Confirmed in v2',
        createdAt: '2026-12-11T00:00:00.000Z',
        submittedAt: '2026-12-11T00:00:00.000Z',
        updatedAt: '2026-12-11T00:05:00.000Z',
      },
    });
    const createRevisionDraft = vi.fn().mockResolvedValue({
      organizationId: ORG_ID,
      workspaceId: WS_ID,
      viewerId: USER_ID,
      employeeInstanceId: EMP_ID,
      seriesId: SERIES_ID,
      sourceVersionId: VERSION_ID,
      sourceVersion: 1,
      targetVersion: 2,
      manifestType: 'research-figure-bundle',
      checksum: CHECKSUM,
      annotationIds: [ANNOT_ID],
      draftDigest: CHECKSUM,
      draftText: '请基于不可变版本 v1 修改...',
      referenceMetadata: {
        packId: MATERIALS_SCIENCE_PACK_ID,
        seriesId: SERIES_ID,
        sourceVersionId: VERSION_ID,
        sourceVersion: 1,
        checksum: CHECKSUM,
        manifestType: 'research-figure-bundle',
        annotationIds: [ANNOT_ID],
      },
    });

    const handlers = createScienceReviewBoardHandlers({
      memberContext: async () => memberContext(),
      listBundles,
      readSeries,
      reauthorizeBoard: async () => true,
      addAnnotation,
      markAnnotationAddressed,
      createRevisionDraft,
    });

    const listRes = await handlers.listBundles(
      new Request(
        `https://allrice.example.test/api/v1/d-entry/employees/${EMP_ID}/science/bundles?workspaceId=${WS_ID}&manifestType=research-figure-bundle&limit=10`,
        { method: 'GET', headers: validIdentityHeaders() },
      ),
      { params: Promise.resolve({ panelEmployeeInstanceId: EMP_ID }) },
    );
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get('cache-control')).toContain('no-store');
    expect(listBundles).toHaveBeenCalledTimes(1);

    const seriesRes = await handlers.readBundleSeries(
      new Request(
        `https://allrice.example.test/api/v1/d-entry/employees/${EMP_ID}/science/bundles/${SERIES_ID}?workspaceId=${WS_ID}`,
        { method: 'GET', headers: validIdentityHeaders() },
      ),
      {
        params: Promise.resolve({
          panelEmployeeInstanceId: EMP_ID,
          bundleId: SERIES_ID,
        }),
      },
    );
    expect(seriesRes.status).toBe(200);
    expect(readSeries).toHaveBeenCalledTimes(1);

    const postRes = await handlers.postAnnotation(
      new Request(
        `https://allrice.example.test/api/v1/d-entry/employees/${EMP_ID}/science/bundles/${VERSION_ID}/annotations`,
        {
          method: 'POST',
          headers: {
            ...validIdentityHeaders(),
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            workspaceId: WS_ID,
            checksum: CHECKSUM,
            anchor: {
              kind: 'rect',
              panelId: 'main',
              x0: 0.1,
              y0: 0.2,
              x1: 0.5,
              y1: 0.6,
            },
            body: 'Add error bars',
          }),
        },
      ),
      {
        params: Promise.resolve({
          panelEmployeeInstanceId: EMP_ID,
          bundleId: VERSION_ID,
        }),
      },
    );
    expect(postRes.status).toBe(201);
    expect(addAnnotation).toHaveBeenCalledTimes(1);

    const patchRes = await handlers.patchAnnotation(
      new Request(
        `https://allrice.example.test/api/v1/d-entry/employees/${EMP_ID}/science/bundles/${VERSION_ID}/annotations`,
        {
          method: 'PATCH',
          headers: {
            ...validIdentityHeaders(),
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            workspaceId: WS_ID,
            annotationId: ANNOT_ID,
            resultVersionId: VERSION_V2_ID,
            resolution: 'Confirmed in v2',
          }),
        },
      ),
      {
        params: Promise.resolve({
          panelEmployeeInstanceId: EMP_ID,
          bundleId: VERSION_ID,
        }),
      },
    );
    expect(patchRes.status).toBe(200);
    expect(markAnnotationAddressed).toHaveBeenCalledTimes(1);

    const draftRes = await handlers.postRevisionDraft(
      new Request(
        `https://allrice.example.test/api/v1/d-entry/employees/${EMP_ID}/science/bundles/${VERSION_ID}/revision-draft`,
        {
          method: 'POST',
          headers: {
            ...validIdentityHeaders(),
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            workspaceId: WS_ID,
            annotationIds: [ANNOT_ID],
          }),
        },
      ),
      {
        params: Promise.resolve({
          panelEmployeeInstanceId: EMP_ID,
          bundleId: VERSION_ID,
        }),
      },
    );
    expect(draftRes.status).toBe(200);
    expect(createRevisionDraft).toHaveBeenCalledTimes(1);
  });

  it('enforces D4.8 error mapping priority (auth/domain > PG concurrency 503 > safe 500)', async () => {
    // Wrapped PG SQLSTATE under DataAccessError stays 403
    const authWithPgCause = new DataAccessError('authorization_denied');
    Object.assign(authWithPgCause, { cause: { code: '40P01' } });
    expect(mapScienceReviewBoardError(authWithPgCause).status).toBe(403);
    expect(
      mapScienceReviewBoardError(authWithPgCause).headers.get(
        'x-allrice-panel-access-loss',
      ),
    ).toBeNull();
    expect(
      mapScienceReviewBoardError(new EmployeeWorkspaceAccessLost()).headers.get(
        'x-allrice-panel-access-loss',
      ),
    ).toBe('workspace');

    // Pack disabled returns 403 + x-allrice-panel-access-loss: employee
    const packOff = mapScienceReviewBoardError(
      new ScienceReviewBoardError('pack_not_enabled'),
    );
    expect(packOff.status).toBe(403);
    expect(packOff.headers.get('x-allrice-panel-access-loss')).toBe('employee');
    expect(packOff.headers.get('x-allrice-science-pack-disabled')).toBe('1');

    // Checksum mismatch returns 409
    expect(
      mapScienceReviewBoardError(
        new ScienceReviewBoardError('checksum_mismatch'),
      ).status,
    ).toBe(409);

    // PG concurrency codes map to 503 + Retry-After: 1 on member routes (never 409)
    for (const sqlState of ['40P01', '55P03', '40001', '23505']) {
      const res = mapScienceReviewBoardError(
        Object.assign(new Error('pg contention'), { code: sqlState }),
      );
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('1');
    }

    // Unhandled error leaks zero SQL details
    const rawErr = mapScienceReviewBoardError(
      new Error('SELECT secret FROM allrice_sessions'),
    );
    expect(rawErr.status).toBe(500);
    const body = await rawErr.text();
    expect(body).not.toContain('allrice_sessions');
    expect(body).not.toContain('SELECT');
  });

  it('ignores empty ?limit= query param and checks expected-* headers before reading JSON bodies (P3-2)', async () => {
    const listBundles = vi.fn().mockResolvedValue({
      organizationId: ORG_ID,
      workspaceId: WS_ID,
      viewerId: USER_ID,
      employeeInstanceId: EMP_ID,
      canWrite: true,
      bundles: [],
      draftReceipts: [],
      nextCursor: null,
    });
    const addAnnotation = vi.fn();
    const handlers = createScienceReviewBoardHandlers({
      memberContext: async () => memberContext(),
      listBundles,
      reauthorizeBoard: async () => true,
      addAnnotation,
    });

    const listRes = await handlers.listBundles(
      new Request(
        `https://allrice.example.test/api/v1/d-entry/employees/${EMP_ID}/science/bundles?workspaceId=${WS_ID}&limit=`,
        { method: 'GET', headers: validIdentityHeaders() },
      ),
      { params: Promise.resolve({ panelEmployeeInstanceId: EMP_ID }) },
    );
    expect(listRes.status).toBe(200);
    expect(listBundles).toHaveBeenCalledWith(
      expect.anything(),
      EMP_ID,
      expect.not.objectContaining({ limit: 0 }),
    );

    // Malformed JSON with mismatched viewer header must return 403 (header check before JSON parse)
    const badPostRes = await handlers.postAnnotation(
      new Request(
        `https://allrice.example.test/api/v1/d-entry/employees/${EMP_ID}/science/bundles/${VERSION_ID}/annotations`,
        {
          method: 'POST',
          headers: {
            ...validIdentityHeaders(),
            'content-type': 'application/json',
            'x-allrice-expected-viewer-id':
              '99999999-9999-4999-8999-000000000099',
          },
          body: '{invalid-json',
        },
      ),
      {
        params: Promise.resolve({
          panelEmployeeInstanceId: EMP_ID,
          bundleId: VERSION_ID,
        }),
      },
    );
    expect(badPostRes.status).toBe(403);
    expect(badPostRes.headers.get('x-allrice-panel-access-loss')).toBe('login');
    expect(addAnnotation).not.toHaveBeenCalled();
  });
});
