import {
  accountDisabledCode,
  accountDisabledEvent,
  accountEntrySessionHeader,
  sessionRevocationReasonHeader,
  ApiErrorSchema,
  BrandMediaAiActionSchema,
  BrandMediaAiRunSchema,
  BrandMediaExportResultSchema,
  BrandMediaReadInputSchema,
  BrandMediaWorkspaceMutationResultSchema,
  BrandMediaWorkspaceReadResultSchema,
  BrandMediaWorkspaceContextSchema,
  DeliverableUploadResultProjectionSchema,
  UuidSchema,
  WorkbenchFileUploadSchema,
  brandMediaRelease,
  type BrandMediaExportInput,
  type BrandMediaReadInput,
  type BrandMediaAiInput,
  type BrandMediaArticle,
  type BrandMediaWorkspaceCommand,
  type ReferencePublicationQuery,
  type ReferenceRevision,
} from '@allrice/contracts';
import { z } from 'zod';
import { createEmployeePanelsHttpClient } from '../../../apps/web/lib/chatflow/employee-panel-data-http';
import { ReferenceSelectionUnavailableError } from '../../../apps/web/lib/chatflow/reference-selection';
import { createSseDataConsumer } from '../../../apps/web/app/chatflow/sse-data-consumer';
import { parseArtifactPreview } from '../../../apps/web/lib/chatflow/workbench-model';
import {
  EmployeePluginUnavailableError,
  sameEmployeePluginGrant,
  type EmployeePluginWriteTarget,
} from './employee-plugin-carrier-authority';

const receipt = z.object({
  result: BrandMediaWorkspaceMutationResultSchema,
  replayed: z.boolean(),
});
const upload = WorkbenchFileUploadSchema.omit({ workspaceId: true });
const fileMetadata = z
  .object({
    viewerId: UuidSchema,
    objectId: UuidSchema,
    checksum: z.string(),
    fileName: z.string(),
  })
  .strict();
type WithoutScope<T> = T extends { workspaceId: string; instanceId: string }
  ? Omit<T, 'workspaceId' | 'instanceId'>
  : never;
export type EmployeeBrandMediaTarget = EmployeePluginWriteTarget & {
  readonly loginSessionId?: string;
};

export class EmployeeBrandMediaRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly retryable?: boolean,
    readonly reason?: string,
  ) {
    super(message);
  }
}

/** The carrier supplies the current target and lifetime. These headers and
 * selectors are preconditions and the server resolves actual authority. */
