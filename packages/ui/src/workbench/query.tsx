'use client';

import {
  QueryClient,
  QueryClientProvider,
  keepPreviousData,
  useQuery,
} from '@tanstack/react-query';
import {
  createContext,
  useContext,
  useSyncExternalStore,
  type ReactNode,
} from 'react';

export interface WorkbenchDocumentIdentity {
  /** Non-secret generation from the authenticated document owner. */
  documentGeneration: string;
  organizationId: string;
  personId: string;
}

export interface WorkbenchQueryAddress {
  workspaceId: string;
  employeeInstanceId: string;
  /** Use the admitted root's identity, including its incarnation if reused. */
  rootId: string;
  moduleId: string;
  moduleRevision: number;
}

export type WorkbenchScopeDenialLevel =
  'login' | 'workspace' | 'employee' | 'scope';

export interface WorkbenchScopeDenialTarget {
  workspaceId?: string;
  employeeInstanceId?: string;
  moduleId?: string;
  scopeKey?: string;
}

export type WorkbenchKeyPart = string | number | boolean | null;

const DOCUMENT_SENTINEL = '__document__';
const WORKSPACE_SENTINEL = '__workspace__';
const EMPLOYEE_SENTINEL = '__employee__';
const DEFAULT_PREVIEW_LRU_LIMIT = 16;
const MAX_WITHDRAWN_TOMBSTONES = 64;

function identityPart(value: string) {
  if (typeof value !== 'string' || !value.trim())
    throw new TypeError('Workbench query identities must be non-empty strings');
  return value;
}

function prefixFor(
  document: WorkbenchDocumentIdentity,
  address: WorkbenchQueryAddress,
) {
  if (
    !Number.isSafeInteger(address.moduleRevision) ||
    address.moduleRevision < 0
  )
    throw new TypeError(
      'Workbench module revision must be a non-negative integer',
    );
  return [
    'allrice-workbench',
    identityPart(document.documentGeneration),
    identityPart(document.organizationId),
    identityPart(document.personId),
    identityPart(address.workspaceId),
    identityPart(address.employeeInstanceId),
    identityPart(address.rootId),
    identityPart(address.moduleId),
    address.moduleRevision,
  ] as const;
}

function resourceKey(
  prefix: readonly WorkbenchKeyPart[],
  resource: string,
  params: readonly WorkbenchKeyPart[],
) {
  for (const part of params) {
    if (
      part !== null &&
      typeof part !== 'string' &&
      typeof part !== 'boolean' &&
      !(typeof part === 'number' && Number.isFinite(part))
    )
      throw new TypeError('Workbench query parameters must be JSON scalars');
  }
  return Object.freeze([...prefix, identityPart(resource), ...params] as const);
}

/** The logical resource address. Each accepted scope also gets a private cache generation. */
export function workbenchQueryKey(
  document: WorkbenchDocumentIdentity,
  address: WorkbenchQueryAddress,
  resource: string,
  ...params: WorkbenchKeyPart[]
) {
  return resourceKey(prefixFor(document, address), resource, params);
}

export interface WorkbenchRead<T> {
  resource: string;
  params?: readonly WorkbenchKeyPart[];
  read(signal: AbortSignal): Promise<T>;
  staleTime?: number;
  gcTime?: number;
  keepPreviousData?: boolean;
  initialData?: T;
}

export interface WorkbenchOptimisticWrite<T> {
  readonly previous: T | undefined;
  readonly writeEpoch: number;
  rollback(): Promise<void>;
}

export interface WorkbenchQueryLru {
  readonly maxEntries: number;
  touch(resource: string, ...params: WorkbenchKeyPart[]): void;
  fetch<T>(read: WorkbenchRead<T>): Promise<T>;
  size(): number;
  keys(): readonly string[];
  clear(): void;
}

