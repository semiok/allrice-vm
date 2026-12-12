'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  useOptionalWorkbenchQueryScope,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import {
  ApiErrorSchema,
  EmployeeDetailsSchema,
  EmployeeInstanceSchema,
  EmployeeSceneSkillCatalogSchema,
  EmployeePublishedSceneSkillSchema,
  PersonalSceneSkillCatalogSchema,
  PersonalSceneSkillSchema,
  PersonalScenePreviewRequestSchema,
  PersonalScenePreviewResponseSchema,
  PersonalSceneConfirmRequestSchema,
  PersonalSceneConfirmResponseSchema,
  PersonalSceneActivationRequestSchema,
  PersonalSceneActivationReceiptSchema,
  PersonalSceneRemoveRequestSchema,
  PersonalSceneRemoveResponseSchema,
  SkillSourceErrorReasonSchema,
  skillSourceErrorHeader,
  type EmployeeDetailsProfile,
  type EmployeeDetails,
  type EmployeeInstance,
  type EmployeeSceneSkillCatalog,
  type EmployeePublishedSceneSkill,
  type PersonalSceneSkill,
  type PersonalScenePreviewRequest,
  type PersonalScenePreviewResponse,
  type PersonalSceneConfirmRequest,
  type PersonalSceneConfirmReceipt,
  type PersonalSceneActivationRequest,
  type PersonalSceneRemoveRequest,
  type PersonalSceneRemoveReceipt,
  type SkillSourceErrorReason,
} from '@allrice/contracts';
import { PersonalSceneHttpError } from './personal-scene-files';
import {
  publishEmployeeCapabilityUpdate,
  watchEmployeeCapabilityUpdates,
} from './employee-capability-updates';

type PersonalCatalog = ReturnType<typeof PersonalSceneSkillCatalogSchema.parse>;
export type SceneCatalog =
  | { personal: true; value: PersonalCatalog }
  | { personal: false; value: EmployeeSceneSkillCatalog };
export type SceneSelection =
  | { personal: true; value: PersonalSceneSkill }
  | { personal: false; value: EmployeePublishedSceneSkill };
export type SceneCatalogEntry = SceneCatalog['value']['skills'][number];
type Scope = {
  scopeId: string;
  organizationId?: string;
  workspaceId?: string;
  viewerId?: string | null;
  instanceId?: string;
  headers: Record<string, string>;
  nativeThreadId?: string;
  signal?: AbortSignal;
  ownerSignal?: AbortSignal;
  queryScope?: WorkbenchQueryScope;
  onAuthenticationRequired?: () => void;
};

function employeeWorkflowTopic(
  scope: Pick<Scope, 'organizationId' | 'workspaceId' | 'viewerId'>,
) {
  return `allrice.employee-workflows:${scope.organizationId}:${scope.workspaceId}:${scope.viewerId}`;
}

export function watchEmployeeWorkflowChanges(
  scope: Pick<Scope, 'organizationId' | 'workspaceId' | 'viewerId'>,
  update: () => void,
) {
  return watchEmployeeCapabilityUpdates(employeeWorkflowTopic(scope), update);
}

function employeeWorkflowChanged(scope: Scope) {
  if (!scope.nativeThreadId) return;
  publishEmployeeCapabilityUpdate(employeeWorkflowTopic(scope), null);
}
type ReadView = {
  key: string;
  fetchedAt?: number;
  details?: EmployeeDetails;
  profile?: EmployeeDetailsProfile;
  instance?: EmployeeInstance;
  catalog?: SceneCatalog;
  loading: boolean;
  error?: string;
  instanceReadDenied?: boolean;
};
type Mutation = (
  | {
      kind: 'confirm';
      input: PersonalSceneConfirmRequest;
      preview: PersonalScenePreviewResponse;
      receipt?: PersonalSceneConfirmReceipt;
    }
  | {
      kind: 'remove';
      input: PersonalSceneRemoveRequest;
      scene: PersonalSceneSkill;
      receipt?: PersonalSceneRemoveReceipt;
    }
) & { busy: boolean; uncertain?: boolean; error?: string };
// Authorization loss clears private source/preview bodies. Retain only the
// exact unresolved request identity so reauthorization cannot become a new write.
type UnresolvedWrite =
  | {
      kind: 'confirm';
      input: Omit<PersonalSceneConfirmRequest, 'previewId'>;
      target: PersonalScenePreviewResponse['target'];
    }
  | {
      kind: 'remove';
      input: PersonalSceneRemoveRequest;
      sceneId: PersonalSceneSkill['sceneId'];
    };

type Activation = {
  key: string;
  sceneId: string;
  request: PersonalSceneActivationRequest;
};
const workflowWrites = new WeakMap<
  AbortSignal,
  {
    pending: Map<string, Mutation>;
    unresolved: Map<string, UnresolvedWrite>;
    activation: Map<string, Activation>;
  }
