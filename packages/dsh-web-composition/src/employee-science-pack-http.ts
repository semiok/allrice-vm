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

export type SciencePackClientScope = Readonly<{
  organizationId: string;
  workspaceId: string;
  personId: string;
  employeeInstanceId: string;
  loginSessionId?: string;
}>;

export type SciencePackScopeKey =
  `${string}:${string}:${string}:${string}:${string}`;

const CACHE_TTL_MS = 30_000;

interface CachedEntry {
  readonly scope: SciencePackScopeKey;
  readonly value: MeIndustryPacksResponse;
  readonly receivedAt: number;
}

const inflight = new Map<
  string,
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
    if (boundQueryHub === hub) boundQueryHub = null;
    switchIndustryPackScope(null);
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
    for (const key of new Set([...cachedEntries.keys(), ...inflight.keys()])) {
      const [, workspaceId, , , employeeInstanceId] = key.split(':');
      if (hub.document.isDenied({ workspaceId, employeeInstanceId })) {
        cachedEntries.delete(key);
        const pending = inflight.get(key);
        inflight.delete(key);
        pending?.controller.abort();
      }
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

export function sciencePackHeaders(scope: SciencePackClientScope) {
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
  scope: SciencePackClientScope,
  response: Response,
) {
  const hub = boundQueryHub;
  if (!hub || hub.document.signal.aborted) return;
  const loss = response.headers.get('x-allrice-panel-access-loss');
  if (loss === 'login' || response.status === 401) {
    hub.document.denyScope('login');
  } else if (loss === 'workspace') {
    hub.document.denyScope('workspace', { workspaceId: scope.workspaceId });
  } else if (loss === 'employee') {
    hub.document.denyScope('employee', {
      workspaceId: scope.workspaceId,
      employeeInstanceId: scope.employeeInstanceId,
    });
  } else if (response.status === 403 || response.status === 404) {
    const queryScope = openIndustryPackQueryScope(scope);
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

/**
 * Scope-isolated cached read with in-flight deduplication and immediate
 * invalidation on account/employee switch or 401/403/404 access loss (D3).
 */
export async function readScopedIndustryPacks(
  scope: SciencePackClientScope,
  signal: AbortSignal,
  options?: { bypassCache?: boolean },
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
  // A force read is an authorization fence for sends and explicit refreshes.
  // A GET started earlier may have captured a superseded grant at the server.
  let pending = inflight.get(key);
  if (options?.bypassCache && pending) {
    inflight.delete(key);
    pending.controller.abort();
    pending = undefined;
  }
  if (pending?.controller.signal.aborted) {
    inflight.delete(key);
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
        const query = new URLSearchParams({ workspaceId: scope.workspaceId });
        const response = await fetch(`/api/v1/me/industry-packs?${query}`, {
          cache: 'no-store',
          credentials: 'same-origin',
          headers: sciencePackHeaders(scope),
          signal: controller.signal,
        });
        if (
          capturedEpoch !== scopeEpoch ||
          capturedWriteEpoch !== writeEpoch ||
          currentScope !== key ||
          controller.signal.aborted
        ) {
          throw new DOMException('Scope stale', 'AbortError');
        }
        if (
          response.status === 401 ||
          response.status === 403 ||
          response.status === 404 ||
          response.headers.get('x-allrice-panel-access-loss') !== null
        ) {
          recordScopeAccessLoss(scope, response);
          switchIndustryPackScope(null);
          throw vocationalRequestError(response);
        }
        if (!response.ok) throw vocationalRequestError(response);
        const parsed = MeIndustryPacksResponseSchema.parse(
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
        if (
          capturedEpoch !== scopeEpoch ||
          capturedWriteEpoch !== writeEpoch ||
          currentScope !== key ||
          controller.signal.aborted
        ) {
          throw new DOMException('Scope stale', 'AbortError');
        }
        // Only the newest sequence updates the shared cache; earlier concurrent
        // same-scope reads still resolve cleanly for their own waiters without
        // aborting Vocational loads or in-flight message serialization.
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
        if (inflight.get(key) === entry) inflight.delete(key);
      }),
    };
    inflight.set(key, entry);
    pending = entry;
  }

  pending.waiters += 1;
  let released = false;
  const releaseWaiter = (abortReason?: unknown) => {
    if (released || !pending) return;
    released = true;
    pending.waiters = Math.max(0, pending.waiters - 1);
    if (pending.waiters === 0 && abortReason !== undefined) {
      if (inflight.get(key) === pending) inflight.delete(key);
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
    throw vocationalRequestError(response);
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
  notifyIndustryPackChanged({
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
    personId: scope.personId,
    packId,
  });
  return parsed;
}

export function notifyIndustryPackChanged(detail: {
  organizationId: string;
  workspaceId: string;
  personId: string;
  packId: IndustryPackId;
}) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(industryPackChangedEvent, { detail }));
}

export function subscribeIndustryPackChanges(
  listener: () => void,
  signal?: AbortSignal,
) {
  if (typeof window === 'undefined') return () => undefined;
  const handler = () => listener();
  window.addEventListener(industryPackChangedEvent, handler, { signal });
  return () => window.removeEventListener(industryPackChangedEvent, handler);
}
