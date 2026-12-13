import {
  MATERIALS_SCIENCE_PACK_ID,
  ScienceAnnotationAnchorSchema,
  ScienceCitationVerdictSchema,
  ScienceGateOverrideInputSchema,
  ScienceManifestTypeSchema,
  TimestampSchema,
  UuidSchema,
  type ScienceAnnotationAnchor,
  type ScienceManifestType,
} from '@allrice/contracts';
import { z } from 'zod';

export type ScienceReviewBoardScope = Readonly<{
  organizationId: string;
  workspaceId: string;
  viewerId: string;
  loginSessionId?: string;
  employeeInstanceId: string;
}>;

export type ScienceReviewBoardScopeKey =
  `${string}:${string}:${string}:${string}:${string}`;

const SCIENCE_BUNDLE_RESOURCE_PREFIX = 'dsh-resource://allrice-science-bundle/';

export function formatScienceBundleResourceAddress(input: {
  sessionId: string;
  seriesId?: string;
  versionId?: string;
  requestId?: string;
}): string {
  const query = new URLSearchParams();
  if (input.seriesId) query.set('seriesId', input.seriesId);
  if (input.versionId) query.set('versionId', input.versionId);
  if (input.requestId) query.set('requestId', input.requestId);
  const qs = query.toString();
  return `${SCIENCE_BUNDLE_RESOURCE_PREFIX}${encodeURIComponent(input.sessionId)}${qs ? `?${qs}` : ''}`;
}

export function parseScienceBundleResourceAddress(address: string): {
  sessionId: string;
  seriesId?: string;
  versionId?: string;
  requestId?: string;
} | null {
  if (!address.startsWith(SCIENCE_BUNDLE_RESOURCE_PREFIX)) return null;
  const rest = address.slice(SCIENCE_BUNDLE_RESOURCE_PREFIX.length);
  const qIndex = rest.indexOf('?');
  const rawSession = qIndex >= 0 ? rest.slice(0, qIndex) : rest;
  if (!rawSession || rawSession.includes('/')) return null;
  try {
    const sessionId = decodeURIComponent(rawSession);
    if (!sessionId) return null;
    const params =
      qIndex >= 0 ? new URLSearchParams(rest.slice(qIndex + 1)) : null;
    const seriesId = params?.get('seriesId') || undefined;
    const versionId = params?.get('versionId') || undefined;
    const requestId = params?.get('requestId') || undefined;
    return { sessionId, seriesId, versionId, ...(requestId && { requestId }) };
  } catch {
    return null;
  }
}

export class ScienceReviewBoardClientError extends Error {
  constructor(
    readonly status: number,
    readonly accessLoss: string | null,
    message: string,
  ) {
    super(message);
    this.name = 'ScienceReviewBoardClientError';
  }
}

const SciencePointClientSchema = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
    err: z.number().finite().nonnegative().optional(),
  })
  .strict();

const ScienceCurveSeriesClientSchema = z
  .object({
    id: z.string().min(1).max(80),
    label: z.string().min(1).max(160),
    style: z.enum(['solid', 'dashed']).optional(),
    points: z.array(SciencePointClientSchema).max(600),
  })
  .strict();

const SciencePlotAxesClientSchema = z
  .object({
    xLabel: z.string().min(1).max(120),
    yLabel: z.string().min(1).max(120),
    xUnit: z.string().min(1).max(40).optional(),
    yUnit: z.string().min(1).max(40).optional(),
    xMin: z.number().finite(),
    xMax: z.number().finite(),
    yMin: z.number().finite(),
    yMax: z.number().finite(),
  })
  .strict();

const ScienceFigurePreviewClientSchema = z
  .object({
    curves: z.array(ScienceCurveSeriesClientSchema).max(12),
    sourceCsv: z.string().min(1).max(255).optional(),
    sourceCsvSha256: z.string().min(1).max(120).optional(),
    renderScript: z.string().min(1).max(255).optional(),
    dpi: z.number().int().positive().max(2400).optional(),
    numericCheck: z
      .object({
        status: z.enum(['pass', 'fail', 'pending']),
        summary: z.string().min(1).max(300),
      })
      .strict()
      .optional(),
  })
  .strict();

const ScienceComputationPreviewClientSchema = z
  .object({
    solver: z.string().min(1).max(160),
    envVersion: z.string().min(1).max(160),
    pseudopotential: z.string().min(1).max(255).optional(),
    pseudopotentialSha256: z.string().min(1).max(120).optional(),
    memoryTierMiB: z.number().int().positive().max(65536).optional(),
    runScope: z.string().min(1).max(160).optional(),
    converged: z.boolean(),
    stopReason: z.string().min(1).max(240).optional(),
    deltaSummary: z.string().min(1).max(240).optional(),
    thresholdY: z.number().finite().optional(),
    thresholdLabel: z.string().min(1).max(120).optional(),
    inputScriptName: z.string().min(1).max(160).optional(),
    inputScriptPreview: z.string().max(8000).optional(),
    series: z.array(ScienceCurveSeriesClientSchema).max(12),
  })
  .strict();