export function createEmployeeBrandMediaClient(
  { scope, grant, signal, loginSessionId }: EmployeeBrandMediaTarget,
  fetcher = globalThis.fetch,
) {
  if (
    !grant.employee ||
    !sameEmployeePluginGrant(grant, { ...grant, release: brandMediaRelease })
  )
    throw new EmployeePluginUnavailableError();
  const root = `/api/v1/d-entry/panels/${encodeURIComponent(scope.employeeInstanceId)}/brand-media/workspace`;
  const headers = {
    'x-allrice-expected-viewer-id': scope.personId,
    ...(loginSessionId && { 'x-allrice-expected-session-id': loginSessionId }),
    'x-allrice-organization-id': scope.organizationId,
    'x-allrice-workspace-id': scope.workspaceId,
    'x-allrice-module-binding-revision': String(grant.revision),
    'x-allrice-employee-revision': String(grant.employee.revision),
    'x-allrice-employee-version-id': grant.employee.versionId,
  };
  const selections = {
    workspaceId: scope.workspaceId,
    threadId: scope.threadId,
  };
  const materials = createEmployeePanelsHttpClient(
    { ...selections, employeeInstanceId: scope.employeeInstanceId },
    {
      fetch(input, init) {
        const headers = new Headers(init?.headers);
        headers.set('x-allrice-organization-id', scope.organizationId);
        headers.set('x-allrice-workspace-id', scope.workspaceId);
        if (loginSessionId)
          headers.set('x-allrice-expected-session-id', loginSessionId);
        return fetcher(input, { ...init, headers });
      },
      expectedViewerId: scope.personId,
      lifetimeSignal: signal,
    },
  );

  function notifyAccountDisabled(frozen: unknown) {
    if (
      loginSessionId &&
      frozen === loginSessionId &&
      typeof window !== 'undefined'
    )
      window.dispatchEvent(
        new CustomEvent(accountDisabledEvent, { detail: loginSessionId }),
      );
  }
  async function call(url: string, active: AbortSignal, body?: unknown) {
    active.throwIfAborted();
    const response = await fetcher(url, {
      signal: active,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: body
        ? { ...headers, 'content-type': 'application/json' }
        : headers,
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
    if (response.ok) return response;
    const failure = ApiErrorSchema.safeParse(
      await response.json().catch(() => null),
    );
    const error = failure.success ? failure.data.error : undefined;
    active.throwIfAborted();
    if (
      response.status === 403 &&
      response.headers.get(sessionRevocationReasonHeader) ===
        accountDisabledCode
    )
      notifyAccountDisabled(response.headers.get(accountEntrySessionHeader));
    if (
      response.status === 401 ||
      (url.startsWith(root) &&
        (response.status === 403 ||
          (response.status === 409 && error?.code === 'VERSION_CONFLICT')))
    )
      throw new EmployeePluginUnavailableError();
    throw new EmployeeBrandMediaRequestError(
      response.status,
      error?.message ?? '品牌自媒体请求失败，请重试。',
      error?.code,
      error?.retryable,
      response.headers.get('x-allrice-brand-media-reason') ?? undefined,
    );
  }

  async function json(
    path: string,
    body?: unknown,
    query = new URLSearchParams(selections),
    reader?: AbortSignal,
  ) {
    const active = reader ? AbortSignal.any([signal, reader]) : signal;
    const data: unknown = await (
      await call(`${root}${path}?${query}`, active, body)
    ).json();
    active.throwIfAborted();
    return data;
  }

  function fileUrl(
    objectId: string,
    action: 'preview' | 'download',
    query = new URLSearchParams({ workspaceId: scope.workspaceId }),
  ) {
    return `/api/v1/workbench/files/${UuidSchema.parse(objectId)}/${action}?${query}`;
  }

  async function selectEnterpriseMaterial(
    revision: Pick<ReferenceRevision, 'sourceId' | 'revisionId'>,
  ) {
    const result = await materials.selectMaterial(
      { workspaceId: scope.workspaceId, revisionId: revision.revisionId },
      signal,
    );
    if (
      result.viewerId !== scope.personId ||
      result.workspaceId !== scope.workspaceId ||
      result.selection.sourceId !== revision.sourceId ||
      result.selection.revisionId !== revision.revisionId ||
      !result.readCapabilities?.text
    )
      throw new ReferenceSelectionUnavailableError([revision.revisionId]);
    return result.selection;
  }

  async function fileInfo(
    file: { objectId: string; checksum: string },
    reader?: AbortSignal,
  ) {
    const objectId = UuidSchema.parse(file.objectId);
    const active = reader ? AbortSignal.any([signal, reader]) : signal;
    const query = new URLSearchParams({ workspaceId: scope.workspaceId });
    const result = fileMetadata.parse(
      await (
        await call(`/api/v1/workbench/files/${objectId}?${query}`, active)
      ).json(),
    );
    active.throwIfAborted();
    if (
      result.viewerId !== scope.personId ||
      result.objectId !== objectId ||
      result.checksum !== file.checksum
    )
      throw new EmployeeBrandMediaRequestError(409, '当前版本的文件不可用。');
    return result;
  }

  return {
    materials: {
      selectMaterial: materials.selectMaterial,
      previewMaterial: materials.previewMaterial,
      downloadMaterial: materials.downloadMaterial,
    },
    async enterpriseMaterials(
      query: Partial<ReferencePublicationQuery>,
      active: AbortSignal,
    ) {
      const result = await materials.queryMaterials(
        { workspaceId: scope.workspaceId, query },
        active,
      );
      if (result.viewerId !== scope.personId)
        throw new EmployeePluginUnavailableError();
      return result;
    },
    async pinEnterpriseMaterial(revision: ReferenceRevision) {
      const selected = await selectEnterpriseMaterial(revision);
      return {
        origin: 'reference' as const,
        sourceId: selected.sourceId,
        revisionId: selected.revisionId,
      };
    },
    async referenceName(pin: BrandMediaArticle['references'][number]) {
      if (pin.origin !== 'reference')
        return (await fileInfo(pin.file)).fileName;
      const reference = await selectEnterpriseMaterial(pin);
      return `${reference.fileName} · v${reference.revision}`;
    },
    async aiRuns() {
      return z.array(BrandMediaAiRunSchema).parse(await json('/ai'));
    },
    async aiArticleReceipts(articleId: string, reader?: AbortSignal) {
      const query = new URLSearchParams({
        ...selections,
        articleId,
        receipt: 'article',
      });
      return z
        .array(BrandMediaAiRunSchema)
        .parse(await json('/ai', undefined, query, reader));
    },
    async aiConflicts(articleId: string, before?: string) {
      const query = new URLSearchParams({ ...selections, articleId });
      if (before) query.set('before', before);
      return z
        .array(BrandMediaAiRunSchema)
        .parse(await json('/ai', undefined, query));
    },
    async startAi(input: BrandMediaAiInput) {
      return BrandMediaAiRunSchema.parse(
        await json(
          '/ai',
          BrandMediaAiActionSchema.parse({ action: 'start', input }),
        ),
      );
    },
    async cancelAi(id: string) {
      return BrandMediaAiRunSchema.parse(
        await json(
          '/ai',
          BrandMediaAiActionSchema.parse({ action: 'cancel', id }),
        ),
      );
    },
    async context(reader?: AbortSignal) {
      return BrandMediaWorkspaceContextSchema.parse(
        await json('/context', undefined, undefined, reader),
      );
    },
    async read(input: WithoutScope<BrandMediaReadInput>, reader?: AbortSignal) {
      const query = new URLSearchParams(selections);
      const fields = BrandMediaReadInputSchema.parse({
        ...input,
        workspaceId: scope.workspaceId,
        instanceId: scope.employeeInstanceId,
      });
      for (const [key, value] of Object.entries(fields)) {
        if (
          key !== 'workspaceId' &&
          key !== 'instanceId' &&
          value !== undefined
        )
          query.set(
            key,
            typeof value === 'object' ? JSON.stringify(value) : value,
          );
      }
      const data = BrandMediaWorkspaceReadResultSchema.parse(
        await json('', undefined, query, reader),
      );
      if (data.view !== input.view) throw Error('品牌自媒体读取的视图已变化。');
      return data;
    },
    async command(input: WithoutScope<BrandMediaWorkspaceCommand>) {
      return receipt.parse(await json('', input));
    },
    async exportDeliverable(input: WithoutScope<BrandMediaExportInput>) {
      return BrandMediaExportResultSchema.parse(await json('/export', input));
    },
    async upload(input: z.input<typeof upload>) {
      return DeliverableUploadResultProjectionSchema.parse(
        await json('/files', upload.parse(input)),
      );
    },
    fileInfo,
    async previewFile(
      objectId: string,
      page?: { source?: boolean; offset?: number },
      readerSignal?: AbortSignal,
    ) {
      const active = readerSignal
        ? AbortSignal.any([signal, readerSignal])
        : signal;
      const query = new URLSearchParams({ workspaceId: scope.workspaceId });
      if (page?.source) query.set('source', '1');
      if (page?.offset) query.set('offset', String(page.offset));
      const result: unknown = await (
        await call(fileUrl(objectId, 'preview', query), active)
      ).json();
      active.throwIfAborted();
      return parseArtifactPreview(result);
    },
    async downloadFile(objectId: string) {
      const result = await (
        await call(fileUrl(objectId, 'download'), signal)
      ).blob();
      signal.throwIfAborted();
      return result;
    },
    /** Stream loss after readiness is treated as revocation. Cancellation by
     * the current carrier closes transport without revoking another panel. */
    async observe(onReady: () => void, onRevoked: () => void) {
      const query = new URLSearchParams(selections);
      const response = await call(`${root}/events?${query}`, signal);
      if (
        !response.body ||
        !response.headers.get('content-type')?.startsWith('text/event-stream')
      )
        throw new EmployeePluginUnavailableError();
      const reader = response.body.getReader();
      const consume = createSseDataConsumer('ready');
      const consumeFreeze = createSseDataConsumer('account-disabled');
      const cancel = () => {
        void reader.cancel().catch(() => {});
      };
      signal.addEventListener('abort', cancel, { once: true });
      let ready = false;
      try {
        signal.throwIfAborted();
        for (;;) {
          const chunk = await reader.read();
          if (signal.aborted) return;
          if (chunk.done) break;
          for (const payload of consumeFreeze(chunk.value)) {
            const event = JSON.parse(payload);
            if (event?.code === accountDisabledCode)
              notifyAccountDisabled(event.loginSessionId);
          }
          if (!ready && consume(chunk.value).includes('{}')) {
            ready = true;
            onReady();
          }
        }
      } finally {
        signal.removeEventListener('abort', cancel);
        await reader.cancel().catch(() => {});
        reader.releaseLock();
        if (!signal.aborted) onRevoked();
      }
    },
  };
}