>();

function writesFor(owner: AbortSignal) {
  const existing = workflowWrites.get(owner);
  if (existing) return existing;
  const writes = {
    pending: new Map<string, Mutation>(),
    unresolved: new Map<string, UnresolvedWrite>(),
    activation: new Map<string, Activation>(),
  };
  if (!owner.aborted) {
    workflowWrites.set(owner, writes);
    owner.addEventListener(
      'abort',
      () => {
        writes.pending.clear();
        writes.unresolved.clear();
        writes.activation.clear();
      },
      { once: true },
    );
  }
  return writes;
}

function unresolvedIdentity(operation: Mutation): UnresolvedWrite {
  return operation.kind === 'confirm'
    ? {
        kind: 'confirm',
        input: {
          workspaceId: operation.input.workspaceId,
          requestId: operation.input.requestId,
          digest: operation.input.digest,
        },
        target: operation.preview.target,
      }
    : {
        kind: 'remove',
        input: operation.input,
        sceneId: operation.scene.sceneId,
      };
}

export class SceneSourceHttpError extends PersonalSceneHttpError {
  constructor(
    status: number,
    code: string,
    readonly reason?: SkillSourceErrorReason,
    readonly displayMessage?: string,
  ) {
    super(status, code);
    if (code === 'EMPLOYEE_INSTANCE_ARCHIVED')
      this.message = 'AI 员工已归档，可以查看历史；恢复后才能继续工作。';
  }
}

async function sceneJson(
  url: string,
  headers: Record<string, string>,
  options: RequestInit = {},
): Promise<unknown> {
  const response = await fetch(url, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...options,
    headers: { ...headers, ...options.headers },
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = ApiErrorSchema.safeParse(body);
    const reason = SkillSourceErrorReasonSchema.safeParse(
      response.headers.get(skillSourceErrorHeader),
    );
    throw new SceneSourceHttpError(
      response.status,
      error.success ? error.data.error.code : 'UNKNOWN',
      reason.success ? reason.data : undefined,
      error.success ? error.data.error.message : undefined,
    );
  }
  return body;
}

export function sceneSourceError(cause: unknown, sourceKind: 'github' | 'zip') {
  if (cause instanceof SceneSourceHttpError) {
    if (cause.reason === 'skill_missing')
      return sourceKind === 'zip'
        ? '没找到 SKILL.md。请确认它在压缩包根目录，不要多包一层文件夹。'
        : '没找到 SKILL.md。请确认它在根目录。';
    if (cause.reason === 'source_unavailable')
      return '读不到这个仓库。目前只支持公开仓库，请检查链接。';
    if (cause.reason === 'workflow_resources_unsupported')
      return cause.displayMessage ?? '此工作场景超出了 4.0 的导入范围。';
    if (cause.reason === 'workflow_invalid')
      return '该技能不符合 workflow 规范。';
    if (
      cause.reason === 'preview_invalid' ||
      cause.reason === 'preview_expired'
    )
      return '技能预览已失效或内容不完整，请重新读取后确认。';
    // #774 supplies the already approved sentence as plain ApiError text.
    // No name is extracted from user content or the message.
    if (cause.reason === 'name_mismatch' && cause.displayMessage)
      return cause.displayMessage;
    // A general CAS conflict is not evidence of a different Workflow name.
    return cause.message;
  }
  return '当前读取未完成，请重新读取。';
}

export function sceneSourceLabel(source: PersonalSceneSkill['source']) {
  return source?.kind === 'github'
    ? source.requestedUrl
    : (source?.fileName ?? '未提供');
}

export function sceneSelectionId(scene: SceneSelection) {
  return scene.personal ? scene.value.sceneId : scene.value.pin.sceneId;
}

const SCENE_CATALOG_STALE_MS = 60_000;
const SCENE_CATALOG_RESOURCE = 'scene-catalog';

type CachedSceneBundle = {
  nativeThreadId?: string;
  fetchedAt: number;
  instance: EmployeeInstance;
  details: EmployeeDetails;
  catalog: SceneCatalog;
};

/** One current employee directory, shared by the real host and future details
 * entry. This is a browser projection, never execution/installation authority. */
