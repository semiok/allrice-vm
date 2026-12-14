import { z } from 'zod';
import type { BeginPageWrite } from '../d-entry/page-write-safety';
import {
  ApiErrorSchema,
  DEntrySelectionInputSchema,
  DeliverableFavoriteResultProjectionSchema,
  DeliverableUploadResultProjectionSchema,
  NativeDeliveryResolutionSchema,
  NativeDeliveryBatchCoordinatesSchema,
  NativeDeliveryBatchResolutionSchema,
  MaterialsActionResultProjectionSchema,
  PanelWriteReceiptQuerySchema,
  PanelWriteReceiptSchema,
  ReferenceActionSchema,
  ReferenceInputSelectionResultSchema,
  ReferenceLibraryOptionsSchema,
  ReferencePublicationActionSchema,
  ReferencePublicationCandidatesSchema,
  ReferencePublicationQueryResultSchema,
  ReferencePublicationQuerySchema,
  ReferencePublishInputSchema,
  ReferenceRevisionSchema,
  ReferenceSaveResultSchema,
  UuidSchema,
  WorkbenchDeliverablesFilterSchema,
  WorkbenchFileFavoriteSchema,
  WorkbenchFileUploadSchema,
  type DEntrySelectionInput,
} from '@allrice/contracts';
import { WorkbenchDeliverablesActionsCatalogSchema } from './workbench-file-actions';
import { parseArtifactPreview } from './workbench-model';
import {
  checkReferenceSelectionFailure,
  type PanelAccessLoss,
  panelFailure,
  referenceReadDenied,
} from './reference-selection';

export class EmployeePanelsHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly accessLoss?: PanelAccessLoss,
  ) {
    super(message);
    this.name = 'EmployeePanelsHttpError';
  }
}

/** The original BFF confirmed the request never made a reservation. */
export class EmployeePanelsWriteRejectedError extends EmployeePanelsHttpError {}

async function panelError(response: Response) {
  const parsed = ApiErrorSchema.safeParse(
    await response.json().catch(() => null),
  );
  const error = parsed.success ? parsed.data.error : undefined;
  const loss = response.headers.get('x-allrice-panel-access-loss');
  return new EmployeePanelsHttpError(
    response.status,
    error?.message ?? `文件服务请求失败 (${response.status})。`,
    error?.code,
    loss === 'login' ||
      loss === 'workspace' ||
      loss === 'employee' ||
      loss === 'item'
      ? loss
      : undefined,
  );
}

function rejectedBeforeUpload(error: EmployeePanelsHttpError) {
  return (
    (error.status === 413 &&
      (error.code === 'QUOTA_EXCEEDED' ||
        error.code === 'VALIDATION_FAILED')) ||
    (error.status === 400 &&
      error.code === 'VALIDATION_FAILED' &&
      // r1-exempt(own-text): 固定文案来自同源 referenceError 的 invalid_content 响应，其他通用 400 仍按原回执未决处理。
      error.message === '文件为空、格式无效或超过 50 MiB。')
  );
}

export class EmployeePanelsWriteUnknownError extends Error {
  constructor(
    readonly operation: string,
    readonly requestId: string,
    readonly originalInput: unknown,
    options: ErrorOptions,
  ) {
    super('操作未完成，请重试。', options);
    this.name = 'EmployeePanelsWriteUnknownError';
  }
}
export interface EmployeePanelsHttpOptions {
  fetch?: typeof globalThis.fetch;
  expectedViewerId?: string;
  expectedLoginSessionId?: string;
  onAccessLoss?: (level: PanelAccessLoss) => void;
  lifetimeSignal?: AbortSignal;
  beginWrite?: BeginPageWrite;
  recordWrite?: (key: string) => void;
}
const panelWriteKey = (
  employeeId: string,
  workspaceId: string,
  operation: string,
  requestId: string,
) => JSON.stringify(['panels', employeeId, workspaceId, operation, requestId]);
const workspace = z.object({ workspaceId: UuidSchema }).strict();
const material = workspace.extend({ revisionId: UuidSchema });
const file = workspace.extend({ objectId: UuidSchema });
const page = {
  source: z.boolean().optional(),
  offset: z.number().int().positive().optional(),
};
const queryInput = workspace.extend({ query: ReferencePublicationQuerySchema });
const materialPreview = material.extend(page);
const capturedReference = z.object({ reference: ReferenceRevisionSchema });
const catalog = ReferencePublicationQueryResultSchema.extend({
  viewerId: UuidSchema,
  options: ReferenceLibraryOptionsSchema,
});
const candidates = ReferencePublicationCandidatesSchema.extend({
  viewerId: UuidSchema,
  workspaceId: UuidSchema,
});

