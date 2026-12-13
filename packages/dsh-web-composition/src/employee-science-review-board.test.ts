import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { materialsSciencePackRelease } from '@allrice/contracts';
import {
  bindEmployeeScienceReviewBoard,
  buildScienceRasterUrl,
  canOverlayCompare,
  clampNormalized,
  computePhysicalAxisLabel,
  formatScienceBundleResourceAddress,
  insertScienceRevisionDraftText,
  isSafeDoiHref,
  isSafeSameOriginRasterUrl,
  parseScienceBundleResourceAddress,
  SCIENCE_REVIEW_BOARD_TAB,
} from './employee-science-review-board';
import {
  peekCachedIndustryPacks,
  readScopedIndustryPacks,
  switchIndustryPackScope,
} from './employee-science-pack-http';
import {
  createScienceReviewBoardCache,
  ScienceReviewBoardClientError,
  scienceReviewBoardScopeKey,
  sharedScienceReviewBoardCache,
  type ScienceBundleListItemClient,
  type ScienceBundleVersionClient,
  type ScienceReviewBoardScope,
} from './employee-science-review-board-client';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const WS_A = '33333333-3333-4333-8333-333333333333';
const VIEWER_A = '44444444-4444-4444-8444-444444444444';
const EMP_A = '55555555-5555-4555-8555-555555555555';
const EMP_B = '66666666-6666-4666-8666-666666666666';
const SERIES_ID = '77777777-7777-4777-8777-777777777777';
const VER_1 = '88888888-8888-4888-8888-888888888888';
const VER_2 = '99999999-9999-4999-8999-999999999999';
const THREAD_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OBJ_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CHECKSUM = `sha256:${'a'.repeat(64)}`;

function makeScope(
  overrides: Partial<ScienceReviewBoardScope> = {},
): ScienceReviewBoardScope {
  return {
    organizationId: ORG_A,
    workspaceId: WS_A,
    viewerId: VIEWER_A,
    loginSessionId: 'session-alpha',
    employeeInstanceId: EMP_A,
    ...overrides,
  };
}

function makeVersion(
  overrides: Partial<ScienceBundleVersionClient> = {},
): ScienceBundleVersionClient {
  return {
    versionId: VER_1,
    seriesId: SERIES_ID,
    version: 1,
    parentVersionId: null,
    threadId: THREAD_ID,
    objectId: OBJ_ID,
    fileName: 'fig1.png',
    title: 'LiFePO4 充放电曲线',
    format: 'png',
    mediaType: 'image/png',
    sizeBytes: 1024,
    checksum: CHECKSUM,
    changeSummary: null,
    manifestType: 'research-figure-bundle',
    replacesFeedbackIds: [],
    preview: {
      panelId: 'panel-a',
      axes: {
        xLabel: 'Capacity',
        yLabel: 'Voltage',
        xUnit: 'mAh/g',
        yUnit: 'V',
        xMin: 0,
        xMax: 160,
        yMin: 2.5,
        yMax: 4.2,
      },
      figure: {
        curves: [
          {
            id: 'c1',
            label: '0.1C',
            points: [
              { x: 0, y: 3.1 },
              { x: 160, y: 3.6 },
            ],
          },
        ],
      },
    },
    receipt: null,
    annotations: [],
    createdAt: '2026-12-11T00:00:00.000Z',
    ...overrides,
  };
}

