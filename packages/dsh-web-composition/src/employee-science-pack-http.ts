import {
  MATERIALS_SCIENCE_PACK_ID,
  type MeIndustryPackView,
  MeIndustryPacksResponseSchema,
  UpdateIndustryPackEmployeesResponseSchema,
  type IndustryPackId,
  type MeIndustryPacksResponse,
  type UpdateIndustryPackEmployeesResponse,
} from '@allrice/contracts';
import type { EmployeeWorkbenchQueryHub } from './employee-account-workbench';
import {
  vocationalRequestError,
  VocationalSkillRequestError,
  type VocationalSkillScope,
} from './employee-vocational-skills-http';

export const industryPackChangedEvent = 'allrice:industry-pack-changed';
export type ConfirmedIndustryPackChange = {
  scope: SciencePackWorkspaceScope;
  receipt: UpdateIndustryPackEmployeesResponse;
};
const industryPackChanges = new WeakMap<
  Event,
  { source?: object; confirmed?: ConfirmedIndustryPackChange }
>();

export type SciencePackClientScope = Readonly<{
  organizationId: string;
  workspaceId: string;
  personId: string;
  employeeInstanceId: string;
  loginSessionId?: string;
}>;

export type SciencePackWorkspaceScope = Omit<
  SciencePackClientScope,
  'employeeInstanceId'
>;

type IndustryPackReadObserver = (
  scope: SciencePackClientScope,
  packs: readonly MeIndustryPackView[] | undefined,
) => void;

const industryPackReadObservers = new Set<IndustryPackReadObserver>();

export function observeIndustryPackReads(observer: IndustryPackReadObserver) {
  industryPackReadObservers.add(observer);
  return () => industryPackReadObservers.delete(observer);
}

function publishIndustryPackRead(
  scope: SciencePackClientScope,
  packs?: readonly MeIndustryPackView[],
) {
  for (const observer of industryPackReadObservers) observer(scope, packs);
}

export type SciencePackScopeKey =
  `${string}:${string}:${string}:${string}:${string}`;

const CACHE_TTL_MS = 30_000;

interface CachedEntry {
  readonly scope: SciencePackScopeKey;
  readonly value: MeIndustryPacksResponse;
  readonly receivedAt: number;
}

const inflight = new Map<
  string | symbol | AbortSignal,
  {
    controller: AbortController;
    waiters: number;
    promise: Promise<MeIndustryPacksResponse>;
  }
>();
const cachedEntries = new Map<string, CachedEntry>();
const latestSeqByKey = new Map<string, number>();
let currentScope: SciencePackScopeKey | null = null;
let scopeEpoch = 0;
let writeEpoch = 0;
let requestSeq = 0;
let boundQueryHub: EmployeeWorkbenchQueryHub | null = null;

/** Bind industry-pack reads onto the document's WorkbenchQueryHub so cross-window
 * logout/login wipes and workspace revocations clear every pack cache at 0ms. */
export function bindSciencePackQueryHub(
  hub: EmployeeWorkbenchQueryHub | null,
): () => void {
  if (boundQueryHub !== hub) switchIndustryPackScope(null);
  boundQueryHub = hub;
  if (!hub) {
    switchIndustryPackScope(null);
    return () => undefined;
  }
  const signal = hub.document.signal;
  let stopAccess: (() => void) | undefined;
  const onIndustryPackChanged = () => {
    invalidateIndustryPackCache();
  };
  const onAbort = () => {
    stopAccess?.();
    stopAccess = undefined;
    if (typeof window !== 'undefined') {
      window.removeEventListener(
        industryPackChangedEvent,
        onIndustryPackChanged,
      );
    }
    if (boundQueryHub === hub) {
      boundQueryHub = null;
      switchIndustryPackScope(null);
    }
  };
  if (signal.aborted) {
    onAbort();
    return () => undefined;
  }
  stopAccess = hub.document.subscribeAccess(() => {
    if (boundQueryHub !== hub) return;
    if (hub.document.isDenied({})) {
      switchIndustryPackScope(null);
      return;
    }
    if (!currentScope) return;
    const [, workspaceId, , , employeeInstanceId] = currentScope.split(':');
    if (hub.document.isDenied({ workspaceId, employeeInstanceId })) {
      switchIndustryPackScope(null);
    }
  });
  if (typeof window !== 'undefined') {
    window.addEventListener(industryPackChangedEvent, onIndustryPackChanged, {
      signal,
    });
  }
  signal.addEventListener('abort', onAbort, { once: true });
  return () => {
    signal.removeEventListener('abort', onAbort);
    stopAccess?.();
    stopAccess = undefined;
    if (typeof window !== 'undefined') {
      window.removeEventListener(
        industryPackChangedEvent,
        onIndustryPackChanged,
      );
    }
    if (boundQueryHub === hub) {
      boundQueryHub = null;
      switchIndustryPackScope(null);
    }
  };
}