/** Named fixed routes only. Cookie remains with same-origin fetch. These
 * selectors neither mint identity nor grant native execution/read receipts. */
export function createEmployeePanelsHttpClient(
  selectionInput: DEntrySelectionInput,
  options: EmployeePanelsHttpOptions = {},
) {
  const selection = DEntrySelectionInputSchema.parse(selectionInput);
  const root = `/api/v1/d-entry/panels/${encodeURIComponent(selection.employeeInstanceId)}`;
  const fetcher = options.fetch ?? globalThis.fetch;
  const materialReads = new Map<
    string,
    {
      stop: AbortController;
      request: Promise<unknown>;
      callers: number;
    }
  >();
  function clearMaterialReads(reason?: unknown, rejected?: AbortSignal) {
    for (const entry of materialReads.values())
      if (entry.stop.signal !== rejected) entry.stop.abort(reason);
    materialReads.clear();
  }
  async function call(
    path: string,
    signal: AbortSignal,
    input: { workspaceId: string },
    config: {
      method?: 'POST' | 'PUT';
      writeReceipt?: z.ZodType;
      body?: unknown;
      query?: Record<string, unknown>;
      revisions?: string[];
      operation?: string;
      requestId?: string;
      blob?: boolean;
    } = {},
  ) {
    if (input.workspaceId !== selection.workspaceId)
      throw Error('文件视图已失效。');
    const active = options.lifetimeSignal
      ? AbortSignal.any([signal, options.lifetimeSignal])
      : signal;
    active.throwIfAborted();
    const query = new URLSearchParams({ workspaceId: selection.workspaceId });
    if (selection.threadId) query.set('threadId', selection.threadId);
    for (const [key, value] of Object.entries(config.query ?? {}))
      if (value !== undefined)
        query.set(
          key,
          typeof value === 'object' ? JSON.stringify(value) : String(value),
        );
    const key =
      config.operation &&
      config.requestId &&
      panelWriteKey(
        selection.employeeInstanceId,
        input.workspaceId,
        config.operation,
        config.requestId,
      );
    const settle = config.method && options.beginWrite?.(key);
    let confirmed: boolean | 'recorded' = false;
    try {
      const response = await fetcher(`${root}${path}?${query}`, {
        method: config.method ?? 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: active,
        headers: {
          ...(config.body === undefined
            ? {}
            : { 'Content-Type': 'application/json' }),
          ...(options.expectedViewerId
            ? { 'x-allrice-expected-viewer-id': options.expectedViewerId }
            : {}),
          ...(options.expectedLoginSessionId
            ? {
                'x-allrice-expected-session-id': options.expectedLoginSessionId,
              }
            : {}),
        },
        ...(config.body === undefined
          ? {}
          : { body: JSON.stringify(config.body) }),
      });
      if (
        !response.headers.has('x-allrice-panel-access-loss') ||
        response.headers.get('x-allrice-panel-access-loss') === 'item'
      )
        await checkReferenceSelectionFailure(response, config.revisions ?? []);
      if (!response.ok) {
        const error = await panelError(response);
        const loss = panelFailure(error).accessLoss;
        if (!active.aborted && loss) options.onAccessLoss?.(loss);
        if (
          config.operation === 'publish-upload' &&
          rejectedBeforeUpload(error)
        ) {
          confirmed = true;
          throw new EmployeePanelsWriteRejectedError(
            error.status,
            error.message,
            error.code,
          );
        }
        throw error;
      }
      const result: unknown = config.blob
        ? await response.blob()
        : await response.json();
      if (settle && config.writeReceipt?.safeParse(result).success)
        confirmed = 'recorded';
      active.throwIfAborted();
      return result;
    } catch (error) {
      if (
        !active.aborted &&
        path.startsWith('/materials') &&
        referenceReadDenied(error)
      ) {
        const { status, accessLoss } = panelFailure(error);
        const wider = accessLoss && accessLoss !== 'item';
        if (wider || path === '/materials') clearMaterialReads(error, signal);
        else if (path !== '/materials/options') {
          // Retire derived snapshots and preserve the triggering status for
          // raw callers. This is cancellation, not a directory HTTP failure.
          clearMaterialReads(
            Object.assign(
              new DOMException('Material directory invalidated', 'AbortError'),
              { status },
            ),
          );
        }
      }
      // No automatic replay or new requestId. Caller can only read the original
      // receipt; an absent receipt still does not establish that nothing ran.
      if (error instanceof EmployeePanelsWriteRejectedError) throw error;
      if (config.operation && config.requestId)
        throw new EmployeePanelsWriteUnknownError(
          config.operation,
          config.requestId,
          config.body,
          { cause: error },
        );
      throw error;
    } finally {
      if (settle) settle(confirmed);
    }
  }
  async function readMaterialDirectory(
    value: z.output<typeof queryInput>,
    caller: AbortSignal,
    projection?: 'mention',
  ) {
    const load = (signal: AbortSignal) =>
      call('/materials', signal, value, {
        query: { ...value.query, projection },
      });
    const owner = options.lifetimeSignal;
    if (!owner || !options.expectedViewerId || !options.expectedLoginSessionId)
      return load(caller);
    caller.throwIfAborted();
    owner.throwIfAborted();
    const key = JSON.stringify([projection, value]);
    let entry = materialReads.get(key);
    if (!entry) {
      const stop = new AbortController();
      const invalidate = () => clearMaterialReads();
      const live = AbortSignal.any([owner, stop.signal]);
      if (typeof window !== 'undefined')
        window.addEventListener('allrice:workbench-files-changed', invalidate, {
          signal: live,
        });
      const request = load(stop.signal).finally(() => {
        if (typeof window !== 'undefined')
          window.removeEventListener(
            'allrice:workbench-files-changed',
            invalidate,
          );
        if (materialReads.get(key)?.stop === stop) materialReads.delete(key);
      });
      entry = { stop, request, callers: 0 };
      materialReads.set(key, entry);
    }
    entry.callers++;
    const active = AbortSignal.any([caller, owner, entry.stop.signal]);
    let abort!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(active.reason);
      active.addEventListener('abort', abort, { once: true });
    });
    try {
      const result = await Promise.race([entry.request, cancelled]);
      active.throwIfAborted();
      return result;
    } finally {
      active.removeEventListener('abort', abort);
      if (--entry.callers === 0 && materialReads.get(key) === entry) {
        materialReads.delete(key);
        entry.stop.abort();
      }
    }
  }
  const preview = async (
    value: z.infer<typeof material> | z.infer<typeof file>,
    path: string,
    signal: AbortSignal,
    options: { source?: boolean; offset?: number },
  ) =>
    parseArtifactPreview(
      await call(path, signal, value, {
        query: {
          source:
            options.source === undefined ? undefined : options.source ? 1 : 0,
          offset: options.offset,
        },
      }),
    );
  const download = async (
    value: z.infer<typeof material> | z.infer<typeof file>,
    path: string,
    signal: AbortSignal,
  ) => {
    const result = await call(path, signal, value, { blob: true });
    if (!(result instanceof Blob)) throw Error('文件下载失败。');
    return result;
  };
  return {
    async queryMaterials(
      input: z.input<typeof queryInput>,
      signal: AbortSignal,
    ) {
      const value = queryInput.parse(input);
      return catalog.parse(await readMaterialDirectory(value, signal));
    },
    async materialCandidates(
      input: z.input<typeof queryInput>,
      signal: AbortSignal,
    ) {
      const value = queryInput.parse(input);
      return candidates.parse(
        await readMaterialDirectory(value, signal, 'mention'),
      );
    },
    async publicationOptions(
      input: z.input<typeof workspace>,
      signal: AbortSignal,
    ) {
      const value = workspace.parse(input);
      return z
        .object({
          viewerId: UuidSchema,
          options: ReferenceLibraryOptionsSchema,
        })
        .parse(await call('/materials/options', signal, value));
    },
    async selectMaterial(input: z.input<typeof material>, signal: AbortSignal) {
      const value = material.parse(input);
      return ReferenceInputSelectionResultSchema.parse(
        await call(
          `/materials/revisions/${value.revisionId}/selection`,
          signal,
          value,
          { revisions: [value.revisionId], query: { projection: 'quote' } },
        ),
      );
    },
    async previewMaterial(
      input: z.input<typeof materialPreview>,
      signal: AbortSignal,
    ) {
      const value = materialPreview.parse(input);
      return preview(
        value,
        `/materials/revisions/${value.revisionId}/preview`,
        signal,
        value,
      );
    },
    async downloadMaterial(
      input: z.input<typeof material>,
      signal: AbortSignal,
    ) {
      const value = material.parse(input);
      return download(
        value,
        `/materials/revisions/${value.revisionId}/download`,
        signal,
      );
    },
    async publishFile(
      input: z.input<(typeof ReferencePublishInputSchema.options)[0]>,
      signal: AbortSignal,
    ) {
      const value = ReferencePublishInputSchema.options[0]!.parse(input);
      return ReferenceSaveResultSchema.parse(
        await call('/materials/publications', signal, value, {
          method: 'POST',
          body: value,
          writeReceipt: ReferenceSaveResultSchema,
          operation: 'publish-file',
          requestId: value.requestId,
        }),
      );
    },
    async publishUpload(
      input: z.input<(typeof ReferencePublishInputSchema.options)[1]>,
      signal: AbortSignal,
    ) {
      const value = ReferencePublishInputSchema.options[1]!.parse(input);
      return ReferenceSaveResultSchema.parse(
        await call('/materials/publications', signal, value, {
          method: 'POST',
          body: value,
          writeReceipt: ReferenceSaveResultSchema,
          operation: 'publish-upload',
          requestId: value.requestId,
        }),
      );
    },
    readWriteReceipt(
      input: z.input<typeof PanelWriteReceiptQuerySchema>,
      signal: AbortSignal,
    ) {
      return readEmployeePanelsWriteReceipt(selection, input, signal, options);
    },
    async changePublication(
      input: {
        sourceId: string;
        body: z.input<typeof ReferencePublicationActionSchema>;
      },
      signal: AbortSignal,
    ) {
      const value = z
        .object({
          sourceId: UuidSchema,
          body: ReferencePublicationActionSchema,
        })
        .strict()
        .parse(input);
      return MaterialsActionResultProjectionSchema.parse(
        await call(
          `/materials/publications/${value.sourceId}`,
          signal,
          value.body,
          {
            method: 'POST',
            body: value.body,
            writeReceipt: MaterialsActionResultProjectionSchema,
            operation: 'change-publication',
            requestId: value.body.requestId,
          },
        ),
      );
    },
    async changeSource(
      input: { sourceId: string; body: z.input<typeof ReferenceActionSchema> },
      signal: AbortSignal,
    ) {
      const value = z
        .object({ sourceId: UuidSchema, body: ReferenceActionSchema })
        .strict()
        .parse(input);
      return MaterialsActionResultProjectionSchema.parse(
        await call(`/materials/sources/${value.sourceId}`, signal, value.body, {
          method: 'POST',
          body: value.body,
          writeReceipt: MaterialsActionResultProjectionSchema,
          operation: 'change-source',
          requestId: value.body.requestId,
        }),
      );
    },
    async resolveNativeDelivery(
      input: { workspaceId: string; coordinate: string; occurrence?: string },
      signal: AbortSignal,
    ) {
      const query = {
        coordinate: z.hash('sha256').parse(input.coordinate),
        occurrence:
          input.occurrence && z.hash('sha256').parse(input.occurrence),
        previewMetadata: '1',
        fileSize: '1',
      };
      try {
        return NativeDeliveryResolutionSchema.parse(
          await call('/deliverables/native', signal, input, { query }),
        );
      } catch (error) {
        const { status, accessLoss } = panelFailure(error);
        if (
          !query.occurrence ||
          status !== 404 ||
          (accessLoss && accessLoss !== 'item')
        )
          throw error;
      }
      return NativeDeliveryResolutionSchema.parse(
        await call('/deliverables/native', signal, input, {
          query,
          method: 'POST',
        }),
      );
    },
    async resolveNativeDeliveryBatch(
      input: {
        workspaceId: string;
        coordinates: z.infer<typeof NativeDeliveryBatchCoordinatesSchema>;
      },
      signal: AbortSignal,
    ) {
      return NativeDeliveryBatchResolutionSchema.parse(
        await call('/deliverables/native', signal, input, {
          query: {
            batch: JSON.stringify(
              NativeDeliveryBatchCoordinatesSchema.parse(input.coordinates),
            ),
          },
        }),
      );
    },
    async listDeliverableIds(
      input: { workspaceId: string },
      signal: AbortSignal,
    ) {
      const result = z
        .object({
          viewerId: UuidSchema,
          objectIds: z.array(UuidSchema).max(50),
        })
        .strict()
        .parse(
          await call('/deliverables', signal, workspace.parse(input), {
            query: { projection: 'unread' },
          }),
        );
      if (
        options.expectedViewerId &&
        result.viewerId !== options.expectedViewerId
      )
        throw Error('文件视图已失效。');
      return result.objectIds;
    },
    async listDeliverables(
      {
        mention,
        ...input
      }: z.input<typeof WorkbenchDeliverablesFilterSchema> & { mention?: true },
      signal: AbortSignal,
    ) {
      const value = WorkbenchDeliverablesFilterSchema.parse(input);
      const { workspaceId, ...query } = value;
      return WorkbenchDeliverablesActionsCatalogSchema.parse(
        await call(
          '/deliverables',
          signal,
          { workspaceId },
          {
            query: {
              ...query,
              mention: mention ? 1 : undefined,
              scienceReview: value.objectId ? 1 : undefined,
            },
          },
        ),
      );
    },
    async captureReference(
      input: { workspaceId: string; objectId: string; requestId: string },
      signal: AbortSignal,
    ) {
      const value = file.extend({ requestId: UuidSchema }).parse(input);
      return capturedReference.parse(
        await call(`/deliverables/${value.objectId}/reference`, signal, value, {
          method: 'POST',
          body: { requestId: value.requestId },
          writeReceipt: capturedReference,
          operation: 'capture',
          requestId: value.requestId,
        }),
      );
    },
    async readPreparedReference(
      input: { workspaceId: string; sourceId: string; revisionId: string },
      signal: AbortSignal,
    ) {
      const value = material.extend({ sourceId: UuidSchema }).parse(input);
      return ReferenceRevisionSchema.parse(
        await call(`/materials/revisions/${value.revisionId}`, signal, value, {
          query: { sourceId: value.sourceId },
        }),
      );
    },
    async favorite(
      input: {
        workspaceId: string;
        objectId: string;
        body: z.input<typeof WorkbenchFileFavoriteSchema>;
      },
      signal: AbortSignal,
    ) {
      const value = file
        .extend({ body: WorkbenchFileFavoriteSchema })
        .parse(input);
      return DeliverableFavoriteResultProjectionSchema.parse(
        await call(`/deliverables/${value.objectId}/favorite`, signal, value, {
          method: 'PUT',
          writeReceipt: DeliverableFavoriteResultProjectionSchema,
          body: value.body,
        }),
      );
    },
    async previewDeliverable(
      input: {
        workspaceId: string;
        objectId: string;
        fileName: string;
        source?: boolean;
        offset?: number;
      },
      signal: AbortSignal,
    ) {
      const value = file.extend({ ...page, fileName: z.string() }).parse(input);
      return preview(
        value,
        `/deliverables/${value.objectId}/preview`,
        signal,
        value,
      );
    },
    async downloadDeliverable(
      input: z.input<typeof file>,
      signal: AbortSignal,
    ) {
      const value = file.parse(input);
      return download(
        value,
        `/deliverables/${value.objectId}/download`,
        signal,
      );
    },
    async uploadDeliverable(
      input: z.input<typeof WorkbenchFileUploadSchema>,
      signal: AbortSignal,
    ) {
      const value = WorkbenchFileUploadSchema.parse(input);
      return DeliverableUploadResultProjectionSchema.parse(
        await call('/deliverables', signal, value, {
          method: 'POST',
          body: value,
          writeReceipt: DeliverableUploadResultProjectionSchema,
          operation: 'upload',
          requestId: value.requestId,
        }),
      );
    },
  };
}