export interface WorkbenchQueryScope {
  readonly signal: AbortSignal;
  fetch<T>(read: WorkbenchRead<T>): Promise<T>;
  prefetch<T>(read: WorkbenchRead<T>): Promise<void>;
  getData<T>(resource: string, ...params: WorkbenchKeyPart[]): T | undefined;
  /** Timestamp (`Date.now()`) of the last committed data for this resource, if present. */
  getDataUpdatedAt(
    resource: string,
    ...params: WorkbenchKeyPart[]
  ): number | undefined;
  /** Optimistic/authoritative in-place update guarded by monotonic writeEpoch. */
  setData<T>(
    resource: string,
    updater: T | ((previous: T | undefined) => T),
    ...params: WorkbenchKeyPart[]
  ): Promise<WorkbenchOptimisticWrite<T>>;
  /** Soft SWR background refresh that keeps prior cached data visible. */
  revalidate(resource: string, ...params: WorkbenchKeyPart[]): Promise<void>;
  /** Hard eviction: retires the key generation and removes cached data immediately. */
  evict(resource: string, ...params: WorkbenchKeyPart[]): Promise<void>;
  /** Hard eviction alias kept for existing callers. */
  invalidate(resource: string, ...params: WorkbenchKeyPart[]): Promise<void>;
  /** Hard-evict every resource currently registered under this scope. */
  evictAll(): void;
  /** Explicit bounded LRU eviction helper for immutable preview resources. */
  createLru(maxEntries?: number): WorkbenchQueryLru;
  /** Subscribe to cache updates within this scope. */
  subscribe(listener: () => void): () => void;
}

export interface WorkbenchQueryDocument {
  readonly signal: AbortSignal;
  readonly identity: Readonly<WorkbenchDocumentIdentity>;
  openScope(
    address: WorkbenchQueryAddress,
    authority: AbortSignal,
  ): WorkbenchQueryScope;
  openDocumentScope(
    module: { moduleId: string; moduleRevision?: number },
    authority: AbortSignal,
  ): WorkbenchQueryScope;
  openWorkspaceScope(
    target: { workspaceId: string; moduleId: string; moduleRevision?: number },
    authority: AbortSignal,
  ): WorkbenchQueryScope;
  openEmployeeScope(
    target: {
      workspaceId: string;
      employeeInstanceId: string;
      moduleId: string;
      moduleRevision?: number;
    },
    authority: AbortSignal,
  ): WorkbenchQueryScope;
  denyScope(
    level: WorkbenchScopeDenialLevel,
    target?: WorkbenchScopeDenialTarget,
  ): void;
  isDenied(target?: WorkbenchScopeDenialTarget): boolean;
  clearDenied(target?: WorkbenchScopeDenialTarget): void;
  markWithdrawn(namespace: string, itemKey: string): void;
  isWithdrawn(namespace: string, itemKey: string): boolean;
  clearWithdrawn(namespace?: string): void;
  evictModule(moduleId: string): void;
  subscribeAccess(listener: () => void): () => void;
  accessRevision(): number;
  clear(): void;
  dispose(): void;
}

const ScopeContext = createContext<WorkbenchQueryScope | null>(null);
const bindings = new WeakMap<
  WorkbenchQueryScope,
  {
    prefix: readonly WorkbenchKeyPart[];
    resources: Map<string, ReturnType<typeof createResource>>;
    client: QueryClient;
    nextGeneration(): number;
    subscribe(listener: () => void): () => void;
    active(): boolean;
    Provider(props: { children: ReactNode }): ReactNode;
  }
>();

function getBinding(scope: WorkbenchQueryScope) {
  const binding = bindings.get(scope);
  if (!binding) throw new TypeError('Invalid workbench query scope');
  return binding;
}

interface ResourceGeneration {
  key: readonly WorkbenchKeyPart[];
  signal: AbortSignal;
  writeEpoch(): number;
  readSignal(): AbortSignal;
  collectIfCurrent(): void;
}