describe('employee-science-review-board pure guards & helpers', () => {
  it('enforces strict overlay compare guard on matching panelId, units, and ranges', () => {
    const v1 = makeVersion({ versionId: VER_1, version: 1 });
    const v2SameAxes = makeVersion({ versionId: VER_2, version: 2 });
    expect(canOverlayCompare(v1, v2SameAxes)).toEqual({ allowed: true });

    // Reject same version
    expect(canOverlayCompare(v1, v1).allowed).toBe(false);

    // Reject mismatched panelId
    const v2DiffPanel = makeVersion({
      versionId: VER_2,
      version: 2,
      preview: { ...v1.preview, panelId: 'panel-b' },
    });
    expect(canOverlayCompare(v1, v2DiffPanel).allowed).toBe(false);

    // Reject mismatched unit
    const v2DiffUnit = makeVersion({
      versionId: VER_2,
      version: 2,
      preview: {
        ...v1.preview,
        axes: { ...v1.preview.axes!, xUnit: 'Ah/kg' },
      },
    });
    expect(canOverlayCompare(v1, v2DiffUnit).allowed).toBe(false);

    // Reject mismatched axis range
    const v2DiffRange = makeVersion({
      versionId: VER_2,
      version: 2,
      preview: {
        ...v1.preview,
        axes: { ...v1.preview.axes!, xMax: 200 },
      },
    });
    expect(canOverlayCompare(v1, v2DiffRange).allowed).toBe(false);
  });

  it('validates DOI links, same-origin raster URLs, resource addresses, and normalized coords', () => {
    expect(isSafeDoiHref('10.1038/s41586-024-00001-x')).toBe(
      'https://doi.org/10.1038/s41586-024-00001-x',
    );
    expect(isSafeDoiHref('javascript:alert(1)')).toBeNull();
    expect(isSafeDoiHref('https://evil.test/10.1038/x')).toBeNull();

    expect(isSafeSameOriginRasterUrl('/api/v1/files/123')).toBe(true);
    expect(isSafeSameOriginRasterUrl('//evil.test/x.png')).toBe(false);
    expect(isSafeSameOriginRasterUrl('https://evil.test/x.png')).toBe(false);
    expect(isSafeSameOriginRasterUrl('javascript:alert(1)')).toBe(false);

    const addr = formatScienceBundleResourceAddress({
      sessionId: 'sess/1',
      seriesId: SERIES_ID,
      versionId: VER_2,
    });
    expect(parseScienceBundleResourceAddress(addr)).toEqual({
      sessionId: 'sess/1',
      seriesId: SERIES_ID,
      versionId: VER_2,
    });
    expect(
      parseScienceBundleResourceAddress('dsh-resource://other/123'),
    ).toBeNull();

    expect(clampNormalized(-0.5)).toBe(0);
    expect(clampNormalized(1.8)).toBe(1);
    expect(clampNormalized(0.123456)).toBe(0.1235);

    const v1 = makeVersion();
    expect(
      computePhysicalAxisLabel(
        { kind: 'rect', panelId: 'panel-a', x0: 0.25, y0: 0, x1: 0.5, y1: 0.5 },
        v1,
      ),
    ).toContain('Capacity: 40.00–80.00 mAh/g');
    expect(
      computePhysicalAxisLabel(
        {
          kind: 'peak',
          spectrumId: 'panel-a',
          position: 31.82,
          unit: '2theta_deg',
          peakId: 'Si-111',
        },
        v1,
      ),
    ).toBe('Peak (Si-111) @ 31.82 2theta_deg');
  });

  it('inserts Option A draft text into composer with zero auto-send', () => {
    const insertedTexts: string[] = [];
    const focusInput = vi.fn();
    const submitSpy = vi.fn();
    const inputActions = {
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
      insertText: (text: string) => {
        insertedTexts.push(text);
        return true;
      },
      submit: submitSpy,
    };

    const res = insertScienceRevisionDraftText(
      { inputActions, focusInput },
      '[科研评审修订草稿] 请根据批注 #1 更新误差棒',
    );
    expect(res).toEqual({ inserted: true, method: 'input_actions' });
    expect(insertedTexts).toHaveLength(1);
    expect(insertedTexts[0]).toContain('[科研评审修订草稿]');
    expect(focusInput).toHaveBeenCalledTimes(1);
    expect(submitSpy).not.toHaveBeenCalled();

    // Fallback to requestDraftInit when inputActions unavailable
    const initSpy = vi.fn(() => true);
    const fallbackRes = insertScienceRevisionDraftText(
      { requestDraftInit: initSpy, focusInput },
      '修订草稿 B',
    );
    expect(fallbackRes).toEqual({ inserted: true, method: 'draft_init' });
    expect(initSpy).toHaveBeenCalledWith('修订草稿 B');
  });

  it('round-trips the full pending request ID and scopes raster URLs', () => {
    const requestId = `dsh-delivery:${'a'.repeat(64)}:${'b'.repeat(64)}`;
    expect(
      parseScienceBundleResourceAddress(
        formatScienceBundleResourceAddress({ sessionId: 'sess-1', requestId }),
      ),
    ).toMatchObject({ sessionId: 'sess-1', requestId });
    // Raster URL helper produces safe same-origin authenticated panel download route
    const rasterUrl = buildScienceRasterUrl(makeScope(), OBJ_ID);
    expect(rasterUrl).toBe(
      `/api/v1/d-entry/employees/${EMP_A}/science/rasters/${OBJ_ID}?workspaceId=${WS_A}`,
    );
    expect(isSafeSameOriginRasterUrl(rasterUrl)).toBe(true);
    expect(buildScienceRasterUrl(makeScope(), undefined)).toBeUndefined();
  });
});