const SciencePeakItemClientSchema = z
  .object({
    id: z.string().min(1).max(80),
    label: z.string().min(1).max(120),
    position: z.number().finite(),
    intensity: z.number().finite().optional(),
    fwhm: z.number().finite().nonnegative().optional(),
    phase: z.string().min(1).max(120).optional(),
  })
  .strict();

const ScienceCharacterizationPreviewClientSchema = z
  .object({
    instrument: z.string().min(1).max(200),
    wavelengthOrSource: z.string().min(1).max(160).optional(),
    calibrationVersion: z.string().min(1).max(120).optional(),
    softwareVersion: z.string().min(1).max(200).optional(),
    rawDataFile: z.string().min(1).max(255).optional(),
    rawDataSha256: z.string().min(1).max(120).optional(),
    rwp: z.number().finite().nonnegative().optional(),
    chi2: z.number().finite().nonnegative().optional(),
    xUnit: z.enum(['2theta_deg', 'eV', 'cm-1']),
    raw: z.array(SciencePointClientSchema).max(800),
    baseline: z.array(SciencePointClientSchema).max(800),
    fit: z.array(SciencePointClientSchema).max(800),
    residual: z.array(SciencePointClientSchema).max(800),
    peaks: z.array(SciencePeakItemClientSchema).max(60),
  })
  .strict();

const ScienceBundlePreviewClientSchema = z
  .object({
    panelId: z.string().min(1).max(120),
    axes: SciencePlotAxesClientSchema.optional(),
    rasterObjectId: UuidSchema.optional(),
    rasterMediaType: z
      .enum(['image/png', 'image/jpeg', 'image/webp'])
      .optional(),
    figure: ScienceFigurePreviewClientSchema.optional(),
    computation: ScienceComputationPreviewClientSchema.optional(),
    characterization: ScienceCharacterizationPreviewClientSchema.optional(),
  })
  .strict();

const ScienceCitationItemClientSchema = z
  .object({
    doi: z.string().min(1).max(256),
    title: z.string().min(1).max(400).optional(),
    verdict: z.enum([
      'verified',
      'warn_unverified',
      'blocked_retracted',
      'blocked_fabricated',
    ]),
    source: z.string().min(1).max(160),
    detail: z.string().max(400).optional(),
    warningId: z.string().min(1).max(120).optional(),
    retractedAt: z.string().max(64).optional(),
  })
  .strict();

const ScienceCitationSummaryClientSchema = z
  .object({
    total: z.number().int().nonnegative(),
    verified: z.number().int().nonnegative(),
    warn: z.number().int().nonnegative(),
    blocked: z.number().int().nonnegative(),
    warningIds: z.array(z.string().min(1).max(120)).max(50).optional(),
    items: z.array(ScienceCitationItemClientSchema).max(100),
  })
  .strict();

const ScienceReceiptDetailClientSchema = z
  .object({
    id: UuidSchema,
    runId: UuidSchema,
    requestId: z.string().min(1).max(255),
    packVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
    manifestType: ScienceManifestTypeSchema,
    candidateDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    inputTreeDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    outputTreeDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    deliverableVersionId: UuidSchema.nullable(),
    draftObjectId: UuidSchema.nullable(),
    citationVerdict: ScienceCitationVerdictSchema,
    citationSummary: ScienceCitationSummaryClientSchema,
    envLock: z.record(z.string(), z.unknown()),
    override: z
      .object({
        id: UuidSchema,
        actorId: UuidSchema,
        reason: z.string().min(1).max(500),
        warningIds: z.array(z.string().min(1).max(120)),
        createdAt: TimestampSchema,
      })
      .strict()
      .nullable(),
    createdAt: TimestampSchema,
  })
  .strict();

export const ScienceAnnotationClientSchema = z
  .object({
    id: UuidSchema,
    versionId: UuidSchema,
    actorId: UuidSchema,
    checksum: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    revision: z.number().int().positive(),
    state: z.enum(['draft', 'submitted', 'addressed']),
    anchor: ScienceAnnotationAnchorSchema,
    body: z.string().min(1).max(2000),
    axisLabel: z.string().max(200).nullable(),
    resultVersionId: UuidSchema.nullable(),
    resolution: z.string().max(4000).nullable(),
    createdAt: TimestampSchema,
    submittedAt: TimestampSchema.nullable(),
    updatedAt: TimestampSchema,
  })
  .strict();
export type ScienceAnnotationClient = z.infer<
  typeof ScienceAnnotationClientSchema
>;