function createResource(
  key: readonly WorkbenchKeyPart[],
  authority: AbortSignal,
  client: QueryClient,
  nextGeneration: () => number,
  forget: () => void,
) {
  let retirement = new AbortController();
  let readCycle = new AbortController();
  let epoch = 0;
  const listeners = new Set<() => void>();
  function collectIfUnused() {
    if (!listeners.size && !client.getQueryState(current.key)) forget();
  }
  function generation(): ResourceGeneration {
    const versionedKey = [...key, nextGeneration()] as const;
    const retireSignal = retirement.signal;
    const baseSignal = AbortSignal.any([authority, retireSignal]);
    return {
      key: versionedKey,
      signal: baseSignal,
      writeEpoch: () => epoch,
      readSignal: () => AbortSignal.any([baseSignal, readCycle.signal]),
      collectIfCurrent() {
        if (current.key === versionedKey) collectIfUnused();
      },
    };
  }
  let current = generation();

  function advanceWriteEpoch() {
    epoch += 1;
    const priorRead = readCycle;
    readCycle = new AbortController();
    priorRead.abort(
      new DOMException(
        'Workbench read superseded by newer write',
        'AbortError',
      ),
    );
    return epoch;
  }

  function evict() {
    const previous = current;
    const retire = retirement;
    const priorRead = readCycle;
    epoch += 1;
    retirement = new AbortController();
    readCycle = new AbortController();
    // Retire the cache key itself. A settled retryer can still commit its
    // result after cancellation and must only have access to the old key.
    current = generation();
    priorRead.abort();
    retire.abort();
    client.removeQueries({ queryKey: previous.key, exact: true });
    for (const listener of [...listeners]) listener();
    collectIfUnused();
  }

  return {
    snapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        collectIfUnused();
      };
    },
    getData<T>() {
      return client.getQueryData<T>(current.key);
    },
    getDataUpdatedAt() {
      const state = client.getQueryState(current.key);
      if (!state || state.data === undefined || !state.dataUpdatedAt)
        return undefined;
      return state.dataUpdatedAt;
    },
    async setData<T>(
      updater: T | ((previous: T | undefined) => T),
    ): Promise<WorkbenchOptimisticWrite<T>> {
      authority.throwIfAborted();
      const targetKey = current.key;
      const appliedEpoch = advanceWriteEpoch();
      const previous = client.getQueryData<T>(targetKey);
      const next =
        typeof updater === 'function'
          ? (updater as (prev: T | undefined) => T)(previous)
          : updater;
      // Commit synchronously for 0ms optimistic UI feedback, then cancel any
      // in-flight query without reverting the optimistic cache entry.
      client.setQueryData<T>(targetKey, next);
      await client.cancelQueries(
        { queryKey: targetKey, exact: true },
        { revert: false },
      );
      if (
        !authority.aborted &&
        current.key === targetKey &&
        epoch === appliedEpoch &&
        client.getQueryData<T>(targetKey) !== next
      ) {
        client.setQueryData<T>(targetKey, next);
      }
      return {
        previous,
        writeEpoch: appliedEpoch,
        async rollback() {
          if (
            authority.aborted ||
            current.key !== targetKey ||
            epoch !== appliedEpoch
          )
            return;
          const rollbackEpoch = advanceWriteEpoch();
          if (previous === undefined) {
            client.setQueryData(targetKey, undefined);
          } else {
            client.setQueryData<T>(targetKey, previous);
          }
          await client.cancelQueries(
            { queryKey: targetKey, exact: true },
            { revert: false },
          );
          if (
            !authority.aborted &&
            current.key === targetKey &&
            epoch === rollbackEpoch &&
            client.getQueryData<T>(targetKey) !== previous
          ) {
            client.setQueryData<T | undefined>(targetKey, previous);
          }
        },
      };
    },
    async revalidate() {
      authority.throwIfAborted();
      const targetKey = current.key;
      advanceWriteEpoch();
      await client.cancelQueries(
        { queryKey: targetKey, exact: true },
        { revert: false },
      );
      if (authority.aborted || current.key !== targetKey) return;
      await client.invalidateQueries(
        { queryKey: targetKey, exact: true },
        { cancelRefetch: true },
      );
    },
    evict,
    invalidate: evict,
  };
}