describe('createScienceReviewBoardCache scope isolation & access-loss clearing (D3 / S1)', () => {
  it('keeps live tab selections independent and clears them on resource withdrawal', () => {
    const cache = createScienceReviewBoardCache();
    const scope = makeScope();
    const key = scienceReviewBoardScopeKey(scope);
    cache.switchScope(key);
    const a = new AbortController();
    const b = new AbortController();
    const data = {
      ...scope,
      canWrite: true,
      bundles: [],
      draftReceipts: [],
      nextCursor: null,
    };
    const view = {
      authority: cache.getBoardAuthority(),
      listData: data,
      bundles: [],
      draftReceipts: [],
      nextCursor: null,
      warnCursor: null,
      history: null,
      historyOpen: false,
      selectedSeriesId: SERIES_ID,
      selectedDraftReceiptId: null,
      seriesData: null,
      activeVersionId: VER_1,
      compareVersionId: null,
      compareMode: 'single' as const,
      followRequest: false,
    };
    cache.rememberBoardView(key, 'delivery-a', view, a.signal);
    cache.rememberBoardView(
      key,
      'delivery-b',
      {
        ...view,
        activeVersionId: VER_2,
        compareVersionId: VER_1,
        compareMode: 'side_by_side',
      },
      b.signal,
    );
    const staleRead = cache.getScopeSignal();
    cache.invalidate();
    expect(staleRead.aborted).toBe(true);
    cache.rememberBoardView(
      key,
      'delivery-a',
      { ...view, activeVersionId: VER_2 },
      a.signal,
    );
    expect(
      cache.peekBoardView(key, 'delivery-a', a.signal)?.activeVersionId,
    ).toBe(VER_2);
    expect(cache.peekBoardView(key, 'delivery-b', b.signal)?.compareMode).toBe(
      'side_by_side',
    );

    a.abort();
    expect(cache.peekBoardView(key, 'delivery-a', a.signal)).toBeUndefined();
    expect(
      cache.peekBoardView(key, 'delivery-a', new AbortController().signal),
    ).toBeUndefined();
    expect(cache.peekBoardView(key, 'delivery-b', b.signal)).toBeDefined();

    const inFlight = cache.getScopeSignal();
    cache.evictDeniedResource(scope);
    expect(inFlight.aborted).toBe(true);
    expect(view.authority.aborted).toBe(true);
    expect(cache.peekBoardView(key, 'delivery-b', b.signal)).toBeUndefined();
    cache.switchScope(key);
    cache.rememberBoardView(key, 'delivery-b', view, b.signal);
    expect(cache.peekBoardView(key, 'delivery-b', b.signal)).toBeUndefined();
  });

  it('partitions the exact version cache and clears derived snapshots on a missing raster', async () => {
    const cache = createScienceReviewBoardCache();
    const scope = makeScope();
    const signal = new AbortController().signal;
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url = new URL(String(input), 'https://example.test');
        if (url.pathname.includes('/rasters/'))
          return new Response(null, { status: 404 });
        const exact = url.searchParams.get('versionId') === VER_2;
        return Response.json({
          organizationId: ORG_A,
          workspaceId: WS_A,
          viewerId: VIEWER_A,
          employeeInstanceId: EMP_A,
          canWrite: true,
          seriesId: SERIES_ID,
          manifestType: 'research-figure-bundle',
          title: 'Series',
          versions: [
            makeVersion(exact ? { versionId: VER_2, version: 2 } : {}),
          ],
        });
      });
    const lost = vi.fn();
    const unsubscribe = cache.subscribeAccessLoss(lost);
    try {
      const previous = await cache.readSeries(scope, SERIES_ID, signal);
      const exact = await cache.readSeries(scope, SERIES_ID, signal, {
        versionId: VER_2,
      });
      expect(previous.versions[0]?.versionId).toBe(VER_1);
      expect(exact.versions[0]?.versionId).toBe(VER_2);
      expect(fetch).toHaveBeenCalledTimes(2);
      const authority = cache.getBoardAuthority();
      await expect(
        cache.readRaster(scope, `/science/rasters/${OBJ_ID}`, signal),
      ).rejects.toMatchObject({ status: 404 });
      expect(authority.aborted).toBe(true);
      expect(cache.getScopeKey()).toBeNull();
      expect(lost).toHaveBeenCalledWith(
        scienceReviewBoardScopeKey(scope),
        expect.objectContaining({ status: 404 }),
      );
      await cache.readSeries(scope, SERIES_ID, signal, { versionId: VER_2 });
      expect(fetch).toHaveBeenCalledTimes(4);
    } finally {
      unsubscribe();
      fetch.mockRestore();
    }
  });

  it('does not reuse or repopulate from a pack read started before a forced authority check', async () => {
    switchIndustryPackScope(null);
    const scope = { ...makeScope(), personId: VIEWER_A };
    const previous = Promise.withResolvers<Response>();
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockReturnValueOnce(previous.promise)
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    try {
      const cachedLookup = readScopedIndustryPacks(
        scope,
        new AbortController().signal,
      );
      const discarded = expect(cachedLookup).rejects.toMatchObject({
        name: 'AbortError',
      });
      await expect(
        readScopedIndustryPacks(scope, new AbortController().signal, {
          bypassCache: true,
        }),
      ).rejects.toMatchObject({ status: 403 });
      previous.resolve(
        Response.json({
          organizationId: ORG_A,
          workspaceId: WS_A,
          viewerId: VIEWER_A,
          packs: [],
        }),
      );
      await discarded;
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(peekCachedIndustryPacks(scope)).toBeUndefined();
    } finally {
      switchIndustryPackScope(null);
      fetch.mockRestore();
    }
  });

  it('honors a withdrawal when ordinary invalidation races the error body', async () => {
    const cache = createScienceReviewBoardCache();
    const scope = makeScope();
    cache.switchScope(scienceReviewBoardScopeKey(scope));
    const grant = cache.getBoardAuthority();
    const withdrawal = new Response(null, {
      status: 403,
      headers: { 'x-allrice-panel-access-loss': 'item' },
    });
    const body = Promise.withResolvers<{ message: string }>();
    const decode = vi.spyOn(withdrawal, 'json').mockReturnValue(body.promise);
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(withdrawal);
    try {
      const pending = cache.listBundles(scope, new AbortController().signal);
      const rejected = expect(pending).rejects.toMatchObject({
        status: 403,
        accessLoss: 'item',
      });
      await vi.waitFor(() => expect(decode).toHaveBeenCalledTimes(1));
      cache.invalidate();
      body.resolve({ message: '已撤销文件访问' });
      await rejected;
      expect(grant.aborted).toBe(true);
      expect(cache.getScopeKey()).toBeNull();
    } finally {
      fetch.mockRestore();
    }
  });

  it('delivers a late withdrawal even if the other parallel read already failed', async () => {
    const cache = createScienceReviewBoardCache();
    const scope = makeScope();
    const signal = new AbortController().signal;
    const withdrawn = vi.fn();
    const off = cache.subscribeAccessLoss(withdrawn);
    let deny!: (response: Response) => void;
    const delayed = new Promise<Response>((resolve) => {
      deny = resolve;
    });
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input) =>
        String(input).includes('requestId')
          ? delayed
          : Promise.resolve(new Response(null, { status: 500 })),
      );
    try {
      const list = cache.listBundles(scope, signal);
      const exact = cache.listBundles(scope, signal, {
        threadId: OBJ_ID,
        requestId: 'delivery',
      });
      await expect(Promise.all([list, exact])).rejects.toMatchObject({
        status: 500,
      });
      expect(withdrawn).not.toHaveBeenCalled();
      deny(new Response(null, { status: 403 }));
      await expect(exact).rejects.toMatchObject({ status: 403 });
      expect(withdrawn).toHaveBeenCalledExactlyOnceWith(
        scienceReviewBoardScopeKey(scope),
        expect.objectContaining({ status: 403 }),
      );
      expect(cache.getScopeKey()).toBeNull();
    } finally {
      off();
      fetchMock.mockRestore();
    }
  });

  it('deduplicates in-flight reads, clears cache on scope switch, and evicts immediately on 403/access-loss', async () => {
    const cache = createScienceReviewBoardCache();
    const scopeA = makeScope();
    const scopeB = makeScope({ employeeInstanceId: EMP_B });
    const scopeOrgB = makeScope({ organizationId: ORG_B });

    const payloadFor = (scope: ScienceReviewBoardScope) => ({
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      viewerId: scope.viewerId,
      employeeInstanceId: scope.employeeInstanceId,
      canWrite: true,
      bundles: [],
      draftReceipts: [],
      nextCursor: null,
    });

    let fetchCount = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input) => {
      fetchCount += 1;
      const url = String(input);
      if (url.includes(EMP_B)) {
        return new Response(
          JSON.stringify({ message: '材料科研行业包已关闭' }),
          {
            status: 403,
            headers: {
              'Content-Type': 'application/json',
              'x-allrice-panel-access-loss': 'employee',
            },
          },
        );
      }
      if (fetchCount === 99) {
        return new Response(JSON.stringify(payloadFor(scopeOrgB)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      await new Promise((r) => setTimeout(r, 15));
      return new Response(JSON.stringify(payloadFor(scopeA)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const ac = new AbortController();
      // Two concurrent calls for the same scope coalesce into 1 fetch
      const [r1, r2] = await Promise.all([
        cache.listBundles(scopeA, ac.signal),
        cache.listBundles(scopeA, ac.signal),
      ]);
      expect(r1.employeeInstanceId).toBe(EMP_A);
      expect(r2.employeeInstanceId).toBe(EMP_A);
      expect(fetchCount).toBe(1);
      expect(cache.getCachedCounts().list).toBe(1);

      // Cached read hits memory (0 additional fetches)
      await cache.listBundles(scopeA, ac.signal);
      expect(fetchCount).toBe(1);

      // Switching scope clears previous scope cache immediately
      cache.switchScope(scienceReviewBoardScopeKey(scopeOrgB));
      expect(cache.getCachedCounts().list).toBe(0);

      // Reload scopeA, then trigger 403 + x-allrice-panel-access-loss on scopeB -> clears everything
      await cache.listBundles(scopeA, ac.signal);
      expect(cache.getCachedCounts().list).toBe(1);

      await expect(cache.listBundles(scopeB, ac.signal)).rejects.toBeInstanceOf(
        ScienceReviewBoardClientError,
      );
      expect(cache.getScopeKey()).toBeNull();
      expect(cache.getCachedCounts()).toEqual({
        list: 0,
        series: 0,
        inflight: 0,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('aborts an in-flight revision draft on scope switch and evicts cache when the version is removed (P1-3)', async () => {
    const cache = createScienceReviewBoardCache();
    const scopeA = makeScope();
    const scopeB = makeScope({ employeeInstanceId: EMP_B });

    const originalFetch = globalThis.fetch;
    let missingVersion = false;
    globalThis.fetch = vi.fn((input, init) => {
      const url = String(input);
      if (url.includes('/revision-draft')) {
        if (missingVersion)
          return Promise.resolve(
            new Response(JSON.stringify({ message: '版本不存在' }), {
              status: 404,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            organizationId: scopeA.organizationId,
            workspaceId: scopeA.workspaceId,
            viewerId: scopeA.viewerId,
            employeeInstanceId: scopeA.employeeInstanceId,
            canWrite: true,
            bundles: [],
            draftReceipts: [],
            nextCursor: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    }) as typeof fetch;

    try {
      const ac = new AbortController();
      await cache.listBundles(scopeA, ac.signal, { threadId: THREAD_ID });
      expect(cache.peekList(scopeA, { threadId: THREAD_ID })).toBeDefined();
      expect(cache.peekList(scopeB, { threadId: THREAD_ID })).toBeUndefined();

      // Start revision draft, then switch scope -> pending action aborts immediately
      const pendingDraft = cache.createRevisionDraft(
        scopeA,
        VER_1,
        { annotationIds: ['dddddddd-dddd-4ddd-8ddd-dddddddddddd'] },
        ac.signal,
      );
      cache.switchScope(scienceReviewBoardScopeKey(scopeB));
      await expect(pendingDraft).rejects.toMatchObject({ name: 'AbortError' });
      expect(cache.peekList(scopeA, { threadId: THREAD_ID })).toBeUndefined();

      await cache.listBundles(scopeA, ac.signal);
      expect(cache.getCachedCounts().list).toBe(1);
      missingVersion = true;
      await expect(
        cache.createRevisionDraft(
          scopeA,
          VER_1,
          { annotationIds: ['dddddddd-dddd-4ddd-8ddd-dddddddddddd'] },
          ac.signal,
        ),
      ).rejects.toBeInstanceOf(ScienceReviewBoardClientError);
      expect(cache.getScopeKey()).toBeNull();
      expect(cache.getCachedCounts()).toEqual({
        list: 0,
        series: 0,
        inflight: 0,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('ignores stale Employee A 403 after switching to Employee B without evicting Employee B cache (P3-NEW-2)', async () => {
    const cache = createScienceReviewBoardCache();
    const scopeA = makeScope();
    const scopeB = makeScope({ employeeInstanceId: EMP_B });

    let rejectOrResolveA!: (res: Response) => void;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn((input) => {
      const url = String(input);
      if (url.includes(EMP_A)) {
        return new Promise<Response>((resolve) => {
          rejectOrResolveA = resolve;
        });
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            organizationId: scopeB.organizationId,
            workspaceId: scopeB.workspaceId,
            viewerId: scopeB.viewerId,
            employeeInstanceId: scopeB.employeeInstanceId,
            canWrite: true,
            bundles: [],
            draftReceipts: [],
            nextCursor: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    }) as typeof fetch;

    try {
      const ac = new AbortController();
      // Start read for scopeA (does not reject on abort inside mock fetch, resolves late with 403)
      const pendingA = cache.listBundles(scopeA, ac.signal);
      // Switch to scopeB and populate scopeB cache before scopeA responds
      await cache.listBundles(scopeB, ac.signal);
      expect(cache.peekList(scopeB)).toBeDefined();

      // Late 403 from Employee A arrives after scope switched to Employee B
      rejectOrResolveA(
        new Response(JSON.stringify({ message: '已停用' }), {
          status: 403,
          headers: {
            'Content-Type': 'application/json',
            'x-allrice-panel-access-loss': 'employee',
          },
        }),
      );
      await expect(pendingA).rejects.toMatchObject({ name: 'AbortError' });
      // Employee B's scope and cached list MUST remain intact!
      expect(cache.getScopeKey()).toBe(scienceReviewBoardScopeKey(scopeB));
      expect(cache.peekList(scopeB)).toBeDefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('registers DSH public board slots and evicts both caches on read-authority abort', async () => {
    const registeredTabs: unknown[] = [];
    const registeredSlots: Array<{
      meta: { name: string; id?: string; key?: string };
      component: ComponentType<Record<string, unknown>>;
    }> = [];
    const cleanups: Array<() => void> = [];
    const workbenchLifetime = new AbortController();
    const authority = new AbortController();
    const viewSignal = new AbortController();
    let directoryListener: (() => void) | undefined;
    const openResource = vi.fn();

    const activeView = {
      root: {
        target: {
          organizationId: ORG_A,
          workspaceId: WS_A,
          personId: VIEWER_A,
          employeeInstanceId: EMP_A,
          threadId: THREAD_ID,
          nativeSessionId: 'native-sess-1',
        },
      },
      signal: viewSignal.signal,
    };

    const scienceBundleItem: ScienceBundleListItemClient = {
      seriesId: SERIES_ID,
      latestVersionId: VER_2,
      latestVersion: 2,
      versionCount: 2,
      threadId: THREAD_ID,
      objectId: OBJ_ID,
      fileName: 'fig2-band-gap.json',
      title: 'Band Gap Figure',
      format: 'json',
      mediaType: 'application/json',
      sizeBytes: 2048,
      checksum: CHECKSUM,
      manifestType: 'research-figure-bundle',
      citationVerdict: 'pass',
      citationCounts: { total: 1, verified: 1, warn: 0, blocked: 0 },
      receiptId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      openAnnotationCount: 0,
      addressedAnnotationCount: 0,
      createdAt: '2026-12-11T00:00:00.000Z',
    };

    let packResponse: 'enabled' | 'disabled' | 'failed' = 'enabled';
    let packReads = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.includes('/industry-packs')) {
        packReads++;
        if (packResponse === 'failed')
          return new Response(null, { status: 503 });
        return new Response(
          JSON.stringify({
            organizationId: ORG_A,
            workspaceId: WS_A,
            viewerId: VIEWER_A,
            packs: [
              {
                packId: materialsSciencePackRelease.packId,
                displayName: materialsSciencePackRelease.displayName,
                shortName: materialsSciencePackRelease.shortName,
                description: materialsSciencePackRelease.description,
                contentVersion: materialsSciencePackRelease.contentVersion,
                contractVersion: materialsSciencePackRelease.contractVersion,
                releaseDigest: materialsSciencePackRelease.releaseDigest,
                memoryTierMiB: 4096,
                revision: 1,
                volumeHealth: 'mounted',
                volumes: [...materialsSciencePackRelease.volumes],
                catalog: materialsSciencePackRelease.catalog,
                employees: [
                  {
                    instanceId: EMP_A,
                    enabled: packResponse === 'enabled',
                    optedOut: packResponse === 'disabled',
                    bindingRevision: 1,
                    revokedAt: null,
                  },
                ],
                canManage: true,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          organizationId: ORG_A,
          workspaceId: WS_A,
          viewerId: VIEWER_A,
          employeeInstanceId: EMP_A,
          canWrite: true,
          bundles: [scienceBundleItem],
          draftReceipts: [],
          nextCursor: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    try {
      const mockSlots = {
        inject: (_name: string, fn: () => unknown) => fn(),
        register: (
          meta: { name: string; id?: string; key?: string },
          component: ComponentType<Record<string, unknown>>,
        ) => {
          registeredSlots.push({ meta, component });
          return () => {};
        },
      };
      const mockNative = {
        sidebarRightTabs: {
          register: (tab: unknown) => {
            registeredTabs.push(tab);
            return () => {};
          },
        },
        sidebarRight: { openResource },
        conversation: {
          input: {
            for: vi.fn(),
            requestDraftInitialization: vi.fn(),
          },
        },
        sessions: { binding: vi.fn() },
        slots: mockSlots,
        effect: (fn: () => (() => void) | void) => {
          const dispose = fn();
          if (typeof dispose === 'function') cleanups.push(dispose);
        },
        inject: (_deps: string[], cb: (sub: unknown) => void) => cb(mockNative),
      };
      const mockCtx = {
        inject: (_deps: string[], cb: (n: unknown) => void) => cb(mockNative),
      };

      bindEmployeeScienceReviewBoard(
        mockCtx as never,
        {
          signal: workbenchLifetime.signal,
          loginSessionId: 'session-alpha',
          subscribeDirectory: (cb: () => void) => {
            directoryListener = cb;
            return () => {};
          },
          queryReadAuthority: () => authority.signal,
        } as never,
        {
          getSnapshot: () => activeView,
          subscribe: () => () => {},
        } as never,
      );

      // Verify all DSH public registrations occurred
      expect(registeredTabs).toHaveLength(1);
      expect((registeredTabs[0] as { id: string }).id).toBe(
        SCIENCE_REVIEW_BOARD_TAB,
      );
      expect(registeredSlots.map((s) => s.meta.name).sort()).toEqual([
        'conversation.input.dock',
        'sidebar.right.pane.tab',
      ]);

      const renderPane = () =>
        renderToStaticMarkup(
          createElement(
            registeredSlots.find(
              (s) => s.meta.name === 'sidebar.right.pane.tab',
            )!.component,
            {
              sessionId: 'native-sess-1',
              useTabInfo: () => ({
                tab: {
                  visible: true,
                  contentId:
                    'dsh-resource://allrice-science-bundle/native-sess-1',
                },
              }),
            },
          ),
        );
      expect(renderPane()).not.toContain('当前员工未启用材料科研能力包');
      expect(renderPane()).toContain('正在加载科研评审板…');
      // Populate industry pack + science bundles cache for scopeA
      const waitForPack = () =>
        readScopedIndustryPacks(
          {
            organizationId: ORG_A,
            workspaceId: WS_A,
            personId: VIEWER_A,
            employeeInstanceId: EMP_A,
            loginSessionId: 'session-alpha',
          },
          new AbortController().signal,
        );
      await waitForPack();
      expect(packReads).toBe(1);
      await sharedScienceReviewBoardCache.listBundles(
        makeScope(),
        new AbortController().signal,
        { threadId: THREAD_ID, limit: 20 },
      );

      expect(renderPane()).toContain('data-slot="science-review-board"');

      packResponse = 'failed';
      directoryListener!();
      expect(renderPane()).toContain('data-slot="science-review-board"');
      expect(packReads).toBe(2);
      expect(renderPane()).toContain('data-slot="science-review-board"');
      expect(renderPane()).not.toContain('正在加载科研评审板…');

      packResponse = 'disabled';
      directoryListener!();
      expect(renderPane()).toContain('data-slot="science-review-board"');
      await vi.waitFor(() =>
        expect(renderPane()).toContain('当前员工未启用材料科研能力包'),
      );
      expect(sharedScienceReviewBoardCache.getScopeKey()).toBeNull();
      packResponse = 'enabled';
      directoryListener!();
      await vi.waitFor(() =>
        expect(renderPane()).toContain('data-slot="science-review-board"'),
      );
      expect(packReads).toBe(4);

      // Trigger read-authority abort -> BOTH caches clear immediately!
      authority.abort();
      expect(renderPane()).not.toContain('重试加载');
      expect(renderPane()).not.toContain('data-slot="science-review-board"');
      expect(renderPane()).not.toContain('当前员工未启用材料科研能力包');
      expect(sharedScienceReviewBoardCache.getScopeKey()).toBeNull();
      expect(
        peekCachedIndustryPacks({
          organizationId: ORG_A,
          workspaceId: WS_A,
          personId: VIEWER_A,
          employeeInstanceId: EMP_A,
          loginSessionId: 'session-alpha',
        }),
      ).toBeUndefined();

      // Directory change callback also refreshes cleanly
      expect(directoryListener).toBeTypeOf('function');
      directoryListener?.();
      expect(packReads).toBe(4);
      for (const dispose of cleanups) dispose();
      switchIndustryPackScope(null);
      sharedScienceReviewBoardCache.switchScope(null);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
