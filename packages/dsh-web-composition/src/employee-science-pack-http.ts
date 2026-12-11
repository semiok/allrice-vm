import {
  MeIndustryPacksResponseSchema,
  UpdateIndustryPackEmployeesResponseSchema,
  type IndustryPackId,
  type MeIndustryPacksResponse,
  type UpdateIndustryPackEmployeesResponse,
} from '@allrice/contracts';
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
let requestSeq = 0;

export function sciencePackScopeKey(
  scope: SciencePackClientScope,
): SciencePackScopeKey {
  return `${scope.organizationId.toLowerCase()}:${scope.workspaceId.toLowerCase()}:${scope.personId.toLowerCase()}:${scope.loginSessionId ?? ''}:${scope.employeeInstanceId.toLowerCase()}`;
}

export function switchIndustryPackScope(nextScope: SciencePackScopeKey | null) {
  if (currentScope === nextScope && nextScope !== null) return;
  currentScope = nextScope;
  scopeEpoch += 1;
  for (const entry of inflight.values()) entry.controller.abort();
  inflight.clear();
  cachedEntries.clear();
  latestSeqByKey.clear();
}

export function invalidateIndustryPackCache() {
  scopeEpoch += 1;
  for (const entry of inflight.values()) entry.controller.abort();
  inflight.clear();
  cachedEntries.clear();
  latestSeqByKey.clear();
}

export function peekCachedIndustryPacks(
  scope: SciencePackClientScope,
): MeIndustryPacksResponse | undefined {
  const key = sciencePackScopeKey(scope);
  if (currentScope !== key) return undefined;
  const entry = cachedEntries.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.receivedAt >= CACHE_TTL_MS) {
    cachedEntries.delete(key);
    return undefined;
  }
  return entry.value;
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
  let pending = options?.bypassCache ? undefined : inflight.get(key);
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
          response.status === 401 ||
          response.status === 403 ||
          response.status === 404 ||
          response.headers.get('x-allrice-panel-access-loss') !== null
        ) {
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
          switchIndustryPackScope(null);
          throw new VocationalSkillRequestError(403, 'workspace');
        }
        if (capturedEpoch !== scopeEpoch || currentScope !== key) {
          throw new DOMException('Scope stale', 'AbortError');
        }
        // Only the newest sequence updates the shared cache; earlier concurrent
        // same-scope reads still resolve cleanly for their own waiters without
        // aborting Vocational loads or in-flight message serialization.
        if (latestSeqByKey.get(key) === seq) {
          cachedEntries.set(key, {
            scope: key,
            value: parsed,
            receivedAt: Date.now(),
          });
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