export const ScienceBundleListItemClientSchema = z
  .object({
    seriesId: UuidSchema,
    latestVersionId: UuidSchema,
    latestVersion: z.number().int().positive(),
    versionCount: z.number().int().positive(),
    threadId: UuidSchema,
    objectId: UuidSchema,
    fileName: z.string().min(1).max(255),
    title: z.string().min(1).max(255),
    format: z.string().min(1).max(40),
    mediaType: z.string().min(1).max(160),
    sizeBytes: z.number().int().nonnegative(),
    checksum: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    manifestType: ScienceManifestTypeSchema,
    citationVerdict: ScienceCitationVerdictSchema.nullable(),
    citationCounts: z
      .object({
        total: z.number().int().nonnegative(),
        verified: z.number().int().nonnegative(),
        warn: z.number().int().nonnegative(),
        blocked: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
    receiptId: UuidSchema.nullable(),
    openAnnotationCount: z.number().int().nonnegative(),
    addressedAnnotationCount: z.number().int().nonnegative(),
    createdAt: TimestampSchema,
  })
  .strict();
export type ScienceBundleListItemClient = z.infer<
  typeof ScienceBundleListItemClientSchema
>;

export const ScienceDraftReceiptClientSchema = z
  .object({
    receiptId: UuidSchema,
    requestId: z.string().min(1).max(255).optional(),
    preview: z
      .strictObject({
        fileName: z.string().min(1).max(255),
        mediaType: z.enum(['image/png', 'text/markdown', 'text/csv']),
      })
      .optional(),
    threadId: UuidSchema,
    runId: UuidSchema,
    packVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
    manifestType: ScienceManifestTypeSchema,
    title: z.string().min(1).max(255),
    candidateDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    draftObjectId: UuidSchema.nullable(),
    citationVerdict: ScienceCitationVerdictSchema,
    citationSummary: ScienceCitationSummaryClientSchema,
    envLock: z.record(z.string(), z.unknown()),
    override: z
      .object({
        id: UuidSchema,
        actorId: UuidSchema,
        reason: z.string().min(1).max(500),
        warningIds: z.array(z.string().min(1).max(120)),
        createdAt: TimestampSchema,
      })
      .strict()
      .nullable(),
    createdAt: TimestampSchema,
  })
  .strict();
export type ScienceDraftReceiptClient = z.infer<
  typeof ScienceDraftReceiptClientSchema
>;

export type ScienceDraftCursor = { createdAt: string; receiptId: string };
export type ScienceCandidatePreview =
  { kind: 'image'; blob: Blob } | { kind: 'text'; text: string };

export const ScienceBundleListClientResponseSchema = z
  .object({
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    viewerId: UuidSchema,
    employeeInstanceId: UuidSchema,
    canWrite: z.boolean(),
    bundles: z.array(ScienceBundleListItemClientSchema),
    draftReceipts: z.array(ScienceDraftReceiptClientSchema),
    nextCursor: z
      .object({
        createdAt: TimestampSchema,
        seriesId: UuidSchema,
      })
      .strict()
      .nullable(),
    nextDraftCursor: z
      .strictObject({
        createdAt: TimestampSchema,
        receiptId: UuidSchema,
      })
      .nullable()
      .optional(),
  })
  .strict();
export type ScienceBundleListClientResponse = z.infer<
  typeof ScienceBundleListClientResponseSchema
>;

export const ScienceBundleVersionClientSchema = z
  .object({
    versionId: UuidSchema,
    seriesId: UuidSchema,
    version: z.number().int().positive(),
    parentVersionId: UuidSchema.nullable(),
    threadId: UuidSchema,
    objectId: UuidSchema,
    fileName: z.string().min(1).max(255),
    title: z.string().min(1).max(255),
    format: z.string().min(1).max(40),
    mediaType: z.string().min(1).max(160),
    sizeBytes: z.number().int().nonnegative(),
    checksum: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    changeSummary: z.string().nullable(),
    manifestType: ScienceManifestTypeSchema,
    replacesFeedbackIds: z.array(UuidSchema),
    preview: ScienceBundlePreviewClientSchema,
    receipt: ScienceReceiptDetailClientSchema.nullable(),
    annotations: z.array(ScienceAnnotationClientSchema),
    createdAt: TimestampSchema,
  })
  .strict();
export type ScienceBundleVersionClient = z.infer<
  typeof ScienceBundleVersionClientSchema
>;

export const ScienceBundleSeriesClientResponseSchema = z
  .object({
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    viewerId: UuidSchema,
    employeeInstanceId: UuidSchema,
    canWrite: z.boolean(),
    seriesId: UuidSchema,
    manifestType: ScienceManifestTypeSchema,
    title: z.string().min(1).max(255),
    versions: z.array(ScienceBundleVersionClientSchema).min(1),
  })
  .strict();
export type ScienceBundleSeriesClientResponse = z.infer<
  typeof ScienceBundleSeriesClientResponseSchema
>;

const AddAnnotationClientResponseSchema = z
  .object({
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    viewerId: UuidSchema,
    employeeInstanceId: UuidSchema,
    seriesId: UuidSchema,
    annotation: ScienceAnnotationClientSchema,
    idempotentReplay: z.boolean(),
  })
  .strict();

const MarkAddressedClientResponseSchema = z
  .object({
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    viewerId: UuidSchema,
    employeeInstanceId: UuidSchema,
    seriesId: UuidSchema,
    annotation: ScienceAnnotationClientSchema,
  })
  .strict();

export const RevisionDraftClientResponseSchema = z
  .object({
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    viewerId: UuidSchema,
    employeeInstanceId: UuidSchema,
    seriesId: UuidSchema,
    sourceVersionId: UuidSchema,
    sourceVersion: z.number().int().positive(),
    targetVersion: z.number().int().positive(),
    manifestType: ScienceManifestTypeSchema,
    checksum: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    annotationIds: z.array(UuidSchema).min(1),
    draftDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    draftText: z.string().min(1).max(16_000),
    referenceMetadata: z
      .object({
        packId: z.literal(MATERIALS_SCIENCE_PACK_ID),
        seriesId: UuidSchema,
        sourceVersionId: UuidSchema,
        sourceVersion: z.number().int().positive(),
        checksum: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        manifestType: ScienceManifestTypeSchema,
        annotationIds: z.array(UuidSchema).min(1),
      })
      .strict(),
  })
  .strict();
export type RevisionDraftClientResponse = z.infer<
  typeof RevisionDraftClientResponseSchema
>;

const CACHE_TTL_MS = 20_000;

export function scienceReviewBoardScopeKey(
  scope: ScienceReviewBoardScope,
): ScienceReviewBoardScopeKey {
  return `${scope.organizationId.toLowerCase()}:${scope.workspaceId.toLowerCase()}:${scope.viewerId.toLowerCase()}:${scope.loginSessionId ?? ''}:${scope.employeeInstanceId.toLowerCase()}`;
}

export function scienceReviewBoardHeaders(scope: ScienceReviewBoardScope) {
  return {
    'x-allrice-organization-id': scope.organizationId,
    'x-allrice-workspace-id': scope.workspaceId,
    'x-allrice-expected-organization-id': scope.organizationId,
    'x-allrice-expected-workspace-id': scope.workspaceId,
    'x-allrice-expected-viewer-id': scope.viewerId,
    ...(scope.loginSessionId && {
      'x-allrice-expected-session-id': scope.loginSessionId,
    }),
  };
}

interface CacheBucket<T> {
  readonly value: T;
  readonly receivedAt: number;
}

interface InflightBucket<T> {
  readonly controller: AbortController;
  waiters: number;
  readonly promise: Promise<T>;
}

type AccessLossListener = (
  key: ScienceReviewBoardScopeKey,
  error: ScienceReviewBoardClientError,
) => void;

export type ScienceBoardViewSnapshot = Readonly<{
  authority: AbortSignal;
  listData: ScienceBundleListClientResponse;
  bundles: ScienceBundleListItemClient[];
  draftReceipts: ScienceDraftReceiptClient[];
  nextCursor: ScienceBundleListClientResponse['nextCursor'];
  warnCursor: ScienceDraftCursor | null;
  history: {
    rows: ScienceDraftReceiptClient[];
    cursor: ScienceDraftCursor | null;
  } | null;
  historyOpen: boolean;
  selectedSeriesId: string | null;
  selectedDraftReceiptId: string | null;
  seriesData: ScienceBundleSeriesClientResponse | null;
  activeVersionId: string | null;
  compareVersionId: string | null;
  compareMode: 'single' | 'side_by_side' | 'overlay';
  followRequest: boolean;
}>;

/**
 * Scope-isolated client cache (D3 / S1):
 *   - Strictly keyed by `(organizationId, workspaceId, viewerId, loginSessionId, employeeInstanceId)`.
 *   - Immediate abort + full cache eviction on scope change or any 401/403/404 access loss.
 *   - Monotonic epoch + request sequence prevents slow responses from overwriting fresher state.
 */
export function createScienceReviewBoardCache() {
  let currentScope: ScienceReviewBoardScopeKey | null = null;
  let scopeEpoch = 0;
  let scopeController = new AbortController();
  // Tab state outlives ordinary data invalidation within the same grant.
  let boardAuthority = new AbortController();
  const boardViews = new Map<
    AbortSignal | undefined,
    {
      key: string;
      snapshot: ScienceBoardViewSnapshot;
      detach?: () => void;
    }
  >();
  let seqCounter = 0;
  const listCache = new Map<
    string,
    CacheBucket<ScienceBundleListClientResponse>
  >();
  const seriesCache = new Map<
    string,
    CacheBucket<ScienceBundleSeriesClientResponse>
  >();
  const inflight = new Map<string, InflightBucket<unknown>>();
  const pendingActions = new Set<AbortController>();
  const latestSeq = new Map<string, number>();
  const accessListeners = new Set<AccessLossListener>();

  function abortAndClear(
    nextScope: ScienceReviewBoardScopeKey | null,
    keepBoardViews = false,
  ) {
    currentScope = nextScope;
    scopeEpoch += 1;
    scopeController.abort();
    scopeController = new AbortController();
    if (!keepBoardViews) {
      boardAuthority.abort();
      boardAuthority = new AbortController();
      for (const view of boardViews.values()) view.detach?.();
      boardViews.clear();
    }
    for (const item of inflight.values()) item.controller.abort();
    inflight.clear();
    for (const controller of pendingActions) controller.abort();
    pendingActions.clear();
    listCache.clear();
    seriesCache.clear();
    latestSeq.clear();
  }

  function switchScope(nextScope: ScienceReviewBoardScopeKey | null) {
    if (nextScope !== null && currentScope === nextScope) return;
    abortAndClear(nextScope);
  }

  function invalidate() {
    abortAndClear(currentScope, true);
  }

  function withdraw(
    scopeKey: ScienceReviewBoardScopeKey,
    error: ScienceReviewBoardClientError,
  ) {
    abortAndClear(null);
    if (error.status === 401 || error.status === 403 || error.accessLoss)
      for (const listener of accessListeners) listener(scopeKey, error);
    return error;
  }

  function waitWithAbort<T>(
    promise: Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    signal.throwIfAborted();
    let detach: (() => void) | undefined;
    const cancelled = new Promise<never>((_resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      detach = () => signal.removeEventListener('abort', onAbort);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    return Promise.race([promise, cancelled]).finally(() => detach?.());
  }

  function assertScopeMatches(
    scope: ScienceReviewBoardScope,
    payload: {
      organizationId: string;
      workspaceId: string;
      viewerId: string;
      employeeInstanceId: string;
    },
  ) {
    if (
      payload.organizationId.toLowerCase() !==
        scope.organizationId.toLowerCase() ||
      payload.workspaceId.toLowerCase() !== scope.workspaceId.toLowerCase() ||
      payload.viewerId.toLowerCase() !== scope.viewerId.toLowerCase() ||
      payload.employeeInstanceId.toLowerCase() !==
        scope.employeeInstanceId.toLowerCase()
    ) {
      throw withdraw(
        scienceReviewBoardScopeKey(scope),
        new ScienceReviewBoardClientError(
          403,
          'workspace',
          '当前科研评审板返回身份与会话不匹配，已清空缓存。',
        ),
      );
    }
  }

  async function readErrorMessage(response: Response): Promise<string> {
    try {
      const body = (await response.json()) as {
        message?: string;
        error?: { message?: string };
      };
      const msg = body?.error?.message ?? body?.message;
      if (typeof msg === 'string' && msg.trim()) return msg.trim();
    } catch {
      // Non-JSON error body falls back to generic status copy.
    }
    return `请求失败 (${response.status})`;
  }

  async function runScopedRead<T>(
    scope: ScienceReviewBoardScope,
    cacheKey: string,
    cacheMap: Map<string, CacheBucket<T>> | undefined,
    signal: AbortSignal,
    options: { bypassCache?: boolean } | undefined,
    loader: (attemptSignal: AbortSignal) => Promise<Response>,
    parseResponse: (response: Response) => Promise<T>,
    missingClearsScope = true,
  ): Promise<T> {
    signal.throwIfAborted();
    const scopeKey = scienceReviewBoardScopeKey(scope);
    if (currentScope !== scopeKey) switchScope(scopeKey);
    const fullKey = `${scopeKey}|${cacheKey}`;

    if (cacheMap && !options?.bypassCache) {
      const hit = cacheMap.get(fullKey);
      if (hit && Date.now() - hit.receivedAt < CACHE_TTL_MS) {
        return hit.value;
      }
      if (hit) cacheMap.delete(fullKey);
    }

    const capturedEpoch = scopeEpoch;
    let pending = inflight.get(fullKey) as InflightBucket<T> | undefined;
    if (pending?.controller.signal.aborted) {
      inflight.delete(fullKey);
      pending = undefined;
    }

    if (!pending) {
      const seq = ++seqCounter;
      if (cacheMap) latestSeq.set(fullKey, seq);
      const controller = new AbortController();
      const bucket: InflightBucket<T> = {
        controller,
        waiters: 0,
        promise: (async () => {
          const response = await loader(controller.signal);
          const accessLoss = response.headers.get(
            'x-allrice-panel-access-loss',
          );
          if (
            response.status === 401 ||
            response.status === 403 ||
            (missingClearsScope && response.status === 404) ||
            accessLoss !== null
          ) {
            const msg = await readErrorMessage(response);
            if (capturedEpoch !== scopeEpoch && accessLoss !== 'login') {
              throw new DOMException('Scope stale', 'AbortError');
            }
            throw withdraw(
              scopeKey,
              new ScienceReviewBoardClientError(
                response.status,
                accessLoss,
                msg,
              ),
            );
          }
          if (!response.ok) {
            const msg = await readErrorMessage(response);
            throw new ScienceReviewBoardClientError(response.status, null, msg);
          }
          controller.signal.throwIfAborted();
          const parsed = await parseResponse(response);
          controller.signal.throwIfAborted();
          if (capturedEpoch !== scopeEpoch || currentScope !== scopeKey) {
            throw new DOMException('Scope stale', 'AbortError');
          }
          if (cacheMap && latestSeq.get(fullKey) === seq) {
            cacheMap.set(fullKey, { value: parsed, receivedAt: Date.now() });
          }
          return parsed;
        })().finally(() => {
          if (inflight.get(fullKey) === bucket) inflight.delete(fullKey);
        }),
      };
      inflight.set(fullKey, bucket as InflightBucket<unknown>);
      pending = bucket;
    }

    pending.waiters += 1;
    let released = false;
    const release = (abortReason?: unknown) => {
      if (released || !pending) return;
      released = true;
      pending.waiters = Math.max(0, pending.waiters - 1);
      if (pending.waiters === 0 && abortReason !== undefined) {
        if (inflight.get(fullKey) === pending) inflight.delete(fullKey);
        pending.controller.abort(abortReason);
      }
    };
    const onAbort = () =>
      release(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await waitWithAbort(pending.promise, signal);
    } finally {
      signal.removeEventListener('abort', onAbort);
      release();
    }
  }

  return {
    switchScope,
    invalidate,
    evictDeniedResource(scope: ScienceReviewBoardScope) {
      const key = scienceReviewBoardScopeKey(scope);
      if (key === currentScope)
        withdraw(
          key,
          new ScienceReviewBoardClientError(
            403,
            'item',
            '有资源已不可访问。请刷新科研评审板。',
          ),
        );
    },
    subscribeAccessLoss(listener: AccessLossListener) {
      accessListeners.add(listener);
      return () => {
        accessListeners.delete(listener);
      };
    },
    getScopeKey: () => currentScope,
    getScopeSignal: () => scopeController.signal,
    getBoardAuthority: () => boardAuthority.signal,
    peekBoardView(
      scope: ScienceReviewBoardScopeKey,
      key: string,
      tab?: AbortSignal,
    ) {
      const view = boardViews.get(tab);
      return scope === currentScope && !tab?.aborted && view?.key === key
        ? view.snapshot
        : undefined;
    },
    rememberBoardView(
      scope: ScienceReviewBoardScopeKey,
      key: string,
      snapshot: ScienceBoardViewSnapshot,
      tab?: AbortSignal,
    ) {
      if (
        scope === currentScope &&
        !tab?.aborted &&
        snapshot.authority === boardAuthority.signal
      ) {
        const previous = boardViews.get(tab);
        if (previous) {
          previous.key = key;
          previous.snapshot = snapshot;
        } else {
          const forget = () => boardViews.delete(tab);
          tab?.addEventListener('abort', forget, { once: true });
          boardViews.set(tab, {
            key,
            snapshot,
            detach: tab && (() => tab.removeEventListener('abort', forget)),
          });
        }
      }
    },
    getCachedCounts: () => ({
      list: listCache.size,
      series: seriesCache.size,
      inflight: inflight.size,
    }),

    async listBundles(
      scope: ScienceReviewBoardScope,
      signal: AbortSignal,
      options?: {
        threadId?: string;
        manifestType?: ScienceManifestType;
        limit?: number;
        cursor?: { createdAt: string; seriesId: string };
        partition?: 'published' | 'warn' | 'blocked';
        draftCursor?: ScienceDraftCursor;
        requestId?: string;
        bypassCache?: boolean;
      },
    ): Promise<ScienceBundleListClientResponse> {
      const params = new URLSearchParams({ workspaceId: scope.workspaceId });
      if (options?.threadId) params.set('threadId', options.threadId);
      if (options?.manifestType)
        params.set('manifestType', options.manifestType);
      if (options?.limit) params.set('limit', String(options.limit));
      if (options?.cursor) params.set('cursor', JSON.stringify(options.cursor));
      if (options?.partition) params.set('partition', options.partition);
      if (options?.draftCursor)
        params.set('draftCursor', JSON.stringify(options.draftCursor));
      if (options?.requestId) params.set('requestId', options.requestId);
      const queryStr = params.toString();

      return runScopedRead(
        scope,
        `list:${queryStr}`,
        listCache,
        signal,
        options,
        (attemptSignal) =>
          fetch(
            `/api/v1/d-entry/employees/${encodeURIComponent(scope.employeeInstanceId)}/science/bundles?${queryStr}`,
            {
              cache: 'no-store',
              credentials: 'same-origin',
              headers: scienceReviewBoardHeaders(scope),
              signal: attemptSignal,
            },
          ),
        async (response) => {
          const parsed = ScienceBundleListClientResponseSchema.parse(
            await response.json(),
          );
          assertScopeMatches(scope, parsed);
          return parsed;
        },
      );
    },

    async readSeries(
      scope: ScienceReviewBoardScope,
      seriesId: string,
      signal: AbortSignal,
      options?: { threadId?: string; bypassCache?: boolean },
    ): Promise<ScienceBundleSeriesClientResponse> {
      const params = new URLSearchParams({ workspaceId: scope.workspaceId });
      if (options?.threadId) params.set('threadId', options.threadId);
      const queryStr = params.toString();

      return runScopedRead(
        scope,
        `series:${seriesId.toLowerCase()}:${queryStr}`,
        seriesCache,
        signal,
        options,
        (attemptSignal) =>
          fetch(
            `/api/v1/d-entry/employees/${encodeURIComponent(scope.employeeInstanceId)}/science/bundles/${encodeURIComponent(seriesId)}?${queryStr}`,
            {
              cache: 'no-store',
              credentials: 'same-origin',
              headers: scienceReviewBoardHeaders(scope),
              signal: attemptSignal,
            },
          ),
        async (response) => {
          const parsed = ScienceBundleSeriesClientResponseSchema.parse(
            await response.json(),
          );
          assertScopeMatches(scope, parsed);
          return parsed;
        },
      );
    },

    readRaster(
      scope: ScienceReviewBoardScope,
      url: string,
      signal: AbortSignal,
    ) {
      return runScopedRead(
        scope,
        `raster:${url}`,
        undefined,
        signal,
        undefined,
        (signal) =>
          fetch(url, {
            cache: 'no-store',
            mode: 'same-origin',
            credentials: 'same-origin',
            redirect: 'error',
            referrerPolicy: 'no-referrer',
            headers: scienceReviewBoardHeaders(scope),
            signal,
          }),
        async (response) => {
          const blob = await response.blob();
          if (!['image/png', 'image/jpeg', 'image/webp'].includes(blob.type))
            throw Error('此静态图当前无法预览。');
          return blob;
        },
        // Missing bytes are local to the image; explicit withdrawal still evicts the board.
        false,
      );
    },

    async previewDraft(
      scope: ScienceReviewBoardScope,
      draft: ScienceDraftReceiptClient,
      signal: AbortSignal,
    ) {
      signal.throwIfAborted();
      const scopeKey = scienceReviewBoardScopeKey(scope);
      if (currentScope !== scopeKey) switchScope(scopeKey);
      const authority = scopeController.signal;
      const params = new URLSearchParams({
        workspaceId: scope.workspaceId,
        threadId: draft.threadId,
      });
      const content = await runScopedRead<ScienceCandidatePreview>(
        scope,
        `preview:${draft.threadId}:${draft.receiptId}:${draft.candidateDigest}`,
        undefined,
        signal,
        undefined,
        (attemptSignal) =>
          fetch(
            `/api/v1/d-entry/employees/${encodeURIComponent(scope.employeeInstanceId)}/science/receipts/${encodeURIComponent(draft.receiptId)}/preview?${params}`,
            {
              cache: 'no-store',
              credentials: 'same-origin',
              headers: {
                ...scienceReviewBoardHeaders(scope),
                'x-allrice-expected-employee-id': scope.employeeInstanceId,
                'x-allrice-candidate-digest': draft.candidateDigest,
              },
              signal: attemptSignal,
            },
          ),
        async (response) => {
          const type = response.headers.get('content-type')?.split(';', 1)[0];
          if (type === 'image/png' && draft.preview?.mediaType === 'image/png')
            return { kind: 'image', blob: await response.blob() };
          if (
            type === 'text/plain' &&
            draft.preview &&
            draft.preview.mediaType !== 'image/png'
          )
            return { kind: 'text', text: await response.text() };
          throw Error('候选文件格式无法预览。');
        },
      );
      authority.throwIfAborted();
      signal.throwIfAborted();
      return { content, authority };
    },

    async runScopedAction<T>(
      scope: ScienceReviewBoardScope,
      signal: AbortSignal,
      options: { invalidateOnSuccess: boolean },
      execute: (attemptSignal: AbortSignal) => Promise<Response>,
      parseBody: (response: Response) => Promise<T>,
    ): Promise<T> {
      signal.throwIfAborted();
      const scopeKey = scienceReviewBoardScopeKey(scope);
      if (currentScope !== scopeKey) switchScope(scopeKey);
      const capturedEpoch = scopeEpoch;
      const controller = new AbortController();
      pendingActions.add(controller);
      const linkedSignal = AbortSignal.any([signal, controller.signal]);
      try {
        const response = await execute(linkedSignal);
        const accessLoss = response.headers.get('x-allrice-panel-access-loss');
        if (
          response.status === 401 ||
          response.status === 403 ||
          response.status === 404 ||
          accessLoss !== null
        ) {
          const msg = await readErrorMessage(response);
          if (capturedEpoch !== scopeEpoch && accessLoss !== 'login') {
            throw new DOMException('Scope stale', 'AbortError');
          }
          throw withdraw(
            scopeKey,
            new ScienceReviewBoardClientError(response.status, accessLoss, msg),
          );
        }
        if (!response.ok) {
          throw new ScienceReviewBoardClientError(
            response.status,
            null,
            await readErrorMessage(response),
          );
        }
        const parsed = await parseBody(response);
        if (
          linkedSignal.aborted ||
          capturedEpoch !== scopeEpoch ||
          currentScope !== scopeKey
        ) {
          throw new DOMException('Scope stale', 'AbortError');
        }
        if (options.invalidateOnSuccess) invalidate();
        return parsed;
      } finally {
        pendingActions.delete(controller);
      }
    },

    peekList(
      scope: ScienceReviewBoardScope,
      options?: { threadId?: string; limit?: number },
    ): ScienceBundleListClientResponse | undefined {
      const scopeKey = scienceReviewBoardScopeKey(scope);
      if (currentScope !== scopeKey) return undefined;
      const params = new URLSearchParams({ workspaceId: scope.workspaceId });
      if (options?.threadId) params.set('threadId', options.threadId);
      if (options?.limit) params.set('limit', String(options.limit));
      const fullKey = `${scopeKey}|list:${params.toString()}`;
      const hit = listCache.get(fullKey);
      if (!hit) return undefined;
      if (Date.now() - hit.receivedAt >= CACHE_TTL_MS) {
        listCache.delete(fullKey);
        return undefined;
      }
      return hit.value;
    },

    async addAnnotation(
      scope: ScienceReviewBoardScope,
      versionId: string,
      input: {
        checksum: string;
        anchor: ScienceAnnotationAnchor;
        body: string;
        axisLabel?: string;
        annotationId?: string;
      },
      signal: AbortSignal,
    ) {
      return this.runScopedAction(
        scope,
        signal,
        { invalidateOnSuccess: true },
        (attemptSignal) =>
          fetch(
            `/api/v1/d-entry/employees/${encodeURIComponent(scope.employeeInstanceId)}/science/bundles/${encodeURIComponent(versionId)}/annotations`,
            {
              method: 'POST',
              cache: 'no-store',
              credentials: 'same-origin',
              headers: {
                ...scienceReviewBoardHeaders(scope),
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                workspaceId: scope.workspaceId,
                checksum: input.checksum,
                anchor: input.anchor,
                body: input.body,
                ...(input.axisLabel ? { axisLabel: input.axisLabel } : {}),
                ...(input.annotationId
                  ? { annotationId: input.annotationId }
                  : {}),
              }),
              signal: attemptSignal,
            },
          ),
        async (response) => {
          const parsed = AddAnnotationClientResponseSchema.parse(
            await response.json(),
          );
          assertScopeMatches(scope, parsed);
          return parsed;
        },
      );
    },

    async markAnnotationAddressed(
      scope: ScienceReviewBoardScope,
      versionId: string,
      input: {
        annotationId: string;
        resultVersionId: string;
        resolution: string;
      },
      signal: AbortSignal,
    ) {
      return this.runScopedAction(
        scope,
        signal,
        { invalidateOnSuccess: true },
        (attemptSignal) =>
          fetch(
            `/api/v1/d-entry/employees/${encodeURIComponent(scope.employeeInstanceId)}/science/bundles/${encodeURIComponent(versionId)}/annotations`,
            {
              method: 'PATCH',
              cache: 'no-store',
              credentials: 'same-origin',
              headers: {
                ...scienceReviewBoardHeaders(scope),
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                workspaceId: scope.workspaceId,
                annotationId: input.annotationId,
                resultVersionId: input.resultVersionId,
                resolution: input.resolution,
              }),
              signal: attemptSignal,
            },
          ),
        async (response) => {
          const parsed = MarkAddressedClientResponseSchema.parse(
            await response.json(),
          );
          assertScopeMatches(scope, parsed);
          return parsed;
        },
      );
    },

    async createRevisionDraft(
      scope: ScienceReviewBoardScope,
      versionId: string,
      input: { annotationIds: readonly string[]; extraNote?: string },
      signal: AbortSignal,
    ): Promise<RevisionDraftClientResponse> {
      return this.runScopedAction(
        scope,
        signal,
        { invalidateOnSuccess: false },
        (attemptSignal) =>
          fetch(
            `/api/v1/d-entry/employees/${encodeURIComponent(scope.employeeInstanceId)}/science/bundles/${encodeURIComponent(versionId)}/revision-draft`,
            {
              method: 'POST',
              cache: 'no-store',
              credentials: 'same-origin',
              headers: {
                ...scienceReviewBoardHeaders(scope),
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                workspaceId: scope.workspaceId,
                annotationIds: [...input.annotationIds],
                ...(input.extraNote ? { extraNote: input.extraNote } : {}),
              }),
              signal: attemptSignal,
            },
          ),
        async (response) => {
          const parsed = RevisionDraftClientResponseSchema.parse(
            await response.json(),
          );
          assertScopeMatches(scope, parsed);
          return parsed;
        },
      );
    },

    /** Calls PR-2A's L1 citation warning human override endpoint (strictly never for blocked verdicts). */
    async overrideCitationWarning(
      scope: ScienceReviewBoardScope,
      receiptId: string,
      input: {
        candidateDigest: string;
        warningIds: readonly string[];
        reason: string;
      },
      signal: AbortSignal,
    ): Promise<unknown> {
      const validated = ScienceGateOverrideInputSchema.parse({
        workspaceId: scope.workspaceId,
        candidateDigest: input.candidateDigest,
        warningIds: [...input.warningIds],
        reason: input.reason,
      });
      return this.runScopedAction(
        scope,
        signal,
        { invalidateOnSuccess: true },
        (attemptSignal) =>
          fetch(
            `/api/v1/d-entry/employees/${encodeURIComponent(scope.employeeInstanceId)}/science/receipts/${encodeURIComponent(receiptId)}/override`,
            {
              method: 'POST',
              cache: 'no-store',
              credentials: 'same-origin',
              headers: {
                ...scienceReviewBoardHeaders(scope),
                'Content-Type': 'application/json',
              },
              body: JSON.stringify(validated),
              signal: attemptSignal,
            },
          ),
        async (response) => {
          try {
            const raw: unknown = await response.json();
            if (
              raw &&
              typeof raw === 'object' &&
              'organizationId' in raw &&
              'workspaceId' in raw &&
              'viewerId' in raw &&
              'employeeInstanceId' in raw
            ) {
              const r = raw as {
                organizationId: string;
                workspaceId: string;
                viewerId: string;
                employeeInstanceId: string;
              };
              if (
                typeof r.organizationId === 'string' &&
                typeof r.workspaceId === 'string' &&
                typeof r.viewerId === 'string' &&
                typeof r.employeeInstanceId === 'string'
              ) {
                assertScopeMatches(scope, r);
              }
            }
            return raw;
          } catch {
            return { ok: true };
          }
        },
      );
    },
  };
}

export type ScienceReviewBoardCache = ReturnType<
  typeof createScienceReviewBoardCache
>;

export const sharedScienceReviewBoardCache = createScienceReviewBoardCache();