export function useEmployeeSceneCatalog(input: Scope) {
  const inheritedScope = useOptionalWorkbenchQueryScope();
  const queryScope = input.queryScope ?? inheritedScope ?? undefined;
  const catalogCacheKey = SCENE_CATALOG_RESOURCE;
  const detailLru = useMemo(() => queryScope?.createLru(16), [queryScope]);
  const key = JSON.stringify([
    input.scopeId,
    input.workspaceId,
    input.viewerId,
    input.instanceId,
    input.nativeThreadId,
  ]);
  const lifetime = useRef({ key, generation: 0 });
  if (lifetime.current.key !== key)
    lifetime.current = {
      key,
      generation: lifetime.current.generation + 1,
    };
  const generation = lifetime.current.generation;
  const mounted = useRef(true);
  const [view, setView] = useState<ReadView>(() => {
    if (queryScope && !queryScope.signal.aborted && input.instanceId) {
      const cached = queryScope.getData<CachedSceneBundle>(catalogCacheKey);
      if (
        cached &&
        cached.nativeThreadId === input.nativeThreadId &&
        cached.instance.id === input.instanceId &&
        cached.instance.organizationId === input.organizationId &&
        cached.instance.workspaceId === input.workspaceId &&
        cached.instance.ownerId === input.viewerId &&
        !cached.instance.archivedAt
      ) {
        return {
          key,
          fetchedAt: cached.fetchedAt,
          loading: false,
          instance: cached.instance,
          details: cached.details,
          profile: cached.details.profile,
          catalog: cached.catalog,
        };
      }
    }
    return { key, loading: false };
  });
  const [selection, setSelection] = useState<{
    key: string;
    loading: boolean;
    value?: SceneSelection;
    error?: string;
  }>({ key, loading: false });
  const [, changed] = useState(0);
  const directoryRead = useRef<AbortController | null>(null);
  const detailRead = useRef<AbortController | null>(null);
  const sourceRead = useRef<AbortController | null>(null);
  const write = useRef<AbortController | null>(null);
  const legacyPending = useRef(new Map<string, Mutation>());
  const legacyUnresolved = useRef(new Map<string, UnresolvedWrite>());
  const nativeWrites = input.ownerSignal
    ? writesFor(input.ownerSignal)
    : undefined;
  const pending = nativeWrites?.pending ?? legacyPending.current;
  const unresolved = nativeWrites?.unresolved ?? legacyUnresolved.current;
  const activation = nativeWrites?.activation;
  const pendingActivation = activation?.get(key);
  const ownerScope = `${input.scopeId}/${input.workspaceId}/${input.viewerId}`;
  const lastOwner = useRef(ownerScope);
  if (lastOwner.current !== ownerScope) {
    lastOwner.current = ownerScope;
    for (const [previousKey, operation] of legacyPending.current)
      if (operation.busy || operation.uncertain)
        legacyUnresolved.current.set(
          previousKey,
          unresolvedIdentity(operation),
        );
    legacyPending.current.clear();
    // Memory-only technical identities survive a return to this exact scope.
    // Private previews never do. A whole-page reload has no persistence promise.
  }
  const current = () =>
    mounted.current &&
    !input.signal?.aborted &&
    lifetime.current.key === key &&
    lifetime.current.generation === generation;
  const available = Boolean(
    input.organizationId &&
    input.workspaceId &&
    input.viewerId &&
    input.instanceId,
  );
  const instancePath = encodeURIComponent(input.instanceId ?? '');
  const base = `/api/v1/employee-instances/${instancePath}`;
  const workflows = input.nativeThreadId
    ? `/api/v1/d-entry/panels/${instancePath}/capabilities/workflows`
    : `${base}/scene-skills`;
  const params = () =>
    new URLSearchParams({
      workspaceId: input.workspaceId ?? '',
      ...(input.nativeThreadId && { threadId: input.nativeThreadId }),
    });
  const query = params().toString();
  const scopedUrl = (suffix = '', queryParams = params()) =>
    `${workflows}${suffix}?${queryParams}`;
  const visible: ReadView = view.key === key ? view : { key, loading: false };
  const detail: typeof selection =
    selection.key === key ? selection : { key, loading: false };
  const mutation = pending.get(key);
  const canMaintain =
    visible.catalog?.personal === true &&
    visible.profile?.canMaintainPersonal === true &&
    visible.instance?.archivedAt === null;

  function store(next: Mutation) {
    pending.set(key, next);
    if (current()) changed((value) => value + 1);
  }
  useEffect(() => {
    mounted.current = true;
    setView((previous) =>
      previous.key === key ? previous : { key, loading: false },
    );
    setSelection((previous) =>
      previous.key === key ? previous : { key, loading: false },
    );
    return () => {
      mounted.current = false;
      directoryRead.current?.abort();
      detailRead.current?.abort();
      sourceRead.current?.abort();
      write.current?.abort();
      const unfinished = pending.get(key);
      if (!input.ownerSignal?.aborted && unfinished?.busy)
        pending.set(key, {
          ...unfinished,
          busy: false,
          uncertain: true,
        });
      directoryRead.current = null;
      detailRead.current = null;
      sourceRead.current = null;
      write.current = null;
    };
  }, [key, pending, input.ownerSignal]);

  // Clear private scene catalog & detail state at 0ms when cross-module scope
  // denial or login revocation aborts the WorkbenchQueryScope.
  useEffect(() => {
    if (!queryScope) return;
    const onScopeAborted = () => {
      directoryRead.current?.abort();
      detailRead.current?.abort();
      sourceRead.current?.abort();
      detailLru?.clear();
      setSelection({ key, loading: false });
      setView({ key, loading: false, error: '当前会话已无权访问工作场景。' });
    };
    if (queryScope.signal.aborted) {
      onScopeAborted();
      return;
    }
    queryScope.signal.addEventListener('abort', onScopeAborted, { once: true });
    return () => {
      queryScope.signal.removeEventListener('abort', onScopeAborted);
    };
  }, [queryScope, key, detailLru]);

  function revoked(cause: unknown, instanceReadDenied = false) {
    if (
      cause instanceof SceneSourceHttpError &&
      ([401, 403, 404].includes(cause.status) ||
        cause.code === 'EMPLOYEE_INSTANCE_ARCHIVED')
    ) {
      if (cause.status === 401 && current()) input.onAuthenticationRequired?.();
      directoryRead.current?.abort();
      detailRead.current?.abort();
      sourceRead.current?.abort();
      if (queryScope && !queryScope.signal.aborted) {
        void queryScope.evict(catalogCacheKey).catch(() => {});
        detailLru?.clear();
      }
      setSelection({ key, loading: false });
      setView({
        key,
        loading: false,
        error: cause.message,
        instanceReadDenied,
      });
      const operation = pending.get(key);
      if (operation?.uncertain)
        unresolved.set(key, unresolvedIdentity(operation));
      pending.delete(key);
      changed((value) => value + 1);
      return true;
    }
    return false;
  }
  function validateInstance(instance: EmployeeInstance) {
    if (
      instance.id !== input.instanceId ||
      instance.organizationId !== input.organizationId ||
      instance.workspaceId !== input.workspaceId ||
      instance.ownerId !== input.viewerId
    )
      throw Error('target_changed');
    if (instance.archivedAt)
      throw new SceneSourceHttpError(409, 'EMPLOYEE_INSTANCE_ARCHIVED');
  }
  async function load(fresh = false) {
    if (!available) return;
    let backgroundRevalidate = false;
    if (
      !fresh &&
      queryScope &&
      !queryScope.signal.aborted &&
      !unresolved.has(key)
    ) {
      const cached = queryScope.getData<CachedSceneBundle>(catalogCacheKey);
      if (
        cached &&
        cached.nativeThreadId === input.nativeThreadId &&
        cached.instance.id === input.instanceId &&
        cached.instance.organizationId === input.organizationId &&
        cached.instance.workspaceId === input.workspaceId &&
        cached.instance.ownerId === input.viewerId &&
        !cached.instance.archivedAt
      ) {
        setView({
          key,
          fetchedAt: cached.fetchedAt,
          loading: false,
          instance: cached.instance,
          details: cached.details,
          profile: cached.details.profile,
          catalog: cached.catalog,
        });
        if (Date.now() - cached.fetchedAt < SCENE_CATALOG_STALE_MS) return;
        backgroundRevalidate = true;
      }
    }
    directoryRead.current?.abort();
    const controller = new AbortController();
    directoryRead.current = controller;
    if (!backgroundRevalidate) {
      setView((previous) => ({
        ...(!fresh && previous.key === key ? previous : { key }),
        loading: true,
        error: undefined,
      }));
    }
    try {
      const read = async (url: string) => {
        try {
          return await sceneJson(url, input.headers, {
            signal: input.signal
              ? AbortSignal.any([controller.signal, input.signal])
              : controller.signal,
          });
        } catch (cause) {
          if (current() && !controller.signal.aborted) revoked(cause);
          throw cause;
        }
      };
      const asRecord = (value: unknown) =>
        value && typeof value === 'object'
          ? (value as Record<string, unknown>)
          : {};
      let rawDetails: unknown;
      let rawInstance: unknown;
      let catalogRead: PromiseSettledResult<unknown>;
      if (input.nativeThreadId) {
        const result = asRecord(await read(scopedUrl()));
        rawDetails = result.details;
        rawInstance = result.instance;
        catalogRead = { status: 'fulfilled', value: result.catalog };
      } else {
        const [detailsRead, instanceRead, legacyCatalogRead] =
          await Promise.allSettled([
            read(`${base}/content?${query}`),
            read(`${base}?${query}`),
            read(scopedUrl()),
          ]);
        if (detailsRead.status === 'rejected') throw detailsRead.reason;
        if (instanceRead.status === 'rejected') throw instanceRead.reason;
        rawDetails = detailsRead.value;
        rawInstance = asRecord(instanceRead.value).instance;
        catalogRead = legacyCatalogRead;
      }
      if (!current() || controller.signal.aborted) return;
      const details = EmployeeDetailsSchema.parse(rawDetails);
      const instance = EmployeeInstanceSchema.parse(rawInstance);
      validateInstance(instance);
      if (
        details.profile.instanceId !== instance.id ||
        details.profile.revision !== instance.revision ||
        details.profile.kind !== instance.kind ||
        JSON.stringify(details.profile.source) !==
          JSON.stringify(instance.source)
      )
        throw Error('target_changed');
      // A failed scene directory does not discard separately authorized persona
      // and memory entry data. Any ACL/archive failure above cleared it already.
      setView({
        key,
        loading: false,
        instance,
        details,
        profile: details.profile,
      });
      if (catalogRead.status === 'rejected') throw catalogRead.reason;
      const rawCatalog = catalogRead.value;
      const personal = PersonalSceneSkillCatalogSchema.safeParse(rawCatalog);
      const catalog: SceneCatalog = personal.success
        ? { personal: true, value: personal.data }
        : {
            personal: false,
            value: EmployeeSceneSkillCatalogSchema.parse(rawCatalog),
          };
      if (catalog.value.instanceId !== instance.id)
        throw Error('target_changed');
      if (current() && !controller.signal.aborted) {
        // Authorization loss redacts the original preview. A deliberate,
        // verified directory refresh allows a new action using today's CAS.
        // It does not report a result for the old request or replay it.
        if (input.nativeThreadId && fresh) unresolved.delete(key);
        const fetchedAt = Date.now();
        if (queryScope && !queryScope.signal.aborted) {
          void queryScope
            .setData<CachedSceneBundle>(catalogCacheKey, {
              nativeThreadId: input.nativeThreadId,
              fetchedAt,
              instance,
              details,
              catalog,
            })
            .catch(() => {});
        }
        setView({
          key,
          fetchedAt,
          loading: false,
          instance,
          details,
          profile: details.profile,
          catalog,
        });
      }
    } catch (cause) {
      if (current() && !controller.signal.aborted && !revoked(cause))
        setView((previous) => ({
          ...(previous.key === key ? previous : { key }),
          loading: false,
          error: '工作场景读取失败，请重试。',
        }));
    }
  }
  async function inspect(entry: SceneCatalog['value']['skills'][number]) {
    if (!visible.profile || !visible.instance) return;
    const personal = 'sceneId' in entry;
    const detailCacheKey = personal
      ? `scene-detail:personal:${entry.sceneId}:${entry.contentRef ?? entry.revision}`
      : `scene-detail:published:${JSON.stringify(entry.pin)}`;
    if (queryScope && !queryScope.signal.aborted) {
      const cachedDetail = queryScope.getData<SceneSelection>(detailCacheKey);
      if (cachedDetail) {
        detailLru?.touch(detailCacheKey);
        setSelection({ key, loading: false, value: cachedDetail });
        return;
      }
    }
    detailRead.current?.abort();
    const controller = new AbortController();
    detailRead.current = controller;
    setSelection({ key, loading: true });
    try {
      const detailParams = params();
      if (personal) detailParams.set('sceneId', entry.sceneId);
      else
        for (const [name, value] of Object.entries(entry.pin))
          detailParams.set(name, value);
      const raw = await sceneJson(scopedUrl('', detailParams), input.headers, {
        signal: input.signal
          ? AbortSignal.any([controller.signal, input.signal])
          : controller.signal,
      });
      const value: SceneSelection = personal
        ? { personal: true, value: PersonalSceneSkillSchema.parse(raw) }
        : {
            personal: false,
            value: EmployeePublishedSceneSkillSchema.parse(raw),
          };
      if (
        sceneSelectionId(value) !==
          (personal ? entry.sceneId : entry.pin.sceneId) ||
        (value.personal &&
          personal &&
          entry.contentRef &&
          value.value.contentRef !== entry.contentRef) ||
        (!value.personal &&
          !personal &&
          JSON.stringify(value.value.pin) !== JSON.stringify(entry.pin))
      )
        throw Error('target_changed');
      if (current() && !controller.signal.aborted) {
        if (queryScope && !queryScope.signal.aborted) {
          void queryScope.setData(detailCacheKey, value).catch(() => {});
          detailLru?.touch(detailCacheKey);
        }
        setSelection({ key, loading: false, value });
      }
    } catch (cause) {
      if (current() && !controller.signal.aborted && !revoked(cause))
        setSelection({
          key,
          loading: false,
          error:
            cause instanceof SceneSourceHttpError
              ? cause.message
              : '工作场景读取失败，请重试。',
        });
    }
  }
  async function requireCurrentSelection(scene: SceneSelection) {
    if (!current()) throw Error('当前会话已切换，请重新打开工作场景。');
    const query = params();
    if (scene.personal) query.set('sceneId', scene.value.sceneId);
    else
      for (const [name, value] of Object.entries(scene.value.pin))
        query.set(name, value);
    try {
      const raw = await sceneJson(scopedUrl('', query), input.headers, {
        signal: input.signal,
      });
      const exact = scene.personal
        ? PersonalSceneSkillSchema.parse(raw)
        : EmployeePublishedSceneSkillSchema.parse(raw);
      if (
        !current() ||
        exact.bundleChecksum !== scene.value.bundleChecksum ||
        JSON.stringify(exact) !== JSON.stringify(scene.value)
      )
        throw Error('工作场景版本或状态已变化，请重新打开。');
    } catch (error) {
      if (current() && revoked(error))
        throw Error('当前会话已无权使用这个工作场景。');
      throw error;
    }
  }
  function clearSelection() {
    detailRead.current?.abort();
    setSelection({ key, loading: false });
  }
  function cancelPreview() {
    sourceRead.current?.abort();
    sourceRead.current = null;
  }
  async function preview(
    target: PersonalScenePreviewRequest['target'],
    source: PersonalScenePreviewRequest['source'],
    file?: File,
  ) {
    if (
      !canMaintain ||
      !current() ||
      mutation?.busy ||
      mutation?.uncertain ||
      activation?.has(key) ||
      unresolved.has(key)
    )
      return;
    cancelPreview();
    const controller = new AbortController();
    sourceRead.current = controller;
    const request = PersonalScenePreviewRequestSchema.parse({
      workspaceId: input.workspaceId,
      target,
      source,
    });
    let body: BodyInit;
    const headers: Record<string, string> = {};
    if (source.kind === 'zip') {
      if (!file || file.name !== source.fileName) return;
      const form = new FormData();
      form.append(
        'input',
        JSON.stringify({ workspaceId: request.workspaceId, target }),
      );
      form.append('file', file);
      body = form;
    } else {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(request);
    }
    try {
      const result = PersonalScenePreviewResponseSchema.parse(
        await sceneJson(scopedUrl('/preview'), input.headers, {
          method: 'POST',
          headers,
          body,
          signal: input.signal
            ? AbortSignal.any([controller.signal, input.signal])
            : controller.signal,
        }),
      );
      if (
        result.instanceId !== input.instanceId ||
        result.operation !== target.operation ||
        result.source.kind !== request.source.kind ||
        (result.source.kind === 'github' &&
          request.source.kind === 'github' &&
          result.source.requestedUrl !== request.source.url) ||
        (result.source.kind === 'zip' &&
          request.source.kind === 'zip' &&
          result.source.fileName !== request.source.fileName) ||
        (target.operation === 'update' &&
          (result.target.sceneId !== target.sceneId ||
            result.target.expectedRevision !== target.expectedRevision ||
            result.target.expectedContentRef !== target.expectedContentRef))
      )
        throw Error('target_changed');
      if (current() && !controller.signal.aborted) return result;
    } catch (cause) {
      if (current() && !controller.signal.aborted) {
        revoked(cause);
        throw cause;
      }
    }
  }
  async function confirm(preview: PersonalScenePreviewResponse) {
    if (
      !canMaintain ||
      !current() ||
      write.current ||
      activation?.has(key) ||
      unresolved.has(key)
    )
      return;
    const previous = pending.get(key);
    if (
      previous?.uncertain &&
      (previous.kind !== 'confirm' ||
        previous.preview.previewId !== preview.previewId ||
        previous.preview.digest !== preview.digest)
    )
      return;
    const request =
      previous?.kind === 'confirm' &&
      previous.preview.previewId === preview.previewId
        ? previous.input
        : PersonalSceneConfirmRequestSchema.parse({
            workspaceId: input.workspaceId,
            requestId: crypto.randomUUID(),
            previewId: preview.previewId,
            digest: preview.digest,
          });
    const operation: Mutation = {
      kind: 'confirm',
      input: request,
      preview:
        previous?.kind === 'confirm' && previous.uncertain
          ? previous.preview
          : preview,
      busy: true,
      uncertain: previous?.uncertain,
    };
    store(operation);
    if (
      Date.parse(preview.expiresAt) <= Date.now() &&
      (!input.nativeThreadId || !previous?.uncertain)
    ) {
      store({
        ...operation,
        busy: false,
        error: previous?.uncertain
          ? undefined
          : sceneSourceError(
              new SceneSourceHttpError(
                422,
                'VALIDATION_FAILED',
                'preview_expired',
              ),
              preview.source.kind,
            ),
      });
      return;
    }
    const controller = new AbortController();
    write.current = controller;
    try {
      const { receipt } = PersonalSceneConfirmResponseSchema.parse(
        await sceneJson(scopedUrl('/confirm'), input.headers, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(request),
          signal: input.signal
            ? AbortSignal.any([controller.signal, input.signal])
            : controller.signal,
        }),
      );
      if (
        receipt.instanceId !== input.instanceId ||
        receipt.requestId !== request.requestId ||
        receipt.sceneId !== preview.target.sceneId ||
        receipt.operation !== preview.operation ||
        receipt.revision <= preview.target.expectedRevision ||
        JSON.stringify(receipt.source) !== JSON.stringify(preview.source)
      )
        throw Error('receipt_mismatch');
      employeeWorkflowChanged(input);
      if (queryScope && !queryScope.signal.aborted) {
        void queryScope.evict(catalogCacheKey).catch(() => {});
        detailLru?.clear();
      }
      if (current() && !controller.signal.aborted) {
        store({ ...operation, busy: false, uncertain: false, receipt });
        void load();
        return receipt;
      }
    } catch (cause) {
      if (current() && !controller.signal.aborted) {
        const known =
          cause instanceof SceneSourceHttpError && cause.status < 500;
        if (
          input.nativeThreadId &&
          cause instanceof SceneSourceHttpError &&
          cause.reason === 'preview_expired'
        ) {
          store({
            ...operation,
            busy: false,
            uncertain: false,
            error: sceneSourceError(cause, preview.source.kind),
          });
          return;
        }
        if (!revoked(cause)) {
          store({
            ...operation,
            busy: false,
            uncertain: previous?.uncertain || !known,
            error:
              known && !previous?.uncertain
                ? sceneSourceError(cause, preview.source.kind)
                : undefined,
          });
          // Read back current facts without manufacturing this request's receipt.
          if (!known) await load();
        }
      }
    } finally {
      if (write.current === controller) write.current = null;
    }
  }
  async function remove(scene: PersonalSceneSkill) {
    if (
      !canMaintain ||
      !current() ||
      write.current ||
      activation?.has(key) ||
      unresolved.has(key) ||
      !visible.catalog?.personal
    )
      return;
    const previous = pending.get(key);
    if (
      previous?.uncertain &&
      (previous.kind !== 'remove' ||
        previous.scene.sceneId !== scene.sceneId ||
        previous.scene.contentRef !== scene.contentRef)
    )
      return;
    const request =
      previous?.kind === 'remove' &&
      previous.scene.contentRef === scene.contentRef
        ? previous.input
        : PersonalSceneRemoveRequestSchema.parse({
            workspaceId: input.workspaceId,
            requestId: crypto.randomUUID(),
            expectedRevision: visible.catalog.value.revision,
            expectedContentRef: scene.contentRef,
          });
    const operation: Mutation = {
      kind: 'remove',
      input: request,
      scene,
      busy: true,
      uncertain: previous?.uncertain,
    };
    store(operation);
    const controller = new AbortController();
    write.current = controller;
    try {
      const { receipt } = PersonalSceneRemoveResponseSchema.parse(
        await sceneJson(
          scopedUrl(`/${encodeURIComponent(scene.sceneId)}`),
          input.headers,
          {
            method: 'DELETE',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(request),
            signal: input.signal
              ? AbortSignal.any([controller.signal, input.signal])
              : controller.signal,
          },
        ),
      );
      if (
        receipt.instanceId !== input.instanceId ||
        receipt.sceneId !== scene.sceneId ||
        receipt.requestId !== request.requestId ||
        receipt.revision <= request.expectedRevision
      )
        throw Error('receipt_mismatch');
      employeeWorkflowChanged(input);
      if (queryScope && !queryScope.signal.aborted) {
        void queryScope.evict(catalogCacheKey).catch(() => {});
        detailLru?.clear();
      }
      if (current() && !controller.signal.aborted) {
        store({ ...operation, busy: false, uncertain: false, receipt });
        clearSelection();
        void load();
        return receipt;
      }
    } catch (cause) {
      if (current() && !controller.signal.aborted) {
        const known =
          cause instanceof SceneSourceHttpError && cause.status < 500;
        if (!revoked(cause)) {
          store({
            ...operation,
            busy: false,
            uncertain: previous?.uncertain || !known,
            error: known && !previous?.uncertain ? cause.message : undefined,
          });
          if (!known) await load();
        }
      }
    } finally {
      if (write.current === controller) write.current = null;
    }
  }
  async function setEnabled(scene: PersonalSceneSkill, enabled: boolean) {
    if (
      !input.nativeThreadId ||
      !activation ||
      !canMaintain ||
      !current() ||
      write.current ||
      visible.catalog?.personal !== true ||
      unresolved.has(key) ||
      mutation?.uncertain
    )
      throw Error('工作场景状态已变化，请重新读取。');
    const previous = activation.get(key);
    if (
      previous?.key === key &&
      (previous.sceneId !== scene.sceneId ||
        previous.request.enabled !== enabled)
    )
      throw Error('请先核对上一次停用或启用的结果。');
    const request =
      previous?.key === key
        ? previous.request
        : PersonalSceneActivationRequestSchema.parse({
            workspaceId: input.workspaceId,
            requestId: crypto.randomUUID(),
            expectedRevision: visible.catalog.value.revision,
            expectedContentRef: scene.contentRef,
            enabled,
          });
    activation.set(key, { key, sceneId: scene.sceneId, request });
    changed((value) => value + 1);
    const controller = new AbortController();
    write.current = controller;
    try {
      const receipt = PersonalSceneActivationReceiptSchema.parse(
        await sceneJson(
          scopedUrl(`/${encodeURIComponent(scene.sceneId)}`),
          input.headers,
          {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(request),
            signal: input.signal
              ? AbortSignal.any([controller.signal, input.signal])
              : controller.signal,
          },
        ),
      );
      if (
        receipt.requestId !== request.requestId ||
        receipt.sceneId !== scene.sceneId ||
        receipt.instanceId !== input.instanceId ||
        receipt.enabled !== enabled ||
        receipt.revision <= request.expectedRevision
      )
        throw Error('回执暂无法确认，请重试同一次操作。');
      employeeWorkflowChanged(input);
      if (queryScope && !queryScope.signal.aborted) {
        void queryScope.evict(catalogCacheKey).catch(() => {});
        detailLru?.clear();
      }
      activation.delete(key);
      if (current() && !controller.signal.aborted) {
        clearSelection();
        await load(true);
        return true;
      }
    } catch (error) {
      if (current() && !controller.signal.aborted) revoked(error);
      // An explicit rejection before commit is settled. Reuse the same key
      // if transport or response decoding cannot establish the outcome.
      if (
        error instanceof SceneSourceHttpError &&
        error.status >= 400 &&
        error.status < 500 &&
        ![401, 403, 404].includes(error.status)
      )
        activation.delete(key);
      throw error;
    } finally {
      if (write.current === controller) write.current = null;
      if (current()) changed((value) => value + 1);
    }
    return false;
  }
  async function currentInstance() {
    try {
      const raw = await sceneJson(
        input.nativeThreadId ? scopedUrl() : `${base}?${query}`,
        input.headers,
        { signal: input.signal },
      );
      const instance = EmployeeInstanceSchema.parse(
        raw && typeof raw === 'object' && 'instance' in raw
          ? raw.instance
          : undefined,
      );
      validateInstance(instance);
      return current() ? instance : undefined;
    } catch (cause) {
      if (current()) {
        // A fresh Skill/Workflow start already read the same instance URL
        // used for history. A rejected GET must not cause an automatic replay.
        revoked(
          cause,
          !input.nativeThreadId &&
            cause instanceof SceneSourceHttpError &&
            [401, 403, 404].includes(cause.status),
        );
      }
      throw cause;
    }
  }
  function ensureLoaded() {
    if (visible.loading) return;
    if (
      visible.catalog &&
      visible.details &&
      !visible.error &&
      visible.fetchedAt !== undefined &&
      Date.now() - visible.fetchedAt < SCENE_CATALOG_STALE_MS
    )
      return;
    void load();
  }
  function denyAccess(status: number) {
    if ([401, 403, 404].includes(status))
      revoked(new SceneSourceHttpError(status, 'AUTHORIZATION_DENIED'));
  }
  return {
    key,
    available,
    profile: visible.profile,
    details: visible.details,
    instance: visible.instance,
    catalog: visible.catalog,
    loading: visible.loading,
    error: visible.error,
    instanceReadDenied: visible.instanceReadDenied,
    accessUnavailable: Boolean(visible.error && !visible.profile),
    needsAuthorityRead: Boolean(input.nativeThreadId && unresolved.has(key)),
    detail,
    canMaintain,
    mutation,
    uncertain:
      mutation?.uncertain === true ||
      unresolved.has(key) ||
      pendingActivation !== undefined,
    pendingActivation: pendingActivation
      ? {
          sceneId: pendingActivation.sceneId,
          enabled: pendingActivation.request.enabled,
        }
      : undefined,
    busy: mutation?.busy === true,
    load,
    ensureLoaded,
    denyAccess,
    inspect,
    clearSelection,
    preview,
    cancelPreview,
    confirm,
    remove,
    currentInstance,
    setEnabled: input.nativeThreadId ? setEnabled : undefined,
    requireCurrentSelection,
  };
}
export type EmployeeSceneCatalogController = ReturnType<
  typeof useEmployeeSceneCatalog
>;