/** Auxiliary read only. No result (including unknown) triggers a write. */
export async function readEmployeePanelsWriteReceipt(
  selectionInput: DEntrySelectionInput,
  input: z.input<typeof PanelWriteReceiptQuerySchema>,
  signal: AbortSignal,
  options: EmployeePanelsHttpOptions = {},
) {
  const selection = DEntrySelectionInputSchema.parse(selectionInput),
    value = PanelWriteReceiptQuerySchema.parse(input);
  if (value.workspaceId !== selection.workspaceId)
    throw Error('文件视图已失效。');
  const query = new URLSearchParams({
    workspaceId: value.workspaceId,
    operation: value.operation,
  });
  if (selection.threadId) query.set('threadId', selection.threadId);
  if (value.sourceId) query.set('sourceId', value.sourceId);
  const active = options.lifetimeSignal
    ? AbortSignal.any([signal, options.lifetimeSignal])
    : signal;
  active.throwIfAborted();
  const response = await (options.fetch ?? globalThis.fetch)(
    `/api/v1/d-entry/panels/${selection.employeeInstanceId}/write-receipts/${value.requestId}?${query}`,
    {
      credentials: 'same-origin',
      cache: 'no-store',
      signal: active,
      headers: {
        ...(options.expectedViewerId
          ? { 'x-allrice-expected-viewer-id': options.expectedViewerId }
          : {}),
        ...(options.expectedLoginSessionId
          ? { 'x-allrice-expected-session-id': options.expectedLoginSessionId }
          : {}),
      },
    },
  );
  if (!response.ok) {
    const error = await panelError(response);
    active.throwIfAborted();
    const loss = panelFailure(error).accessLoss;
    if (loss) options.onAccessLoss?.(loss);
    throw error;
  }
  const result = PanelWriteReceiptSchema.parse(await response.json());
  active.throwIfAborted();
  if (
    result.operation !== value.operation ||
    result.requestId !== value.requestId
  )
    throw Error('文件请求对账不匹配。');
  if (
    result.status === 'recorded' &&
    result.result &&
    (!['publish-file', 'publish-upload', 'upload', 'capture'].includes(
      value.operation,
    ) ||
      result.ready === true ||
      result.archived === true)
  )
    options.recordWrite?.(
      panelWriteKey(
        selection.employeeInstanceId,
        value.workspaceId,
        value.operation,
        value.requestId,
      ),
    );
  return result;
}

export function createEmployeePanelsHttpResolver<T>(
  resolve: (
    nativeSessionId: string,
    snapshot: T,
  ) => {
    selection: DEntrySelectionInput;
    viewerId: string;
    loginSessionId?: string;
    onAccessLoss?: EmployeePanelsHttpOptions['onAccessLoss'];
    signal?: AbortSignal;
  } | null,
  lifetimeSignal: AbortSignal,
  options: Pick<
    EmployeePanelsHttpOptions,
    'fetch' | 'beginWrite' | 'recordWrite'
  > = {},
) {
  return (nativeSessionId: string, snapshot: T) => {
    lifetimeSignal.throwIfAborted();
    const value = resolve(nativeSessionId, snapshot);
    return value
      ? createEmployeePanelsHttpClient(value.selection, {
          ...options,
          expectedViewerId: UuidSchema.parse(value.viewerId),
          expectedLoginSessionId: value.loginSessionId,
          onAccessLoss: value.onAccessLoss,
          lifetimeSignal: value.signal
            ? AbortSignal.any([lifetimeSignal, value.signal])
            : lifetimeSignal,
        })
      : null;
  };
}