function resourceFor(
  scope: WorkbenchQueryScope,
  resource: string,
  params: readonly WorkbenchKeyPart[],
) {
  const { prefix, resources, client, nextGeneration } = getBinding(scope);
  const key = resourceKey(prefix, resource, params);
  const index = JSON.stringify(key);
  let entry = resources.get(index);
  if (!entry) {
    const created = createResource(
      key,
      scope.signal,
      client,
      nextGeneration,
      () => {
        if (resources.get(index) === created) resources.delete(index);
      },
    );
    resources.set(index, created);
    entry = created;
  }
  return entry;
}

function optionsFor<T>(
  request: WorkbenchRead<T>,
  generation: ResourceGeneration,
) {
  return {
    queryKey: generation.key,
    staleTime: request.staleTime,
    ...(request.gcTime !== undefined && { gcTime: request.gcTime }),
    ...(request.keepPreviousData && { placeholderData: keepPreviousData }),
    ...(request.initialData !== undefined && {
      initialData: request.initialData,
    }),
    meta: { collectWorkbenchResource: generation.collectIfCurrent },
    // Mounting and unmounting observers does not own the lifetime of a shared
    // read. The admitted scope and exact invalidation own its cancellation.
    async queryFn() {
      generation.signal.throwIfAborted();
      const capturedWriteEpoch = generation.writeEpoch();
      const readSignal = generation.readSignal();
      readSignal.throwIfAborted();
      const value = await request.read(readSignal);
      generation.signal.throwIfAborted();
      if (capturedWriteEpoch !== generation.writeEpoch()) {
        throw new DOMException(
          'Stale read superseded by newer write',
          'AbortError',
        );
      }
      return value;
    },
  };
}

function deniedEmployeeKey(workspaceId: string, employeeInstanceId: string) {
  return JSON.stringify([workspaceId, employeeInstanceId]);
}

function deniedModuleScopeKey(
  workspaceId: string,
  employeeInstanceId: string,
  moduleId: string,
) {
  return JSON.stringify([workspaceId, employeeInstanceId, moduleId]);
}

function withdrawnItemKey(namespace: string, itemKey: string) {
  return JSON.stringify([namespace, itemKey]);
}

/** Create exactly once for an admitted account document. The owner supplies
 * authority lifetimes and disposes the boundary when replacing the document. */