function openIndustryPackQueryScope(scope: SciencePackClientScope) {
  const hub = boundQueryHub;
  if (!hub || hub.document.signal.aborted) return undefined;
  const identity = hub.document.identity;
  if (
    identity.organizationId.toLowerCase() !==
      scope.organizationId.toLowerCase() ||
    identity.personId.toLowerCase() !== scope.personId.toLowerCase()
  ) {
    return undefined;
  }
  try {
    return hub.openWorkspaceScope(scope.workspaceId, 'industry-packs');
  } catch {
    return undefined;
  }
}

export function sciencePackScopeKey(
  scope: SciencePackClientScope,
): SciencePackScopeKey {
  return `${scope.organizationId.toLowerCase()}:${scope.workspaceId.toLowerCase()}:${scope.personId.toLowerCase()}:${scope.loginSessionId ?? ''}:${scope.employeeInstanceId.toLowerCase()}`;
}

export function switchIndustryPackScope(nextScope: SciencePackScopeKey | null) {
  if (currentScope === nextScope && nextScope !== null) return;
  currentScope = nextScope;
  scopeEpoch += 1;
  writeEpoch += 1;
  for (const entry of inflight.values()) entry.controller.abort();
  inflight.clear();
  cachedEntries.clear();
  latestSeqByKey.clear();
}

export function invalidateIndustryPackCache() {
  scopeEpoch += 1;
  writeEpoch += 1;
  for (const entry of inflight.values()) entry.controller.abort();
  inflight.clear();
  cachedEntries.clear();
  latestSeqByKey.clear();
  if (boundQueryHub && !boundQueryHub.document.signal.aborted) {
    boundQueryHub.document.evictModule('industry-packs');
  }
}

export function evictIndustryPacksForScope(scope: SciencePackClientScope) {
  if (currentScope === sciencePackScopeKey(scope))
    switchIndustryPackScope(null);
  const queryScope = openIndustryPackQueryScope(scope);
  if (queryScope && !queryScope.signal.aborted)
    void queryScope.evict('industry-packs').catch(() => {});
}

export function peekCachedIndustryPacks(
  scope: SciencePackClientScope,
  allowStale = false,
): MeIndustryPacksResponse | undefined {
  if (
    boundQueryHub &&
    (boundQueryHub.document.signal.aborted ||
      boundQueryHub.document.isDenied({
        workspaceId: scope.workspaceId,
        employeeInstanceId: scope.employeeInstanceId,
      }))
  ) {
    return undefined;
  }
  const key = sciencePackScopeKey(scope);
  if (currentScope !== key) return undefined;
  const entry = cachedEntries.get(key);
  if (entry && (allowStale || Date.now() - entry.receivedAt < CACHE_TTL_MS))
    return entry.value;
  const queryScope = openIndustryPackQueryScope(scope);
  if (queryScope && !queryScope.signal.aborted) {
    const cached = queryScope.getData<CachedEntry>('industry-packs');
    if (
      cached &&
      cached.scope === key &&
      (allowStale || Date.now() - cached.receivedAt < CACHE_TTL_MS)
    ) {
      return cached.value;
    }
  }
  return undefined;
}