export function createWorkbenchQueryDocument(
  document: WorkbenchDocumentIdentity,
  authority: AbortSignal,
): WorkbenchQueryDocument {
  authority.throwIfAborted();
  const identity = Object.freeze({
    documentGeneration: identityPart(document.documentGeneration),
    organizationId: identityPart(document.organizationId),
    personId: identityPart(document.personId),
  });
  const controller = new AbortController();
  const signal = AbortSignal.any([authority, controller.signal]);
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        networkMode: 'always',
        refetchOnReconnect: true,
        gcTime: 10 * 60_000,
      },
    },
  });
  // The reader owns transport readiness, even without a mounted observer.
  client.mount();
  const scopes = new Map<
    string,
    {
      revision: number;
      active?: {
        address: WorkbenchQueryAddress;
        authority: AbortSignal;
        retire: AbortController;
        scope: WorkbenchQueryScope;
      };
    }
  >();
  let loginDenied = false;
  const deniedWorkspaces = new Set<string>();
  const deniedEmployees = new Set<string>();
  const deniedModuleScopes = new Set<string>();
  const deniedScopeKeys = new Set<string>();
  const withdrawnItems = new Set<string>();
  const accessListeners = new Set<() => void>();
  let accessVersion = 0;

  function notifyAccess() {
    accessVersion += 1;
    for (const listener of [...accessListeners]) listener();
  }

  function isDeniedTarget(target?: WorkbenchScopeDenialTarget) {
    if (signal.aborted || loginDenied) return true;
    if (!target) return false;
    if (target.workspaceId && deniedWorkspaces.has(target.workspaceId))
      return true;
    if (
      target.workspaceId &&
      target.employeeInstanceId &&
      deniedEmployees.has(
        deniedEmployeeKey(target.workspaceId, target.employeeInstanceId),
      )
    )
      return true;
    if (
      target.workspaceId &&
      target.employeeInstanceId &&
      target.moduleId &&
      deniedModuleScopes.has(
        deniedModuleScopeKey(
          target.workspaceId,
          target.employeeInstanceId,
          target.moduleId,
        ),
      )
    )
      return true;
    if (target.scopeKey && deniedScopeKeys.has(target.scopeKey)) return true;
    return false;
  }

  let sequence = 0;
  const nextGeneration = () => ++sequence;
  const unsubscribeCache = client.getQueryCache().subscribe((event) => {
    if (event.type === 'removed') {
      const collect = event.query.meta?.collectWorkbenchResource;
      if (typeof collect === 'function') collect();
    }
  });
  signal.addEventListener(
    'abort',
    () => {
      scopes.clear();
      deniedWorkspaces.clear();
      deniedEmployees.clear();
      deniedModuleScopes.clear();
      deniedScopeKeys.clear();
      withdrawnItems.clear();
      unsubscribeCache();
      client.clear();
      client.unmount();
      notifyAccess();
      accessListeners.clear();
    },
    { once: true },
  );

  function openScope(
    address: WorkbenchQueryAddress,
    scopeAuthority: AbortSignal,
  ): WorkbenchQueryScope {
    signal.throwIfAborted();
    scopeAuthority.throwIfAborted();
    const addressKey = prefixFor(identity, address);
    const scopeKey = JSON.stringify(addressKey);
    if (
      isDeniedTarget({
        workspaceId:
          address.workspaceId === DOCUMENT_SENTINEL
            ? undefined
            : address.workspaceId,
        employeeInstanceId:
          address.employeeInstanceId === WORKSPACE_SENTINEL ||
          address.employeeInstanceId === DOCUMENT_SENTINEL
            ? undefined
            : address.employeeInstanceId,
        moduleId: address.moduleId,
        scopeKey,
      })
    ) {
      throw new DOMException('Workbench scope access denied', 'AbortError');
    }
    const revision = addressKey[8];
    const family = JSON.stringify(addressKey.slice(0, -1));
    const current = scopes.get(family);
    if (current && current.revision > revision)
      throw new RangeError('Stale workbench module revision');
    if (
      current?.revision === revision &&
      current.active?.authority === scopeAuthority &&
      !current.active.scope.signal.aborted
    )
      return current.active.scope;

    const prefix = [...addressKey, nextGeneration()] as const;
    const retire = new AbortController();
    const lifetime = AbortSignal.any([signal, scopeAuthority, retire.signal]);
    const resources = new Map<string, ReturnType<typeof createResource>>();
    const scope: WorkbenchQueryScope = Object.freeze({
      signal: lifetime,
      async fetch<T>(read: WorkbenchRead<T>) {
        lifetime.throwIfAborted();
        const generation = resourceFor(
          scope,
          read.resource,
          read.params ?? [],
        ).snapshot();
        const data = await client.fetchQuery(optionsFor(read, generation));
        generation.signal.throwIfAborted();
        return data;
      },
      async prefetch<T>(read: WorkbenchRead<T>) {
        lifetime.throwIfAborted();
        const generation = resourceFor(
          scope,
          read.resource,
          read.params ?? [],
        ).snapshot();
        await client.prefetchQuery(optionsFor(read, generation));
        generation.signal.throwIfAborted();
      },
      getData<T>(resource: string, ...params: WorkbenchKeyPart[]) {
        if (lifetime.aborted) return undefined;
        const key = resourceKey(prefix, resource, params);
        const existing = resources.get(JSON.stringify(key));
        return existing?.getData<T>();
      },
      getDataUpdatedAt(resource: string, ...params: WorkbenchKeyPart[]) {
        if (lifetime.aborted) return undefined;
        const key = resourceKey(prefix, resource, params);
        const existing = resources.get(JSON.stringify(key));
        return existing?.getDataUpdatedAt();
      },
      async setData<T>(
        resource: string,
        updater: T | ((previous: T | undefined) => T),
        ...params: WorkbenchKeyPart[]
      ) {
        lifetime.throwIfAborted();
        return resourceFor(scope, resource, params).setData(updater);
      },
      async revalidate(resource: string, ...params: WorkbenchKeyPart[]) {
        lifetime.throwIfAborted();
        await resourceFor(scope, resource, params).revalidate();
      },
      async evict(resource: string, ...params: WorkbenchKeyPart[]) {
        lifetime.throwIfAborted();
        resourceFor(scope, resource, params).evict();
      },
      async invalidate(resource: string, ...params: WorkbenchKeyPart[]) {
        lifetime.throwIfAborted();
        resourceFor(scope, resource, params).evict();
      },
      evictAll() {
        if (lifetime.aborted) return;
        for (const entry of [...resources.values()]) entry.evict();
      },
      createLru(maxEntries = DEFAULT_PREVIEW_LRU_LIMIT) {
        if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
          throw new RangeError('Workbench LRU maxEntries must be >= 1');
        }
        const entries = new Map<
          string,
          { resource: string; params: readonly WorkbenchKeyPart[] }
        >();
        const clear = () => {
          for (const item of [...entries.values()]) {
            if (!lifetime.aborted) {
              const key = resourceKey(prefix, item.resource, item.params);
              resources.get(JSON.stringify(key))?.evict();
            }
          }
          entries.clear();
        };
        lifetime.addEventListener('abort', () => entries.clear(), {
          once: true,
        });
        const touch = (resource: string, ...params: WorkbenchKeyPart[]) => {
          lifetime.throwIfAborted();
          const logicalKey = JSON.stringify([resource, ...params]);
          entries.delete(logicalKey);
          entries.set(logicalKey, { resource, params: [...params] });
          while (entries.size > maxEntries) {
            const oldestKey = entries.keys().next().value;
            if (oldestKey === undefined) break;
            const oldest = entries.get(oldestKey);
            entries.delete(oldestKey);
            if (oldest && !lifetime.aborted) {
              const key = resourceKey(prefix, oldest.resource, oldest.params);
              resources.get(JSON.stringify(key))?.evict();
            }
          }
        };
        return Object.freeze({
          maxEntries,
          touch,
          async fetch<T>(read: WorkbenchRead<T>) {
            lifetime.throwIfAborted();
            const params = read.params ?? [];
            const data = await scope.fetch(read);
            touch(read.resource, ...params);
            return data;
          },
          size: () => entries.size,
          keys: () => [...entries.keys()],
          clear,
        });
      },
      subscribe(listener: () => void) {
        if (lifetime.aborted) return () => undefined;
        const unsubscribe = client.getQueryCache().subscribe((event) => {
          if (lifetime.aborted) return;
          const queryKey = event?.query?.queryKey;
          if (
            Array.isArray(queryKey) &&
            prefix.every((part, index) => queryKey[index] === part)
          ) {
            listener();
          }
        });
        const onAbort = () => listener();
        lifetime.addEventListener('abort', onAbort, { once: true });
        return () => {
          unsubscribe();
          lifetime.removeEventListener('abort', onAbort);
        };
      },
    });
    bindings.set(scope, {
      prefix,
      resources,
      client,
      nextGeneration,
      active: () => !lifetime.aborted,
      subscribe(listener) {
        lifetime.addEventListener('abort', listener);
        return () => lifetime.removeEventListener('abort', listener);
      },
      // Changing scopes remounts observers even if two distinct documents
      // were handed the same identity by a caller.
      Provider({ children }) {
        return (
          <QueryClientProvider client={client}>
            <ScopeContext.Provider value={scope}>
              {children}
            </ScopeContext.Provider>
          </QueryClientProvider>
        );
      },
    });
    scopes.set(family, {
      revision,
      active: {
        address: { ...address },
        authority: scopeAuthority,
        retire,
        scope,
      },
    });
    lifetime.addEventListener(
      'abort',
      () => {
        if (scopes.get(family)?.active?.scope === scope)
          scopes.set(family, { revision });
        client.removeQueries({ queryKey: prefix });
        resources.clear();
      },
      { once: true },
    );
    // Reserve the new revision before abort listeners can re-enter admission.
    current?.active?.retire.abort();
    lifetime.throwIfAborted();
    return scope;
  }

  return Object.freeze({
    signal,
    identity,
    openScope,
    openDocumentScope(
      {
        moduleId,
        moduleRevision = 0,
      }: { moduleId: string; moduleRevision?: number },
      scopeAuthority: AbortSignal,
    ) {
      return openScope(
        {
          workspaceId: DOCUMENT_SENTINEL,
          employeeInstanceId: DOCUMENT_SENTINEL,
          rootId: DOCUMENT_SENTINEL,
          moduleId,
          moduleRevision,
        },
        scopeAuthority,
      );
    },
    openWorkspaceScope(
      {
        workspaceId,
        moduleId,
        moduleRevision = 0,
      }: { workspaceId: string; moduleId: string; moduleRevision?: number },
      scopeAuthority: AbortSignal,
    ) {
      return openScope(
        {
          workspaceId,
          employeeInstanceId: WORKSPACE_SENTINEL,
          rootId: WORKSPACE_SENTINEL,
          moduleId,
          moduleRevision,
        },
        scopeAuthority,
      );
    },
    openEmployeeScope(
      {
        workspaceId,
        employeeInstanceId,
        moduleId,
        moduleRevision = 0,
      }: {
        workspaceId: string;
        employeeInstanceId: string;
        moduleId: string;
        moduleRevision?: number;
      },
      scopeAuthority: AbortSignal,
    ) {
      return openScope(
        {
          workspaceId,
          employeeInstanceId,
          rootId: EMPLOYEE_SENTINEL,
          moduleId,
          moduleRevision,
        },
        scopeAuthority,
      );
    },
    denyScope(
      level: WorkbenchScopeDenialLevel,
      target?: WorkbenchScopeDenialTarget,
    ) {
      if (signal.aborted) return;
      if (level === 'login') {
        loginDenied = true;
        controller.abort(new DOMException('Login access lost', 'AbortError'));
        return;
      }
      if (level === 'workspace' && target?.workspaceId) {
        deniedWorkspaces.add(target.workspaceId);
        for (const entry of [...scopes.values()]) {
          if (entry.active?.address.workspaceId === target.workspaceId) {
            entry.active.retire.abort();
          }
        }
      } else if (
        level === 'employee' &&
        target?.workspaceId &&
        target.employeeInstanceId
      ) {
        deniedEmployees.add(
          deniedEmployeeKey(target.workspaceId, target.employeeInstanceId),
        );
        for (const entry of [...scopes.values()]) {
          if (
            entry.active?.address.workspaceId === target.workspaceId &&
            entry.active?.address.employeeInstanceId ===
              target.employeeInstanceId
          ) {
            entry.active.retire.abort();
          }
        }
      } else if (
        level === 'scope' &&
        (target?.scopeKey ||
          (target?.workspaceId &&
            target?.employeeInstanceId &&
            target?.moduleId))
      ) {
        if (target.scopeKey) deniedScopeKeys.add(target.scopeKey);
        if (
          target.workspaceId &&
          target.employeeInstanceId &&
          target.moduleId
        ) {
          deniedModuleScopes.add(
            deniedModuleScopeKey(
              target.workspaceId,
              target.employeeInstanceId,
              target.moduleId,
            ),
          );
        }
        for (const entry of [...scopes.values()]) {
          if (!entry.active) continue;
          const matchesKey =
            Boolean(target.scopeKey) &&
            JSON.stringify(prefixFor(identity, entry.active.address)) ===
              target.scopeKey;
          const matchesModule =
            Boolean(
              target.workspaceId &&
              target.employeeInstanceId &&
              target.moduleId,
            ) &&
            entry.active.address.workspaceId === target.workspaceId &&
            entry.active.address.employeeInstanceId ===
              target.employeeInstanceId &&
            entry.active.address.moduleId === target.moduleId;
          if (matchesKey || matchesModule) {
            entry.active.retire.abort();
          }
        }
      } else {
        for (const entry of [...scopes.values()]) {
          entry.active?.retire.abort();
        }
        client.clear();
      }
      notifyAccess();
    },
    isDenied: isDeniedTarget,
    clearDenied(target?: WorkbenchScopeDenialTarget) {
      if (signal.aborted || loginDenied) return;
      if (!target) {
        deniedWorkspaces.clear();
        deniedEmployees.clear();
        deniedModuleScopes.clear();
        deniedScopeKeys.clear();
      } else {
        if (target.workspaceId && !target.employeeInstanceId)
          deniedWorkspaces.delete(target.workspaceId);
        if (target.workspaceId && target.employeeInstanceId && !target.moduleId)
          deniedEmployees.delete(
            deniedEmployeeKey(target.workspaceId, target.employeeInstanceId),
          );
        if (target.workspaceId && target.employeeInstanceId && target.moduleId)
          deniedModuleScopes.delete(
            deniedModuleScopeKey(
              target.workspaceId,
              target.employeeInstanceId,
              target.moduleId,
            ),
          );
        if (target.scopeKey) deniedScopeKeys.delete(target.scopeKey);
      }
      notifyAccess();
    },
    markWithdrawn(namespace: string, itemKey: string) {
      if (signal.aborted) return;
      const key = withdrawnItemKey(namespace, itemKey);
      withdrawnItems.delete(key);
      withdrawnItems.add(key);
      while (withdrawnItems.size > MAX_WITHDRAWN_TOMBSTONES) {
        const oldest = withdrawnItems.values().next().value;
        if (oldest === undefined) break;
        withdrawnItems.delete(oldest);
      }
      notifyAccess();
    },
    isWithdrawn(namespace: string, itemKey: string) {
      return withdrawnItems.has(withdrawnItemKey(namespace, itemKey));
    },
    clearWithdrawn(namespace?: string) {
      if (!namespace) {
        withdrawnItems.clear();
      } else {
        const prefix = JSON.stringify([namespace, '']).slice(0, -3);
        for (const entry of [...withdrawnItems]) {
          if (entry.startsWith(prefix)) withdrawnItems.delete(entry);
        }
      }
      notifyAccess();
    },
    evictModule(moduleId: string) {
      if (signal.aborted) return;
      const targetModule = identityPart(moduleId);
      for (const entry of scopes.values()) {
        if (entry.active?.address.moduleId === targetModule) {
          entry.active.scope.evictAll();
        }
      }
    },
    subscribeAccess(listener: () => void) {
      accessListeners.add(listener);
      return () => accessListeners.delete(listener);
    },
    accessRevision: () => accessVersion,
    clear() {
      for (const entry of [...scopes.values()]) {
        entry.active?.retire.abort();
      }
      client.clear();
      notifyAccess();
    },
    dispose: () => controller.abort(),
  });
}

export function WorkbenchQueryProvider({
  scope,
  children,
  fallback = null,
}: {
  scope: WorkbenchQueryScope;
  children: ReactNode;
  fallback?: ReactNode;
}) {
  const { active, subscribe, Provider } = getBinding(scope);
  return useSyncExternalStore(subscribe, active, active) ? (
    <Provider>{children}</Provider>
  ) : (
    fallback
  );
}

export function useOptionalWorkbenchQueryScope() {
  return useContext(ScopeContext);
}

/** The read contract deliberately uses the admitted scope and the current key. */
export function useWorkbenchQuery<T, Selected = T>(
  request: WorkbenchRead<T>,
  select?: (data: T) => Selected,
) {
  const scope = useContext(ScopeContext);
  if (!scope) throw new Error('Workbench queries need an admitted scope');
  const resource = resourceFor(scope, request.resource, request.params ?? []);
  const generation = useSyncExternalStore(
    resource.subscribe,
    resource.snapshot,
    resource.snapshot,
  );
  const { data, error, status, fetchStatus, isPending, isFetching } = useQuery({
    ...optionsFor(request, generation),
    enabled: !generation.signal.aborted,
    select,
  });
  return { data, error, status, fetchStatus, isPending, isFetching };
}