export function sciencePackHeaders(scope: SciencePackWorkspaceScope) {
  return {
    'x-allrice-organization-id': scope.organizationId,
    'x-allrice-workspace-id': scope.workspaceId,
    'x-allrice-expected-organization-id': scope.organizationId,
    'x-allrice-expected-workspace-id': scope.workspaceId,
    'x-allrice-expected-viewer-id': scope.personId,
    ...(scope.loginSessionId && {
      'x-allrice-expected-session-id': scope.loginSessionId,
    }),
  };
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

function recordScopeAccessLoss(
  scope: SciencePackWorkspaceScope & { employeeInstanceId?: string },
  response: Response,
) {
  const hub = boundQueryHub;
  if (!hub || hub.document.signal.aborted) return;
  const loss = response.headers.get('x-allrice-panel-access-loss');
  if (loss === 'login' || response.status === 401) {
    hub.document.denyScope('login');
  } else if (loss === 'workspace') {
    hub.document.denyScope('workspace', { workspaceId: scope.workspaceId });
  } else if (loss === 'employee' && scope.employeeInstanceId) {
    hub.document.denyScope('employee', {
      workspaceId: scope.workspaceId,
      employeeInstanceId: scope.employeeInstanceId,
    });
  } else if (
    scope.employeeInstanceId &&
    (response.status === 403 || response.status === 404)
  ) {
    const queryScope = openIndustryPackQueryScope({
      ...scope,
      employeeInstanceId: scope.employeeInstanceId,
    });
    if (queryScope && !queryScope.signal.aborted) {
      void queryScope.evict('industry-packs').catch(() => {});
    }
  }
}

export function findEnabledSciencePack(
  packs: readonly MeIndustryPackView[],
  employeeInstanceId: string,
): MeIndustryPackView | undefined {
  const pack = packs.find((item) => item.packId === MATERIALS_SCIENCE_PACK_ID);
  if (!pack) return undefined;
  const employee = pack.employees.find(
    (entry) =>
      entry.instanceId.toLowerCase() === employeeInstanceId.toLowerCase(),
  );
  return employee?.enabled ? pack : undefined;
}

/** The endpoint returns the workspace pack directory and employee matrix. */
export async function readIndustryPackCatalog(
  scope: SciencePackWorkspaceScope & { employeeInstanceId?: string },
  signal: AbortSignal,
  assertCurrent = () => signal.throwIfAborted(),
  publish = true,
): Promise<MeIndustryPacksResponse> {
  assertCurrent();
  const query = new URLSearchParams({ workspaceId: scope.workspaceId });
  const response = await fetch(`/api/v1/me/industry-packs?${query}`, {
    cache: 'no-store',
    credentials: 'same-origin',
    headers: sciencePackHeaders(scope),
    signal,
  });
  assertCurrent();
  if (
    [401, 403, 404].includes(response.status) ||
    response.headers.get('x-allrice-panel-access-loss') !== null
  ) {
    recordScopeAccessLoss(scope, response);
    if (publish && scope.employeeInstanceId)
      publishIndustryPackRead({
        ...scope,
        employeeInstanceId: scope.employeeInstanceId,
      });
    throw vocationalRequestError(response);
  }
  if (!response.ok) throw vocationalRequestError(response);
  const parsed = MeIndustryPacksResponseSchema.parse(await response.json());
  assertCurrent();
  if (
    parsed.organizationId !== scope.organizationId.toLowerCase() ||
    parsed.workspaceId !== scope.workspaceId.toLowerCase() ||
    parsed.viewerId !== scope.personId.toLowerCase()
  ) {
    boundQueryHub?.document.denyScope('workspace', {
      workspaceId: scope.workspaceId,
    });
    throw new VocationalSkillRequestError(403, 'workspace');
  }
  if (publish && scope.employeeInstanceId)
    publishIndustryPackRead(
      { ...scope, employeeInstanceId: scope.employeeInstanceId },
      parsed.packs,
    );
  return parsed;
}

/** The vocational panel owns its scope and in-flight reads. */
export async function readVocationalIndustryPacks(
  scope: SciencePackClientScope,
  signal: AbortSignal,
): Promise<readonly MeIndustryPackView[]> {
  const mentionWorkspace = sciencePackScopeKey({
    ...scope,
    employeeInstanceId: '',
  });
  try {
    const { packs } = await readIndustryPackCatalog(
      scope,
      signal,
      undefined,
      false,
    );
    signal.throwIfAborted();
    const queryScope = openIndustryPackQueryScope(scope);
    const mirrored = queryScope?.signal.aborted
      ? undefined
      : queryScope?.getData<CachedEntry>('industry-packs');
    const current = currentScope ? cachedEntries.get(currentScope) : undefined;
    const retired = (key: SciencePackScopeKey | null | undefined) =>
      key?.startsWith(mentionWorkspace) === true &&
      !findEnabledSciencePack(packs, key.slice(mentionWorkspace.length));
    if (
      (inflight.size > 0 && retired(currentScope)) ||
      [current, mirrored].some(
        (entry) =>
          entry &&
          retired(entry.scope) &&
          findEnabledSciencePack(
            entry.value.packs,
            entry.scope.slice(mentionWorkspace.length),
          ),
      )
    )
      invalidateIndustryPackCache();
    return packs;
  } catch (error) {
    if (
      currentScope?.startsWith(mentionWorkspace) &&
      error instanceof VocationalSkillRequestError &&
      ([401, 403, 404].includes(error.status) || error.panelAccessLoss)
    )
      invalidateIndustryPackCache();
    throw error;
  }
}

/**
 * Scope-isolated cached read with in-flight deduplication and immediate
 * invalidation on account/employee switch or 401/403/404 access loss (D3).
 */
export async function readScopedIndustryPacks(
  scope: SciencePackClientScope,
  signal: AbortSignal,
  options?: {
    bypassCache?: boolean;
    authorizationAttempt?: AbortSignal;
  },
): Promise<MeIndustryPacksResponse> {
  signal.throwIfAborted();
  const key = sciencePackScopeKey(scope);
  if (currentScope !== key) switchIndustryPackScope(key);

  if (!options?.bypassCache) {
    const fresh = peekCachedIndustryPacks(scope);
    if (fresh) return fresh;
  }

  const capturedEpoch = scopeEpoch;
  const capturedWriteEpoch = writeEpoch;
  // A fresh authority read never joins a view's older GET. Native DSH
  // passes one signal to every reference serializer within a send attempt.
  const requestKey = options?.bypassCache
    ? (options.authorizationAttempt ?? Symbol())
    : key;
  let pending = inflight.get(requestKey);
  if (pending?.controller.signal.aborted) {
    inflight.delete(requestKey);
    pending = undefined;
  }
  if (!pending) {
    const seq = ++requestSeq;
    latestSeqByKey.set(key, seq);
    const controller = new AbortController();
    const entry = {
      controller,
      waiters: 0,
      promise: (async () => {
        const assertCurrent = () => {
          if (
            capturedEpoch !== scopeEpoch ||
            capturedWriteEpoch !== writeEpoch ||
            currentScope !== key ||
            controller.signal.aborted
          )
            throw new DOMException('Scope stale', 'AbortError');
        };
        const parsed = await readIndustryPackCatalog(
          scope,
          controller.signal,
          assertCurrent,
        ).catch((error: unknown) => {
          if (
            currentScope === key &&
            error instanceof VocationalSkillRequestError &&
            ([401, 403, 404].includes(error.status) || error.panelAccessLoss)
          )
            switchIndustryPackScope(null);
          throw error;
        });
        assertCurrent();
        // Withdrawal takes precedence over request order, even if a later
        // request already registered its sequence and is still in flight.
        if (!findEnabledSciencePack(parsed.packs, scope.employeeInstanceId)) {
          writeEpoch += 1;
          for (const pending of inflight.values()) {
            if (pending.controller !== controller) pending.controller.abort();
          }
          latestSeqByKey.set(key, seq);
        }
        if (latestSeqByKey.get(key) === seq) {
          const cached: CachedEntry = {
            scope: key,
            value: parsed,
            receivedAt: Date.now(),
          };
          cachedEntries.set(key, cached);
          const queryScope = openIndustryPackQueryScope(scope);
          if (queryScope && !queryScope.signal.aborted) {
            void queryScope.setData('industry-packs', cached).catch(() => {});
          }
        }
        return parsed;
      })().finally(() => {
        if (inflight.get(requestKey) === entry) inflight.delete(requestKey);
      }),
    };
    inflight.set(requestKey, entry);
    pending = entry;
  }

  pending.waiters += 1;
  let released = false;
  const releaseWaiter = (abortReason?: unknown) => {
    if (released || !pending) return;
    released = true;
    pending.waiters = Math.max(0, pending.waiters - 1);
    if (pending.waiters === 0 && abortReason !== undefined) {
      if (inflight.get(requestKey) === pending) inflight.delete(requestKey);
      pending.controller.abort(abortReason);
    }
  };
  const onCallerAbort = () =>
    releaseWaiter(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  signal.addEventListener('abort', onCallerAbort, { once: true });
  try {
    return await waitWithAbort(pending.promise, signal);
  } finally {
    signal.removeEventListener('abort', onCallerAbort);
    releaseWaiter();
  }
}

export async function updateMeIndustryPackEmployees(
  scope: VocationalSkillScope,
  packId: IndustryPackId,
  input: {
    employeeIds: readonly string[];
    enabled: boolean;
    expectedRevision?: number;
  },
  signal: AbortSignal,
  confirmation?: {
    source: object;
    apply(result: UpdateIndustryPackEmployeesResponse): boolean;
  },
): Promise<UpdateIndustryPackEmployeesResponse> {
  signal.throwIfAborted();
  // Bump writeEpoch immediately so any in-flight slow GET started before this
  // write cannot repopulate stale state into the cache (P0-2).
  writeEpoch += 1;
  const response = await fetch(
    `/api/v1/me/industry-packs/${encodeURIComponent(packId)}/employees`,
    {
      method: 'PUT',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: {
        ...sciencePackHeaders(scope),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        workspaceId: scope.workspaceId,
        employeeIds: [...input.employeeIds],
        enabled: input.enabled,
        ...(input.expectedRevision !== undefined && {
          expectedRevision: input.expectedRevision,
        }),
      }),
      signal,
    },
  );
  if (
    response.status === 401 ||
    response.status === 403 ||
    response.status === 404 ||
    response.headers.get('x-allrice-panel-access-loss') !== null
  ) {
    recordScopeAccessLoss(scope, response);
    switchIndustryPackScope(null);
    publishIndustryPackRead(scope);
    throw vocationalRequestError(response);
  }
  if (response.status === 409) {
    invalidateIndustryPackCache();
    publishIndustryPackRead(scope);
  }
  if (!response.ok) throw vocationalRequestError(response);
  const parsed = UpdateIndustryPackEmployeesResponseSchema.parse(
    await response.json(),
  );
  if (
    parsed.organizationId !== scope.organizationId.toLowerCase() ||
    parsed.workspaceId !== scope.workspaceId.toLowerCase() ||
    parsed.viewerId !== scope.personId.toLowerCase()
  ) {
    boundQueryHub?.document.denyScope('workspace', {
      workspaceId: scope.workspaceId,
    });
    switchIndustryPackScope(null);
    throw new VocationalSkillRequestError(403, 'workspace');
  }
  invalidateIndustryPackCache();
  let source: object | undefined;
  try {
    if (confirmation?.apply(parsed)) source = confirmation.source;
  } finally {
    notifyIndustryPackChanged(
      {
        organizationId: scope.organizationId,
        workspaceId: scope.workspaceId,
        personId: scope.personId,
        packId,
      },
      source,
      { scope, receipt: parsed },
    );
  }
  return parsed;
}

export function notifyIndustryPackChanged(
  detail: {
    organizationId: string;
    workspaceId: string;
    personId: string;
    packId: IndustryPackId;
  },
  source?: object,
  confirmed?: ConfirmedIndustryPackChange,
) {
  if (typeof window === 'undefined') return;
  const event = new CustomEvent(industryPackChangedEvent, { detail });
  industryPackChanges.set(event, { source, confirmed });
  try {
    window.dispatchEvent(event);
  } finally {
    industryPackChanges.delete(event);
  }
}

export function subscribeIndustryPackChanges(
  listener: (source?: object, confirmed?: ConfirmedIndustryPackChange) => void,
  signal?: AbortSignal,
) {
  if (typeof window === 'undefined') return () => undefined;
  const handler = (event: Event) => {
    const change = industryPackChanges.get(event);
    listener(change?.source, change?.confirmed);
  };
  window.addEventListener(industryPackChangedEvent, handler, { signal });
  return () => window.removeEventListener(industryPackChangedEvent, handler);
}
