'use client';

import {
  QueryClient,
  QueryClientProvider,
  InfiniteQueryObserver,
  QueryObserver,
  notifyManager,
  type InfiniteData,
} from '@tanstack/react-query';
import {
  createContext,
  useEffect,
  useCallback,
  useContext,
  useId,
  useMemo,
  useRef,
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
  initialDataUpdatedAt?: number;
  enabled?: boolean;
}

export type WorkbenchInfiniteData<
  TPage,
  TPageParam = string | null,
> = InfiniteData<TPage, TPageParam>;

export interface WorkbenchInfiniteRead<TPage, TPageParam = string | null> {
  resource: string;
  params?: readonly WorkbenchKeyPart[];
  initialPageParam: TPageParam;
  getNextPageParam(
    lastPage: TPage,
    allPages: readonly TPage[],
  ): TPageParam | undefined;
  read(pageParam: TPageParam, signal: AbortSignal): Promise<TPage>;
  staleTime?: number;
  gcTime?: number;
  keepPreviousData?: boolean;
  enabled?: boolean;
}

export interface WorkbenchOptimisticWrite<T> {
  readonly previous: T | undefined;
  readonly writeEpoch: number;
  rollback(): Promise<void>;
}

export interface WorkbenchOptimisticBatch {
  readonly writes: readonly WorkbenchOptimisticWrite<unknown>[];
  rollback(): Promise<void>;
}

export interface WorkbenchRevalidateOptions {
  refetchType?: 'active' | 'inactive' | 'all' | 'none';
}

export interface WorkbenchQueryLru {
  readonly maxEntries: number;
  touch(resource: string, ...params: WorkbenchKeyPart[]): void;
  delete(resource: string, ...params: WorkbenchKeyPart[]): void;
  deleteMatching(
    resource: string,
    predicate: (params: readonly WorkbenchKeyPart[]) => boolean,
  ): void;
  has(resource: string, ...params: WorkbenchKeyPart[]): boolean;
  fetch<T>(read: WorkbenchRead<T>): Promise<T>;
  size(): number;
  keys(): readonly string[];
  clear(): void;
}

export interface WorkbenchQueryScope {
  readonly signal: AbortSignal;
  /** Monotonic revision incremented on clearData/clearResourceData/evictResource/evictAll/abort. */
  readonly denialRevision: number;
  /** Terminate the entire owning login document (used on 401 session loss). */
  denyLogin(): void;
  fetch<T>(read: WorkbenchRead<T>): Promise<T>;
  prefetch<T>(read: WorkbenchRead<T>): Promise<void>;
  prefetchInfinite<TPage, TPageParam = string | null>(
    read: WorkbenchInfiniteRead<TPage, TPageParam>,
  ): Promise<void>;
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
  /** Optimistic/authoritative update across every cached param variant of a resource. */
  setResourceData<T>(
    resource: string,
    updater: (previous: T, params: readonly WorkbenchKeyPart[]) => T,
  ): Promise<WorkbenchOptimisticBatch>;
  /** Soft SWR background refresh that keeps prior cached data visible. */
  revalidate(resource: string, ...params: WorkbenchKeyPart[]): Promise<void>;
  /** Soft SWR background refresh across all cached param variants of a resource. */
  revalidateResource(
    resource: string,
    options?: WorkbenchRevalidateOptions,
  ): Promise<void>;
  /** Cancel an in-flight read without clearing cached data or recording an error. */
  cancel(resource: string, ...params: WorkbenchKeyPart[]): Promise<void>;
  /** Clear an independent key and its read epoch without revoking sibling data. */
  clearKeyData(resource: string, ...params: WorkbenchKeyPart[]): void;
  /** Clear cached payload data in-place without rotating key generation or triggering refetch. */
  clearData(resource: string, ...params: WorkbenchKeyPart[]): void;
  /** Clear cached payload data in-place across all variants of a resource without triggering refetch. */
  clearResourceData(resource: string): void;
  /** Hard eviction: retires the key generation and removes cached data immediately. */
  evict(resource: string, ...params: WorkbenchKeyPart[]): Promise<void>;
  /** Hard eviction across all cached param variants of a resource. */
  evictResource(
    resource: string,
    options?: {
      excludeParams?: readonly WorkbenchKeyPart[];
      predicate?: (params: readonly WorkbenchKeyPart[]) => boolean;
    },
  ): void;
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
    denialRevision(): number;
    subscribeDenial(listener: () => void): () => void;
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
  dataDenialRevision(): number;
  markDataDenialRevision(revision: number): void;
  denialRevisionNow(): number;
  collectIfCurrent(): void;
}

function createResource(
  resourceName: string,
  params: readonly WorkbenchKeyPart[],
  key: readonly WorkbenchKeyPart[],
  authority: AbortSignal,
  client: QueryClient,
  nextGeneration: () => number,
  getDenialRevision: () => number,
  forget: () => void,
) {
  const frozenParams = Object.freeze([...params]);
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
    let committedDenialRevision = -1;
    return {
      key: versionedKey,
      signal: baseSignal,
      writeEpoch: () => epoch,
      readSignal: () => AbortSignal.any([baseSignal, readCycle.signal]),
      dataDenialRevision: () => committedDenialRevision,
      markDataDenialRevision(revision: number) {
        committedDenialRevision = revision;
      },
      denialRevisionNow: getDenialRevision,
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
    previous.markDataDenialRevision(-1);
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
    resourceName,
    params: frozenParams,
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
      const target = current;
      const targetKey = target.key;
      const appliedEpoch = advanceWriteEpoch();
      const previous = client.getQueryData<T>(targetKey);
      const previousDenialRevision = target.dataDenialRevision();
      const next =
        typeof updater === 'function'
          ? (updater as (prev: T | undefined) => T)(previous)
          : updater;
      // Commit synchronously for 0ms optimistic UI feedback, then cancel any
      // in-flight query without reverting the optimistic cache entry.
      target.markDataDenialRevision(
        next === undefined ? -1 : getDenialRevision(),
      );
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
        target.markDataDenialRevision(
          next === undefined ? -1 : getDenialRevision(),
        );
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
          target.markDataDenialRevision(
            previous === undefined ? -1 : previousDenialRevision,
          );
          if (previous === undefined) {
            client
              .getQueryCache()
              .find({ queryKey: targetKey, exact: true })
              ?.setState({
                data: undefined,
                dataUpdatedAt: 0,
                status: 'pending',
              });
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
            target.markDataDenialRevision(
              previous === undefined ? -1 : previousDenialRevision,
            );
            if (previous === undefined) {
              client
                .getQueryCache()
                .find({ queryKey: targetKey, exact: true })
                ?.setState({
                  data: undefined,
                  dataUpdatedAt: 0,
                  status: 'pending',
                });
            } else {
              client.setQueryData<T>(targetKey, previous);
            }
          }
        },
      };
    },
    async revalidate(options?: WorkbenchRevalidateOptions) {
      authority.throwIfAborted();
      const targetKey = current.key;
      advanceWriteEpoch();
      await client.cancelQueries(
        { queryKey: targetKey, exact: true },
        { revert: false },
      );
      if (authority.aborted || current.key !== targetKey) return;
      // Old reads were cancelled above. Join any fresh GET already started
      // by another listener for the same synchronous change.
      await client.invalidateQueries(
        {
          queryKey: targetKey,
          exact: true,
          refetchType: options?.refetchType ?? 'active',
        },
        { cancelRefetch: false },
      );
    },
    clearData() {
      const targetKey = current.key;
      // Bump epoch so any in-flight read started before clearData cannot commit
      // stale data, without self-aborting an active read's HTTP response stream
      // when clearData() is invoked from inside that read's 401/403/404 catch.
      epoch += 1;
      current.markDataDenialRevision(-1);
      client
        .getQueryCache()
        .find({ queryKey: targetKey, exact: true })
        ?.setState({ data: undefined, dataUpdatedAt: 0, status: 'pending' });
    },
    async cancel() {
      const targetKey = current.key;
      const priorRead = readCycle;
      readCycle = new AbortController();
      // Cancel the TanStack query with `{ revert: true }` BEFORE aborting
      // `priorRead` so retryer settles with `CancelledError({ revert: true })`
      // and restores `#revertState` cleanly without poisoning `query.state.error`.
      const cancelling = client.cancelQueries(
        { queryKey: targetKey, exact: true },
        { revert: true },
      );
      priorRead.abort(
        new DOMException('Workbench read cancelled', 'AbortError'),
      );
      await cancelling;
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
  const { prefix, resources, client, nextGeneration, denialRevision } =
    getBinding(scope);
  const key = resourceKey(prefix, resource, params);
  const index = JSON.stringify(key);
  let entry = resources.get(index);
  if (!entry) {
    const created = createResource(
      identityPart(resource),
      params,
      key,
      scope.signal,
      client,
      nextGeneration,
      denialRevision,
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
  options?: { allowInitialData?: boolean },
) {
  const includeInitialData =
    options?.allowInitialData !== false && request.initialData !== undefined;
  return {
    queryKey: generation.key,
    staleTime: request.staleTime,
    ...(request.gcTime !== undefined && { gcTime: request.gcTime }),
    ...(includeInitialData && {
      initialData: request.initialData,
    }),
    ...(includeInitialData &&
      request.initialDataUpdatedAt !== undefined && {
        initialDataUpdatedAt: request.initialDataUpdatedAt,
      }),
    meta: {
      collectWorkbenchResource: generation.collectIfCurrent,
      workbenchDataDenialRevision: generation.dataDenialRevision,
    },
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
      generation.markDataDenialRevision(generation.denialRevisionNow());
      return value;
    },
  };
}

function infiniteOptionsFor<TPage, TPageParam>(
  request: WorkbenchInfiniteRead<TPage, TPageParam>,
  generation: ResourceGeneration,
) {
  return {
    queryKey: generation.key,
    initialPageParam: request.initialPageParam,
    getNextPageParam: (
      lastPage: TPage,
      allPages: TPage[],
    ): TPageParam | undefined => request.getNextPageParam(lastPage, allPages),
    staleTime: request.staleTime,
    ...(request.gcTime !== undefined && { gcTime: request.gcTime }),
    meta: {
      collectWorkbenchResource: generation.collectIfCurrent,
      workbenchDataDenialRevision: generation.dataDenialRevision,
    },
    async queryFn({ pageParam }: { pageParam?: unknown }) {
      generation.signal.throwIfAborted();
      const capturedWriteEpoch = generation.writeEpoch();
      const readSignal = generation.readSignal();
      readSignal.throwIfAborted();
      const resolvedParam =
        pageParam === undefined
          ? request.initialPageParam
          : (pageParam as TPageParam);
      const value = await request.read(resolvedParam, readSignal);
      generation.signal.throwIfAborted();
      if (capturedWriteEpoch !== generation.writeEpoch()) {
        throw new DOMException(
          'Stale read superseded by newer write',
          'AbortError',
        );
      }
      generation.markDataDenialRevision(generation.denialRevisionNow());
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
  const { doc, activate } = prepareQueryDocument(document, authority);
  activate();
  return doc;
}

// A standalone React panel can be rendered speculatively. Only a committed
// owner may subscribe its QueryClient to the global focus/online managers.
function prepareQueryDocument(
  document: WorkbenchDocumentIdentity,
  authority: AbortSignal,
) {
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
  let mounted = false;
  function activate() {
    if (mounted || signal.aborted) return;
    mounted = true;
    client.mount();
  }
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
      if (mounted) client.unmount();
      notifyAccess();
      accessListeners.clear();
    },
    { once: true },
  );

  function denyScope(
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
          entry.active?.address.employeeInstanceId === target.employeeInstanceId
        ) {
          entry.active.retire.abort();
        }
      }
    } else if (
      level === 'scope' &&
      (target?.scopeKey ||
        (target?.workspaceId && target?.employeeInstanceId && target?.moduleId))
    ) {
      if (target.scopeKey) deniedScopeKeys.add(target.scopeKey);
      if (target.workspaceId && target.employeeInstanceId && target.moduleId) {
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
            target.workspaceId && target.employeeInstanceId && target.moduleId,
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
  }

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
    let denialVersion = 0;
    const denialListeners = new Set<() => void>();
    const bumpDenialRevision = () => {
      denialVersion += 1;
      for (const listener of [...denialListeners]) listener();
    };
    const scope: WorkbenchQueryScope = Object.freeze({
      signal: lifetime,
      get denialRevision() {
        return denialVersion;
      },
      denyLogin() {
        denyScope('login');
      },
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
      async prefetchInfinite<TPage, TPageParam = string | null>(
        read: WorkbenchInfiniteRead<TPage, TPageParam>,
      ) {
        lifetime.throwIfAborted();
        const generation = resourceFor(
          scope,
          read.resource,
          read.params ?? [],
        ).snapshot();
        await client.prefetchInfiniteQuery(
          infiniteOptionsFor(read, generation),
        );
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
      async setResourceData<T>(
        resource: string,
        updater: (previous: T, params: readonly WorkbenchKeyPart[]) => T,
      ) {
        lifetime.throwIfAborted();
        const targetName = identityPart(resource);
        const targets = [...resources.values()].filter(
          (entry) =>
            entry.resourceName === targetName &&
            entry.getData<T>() !== undefined,
        );
        const writes = await Promise.all(
          targets.map((entry) =>
            entry.setData<T>((previous) =>
              previous === undefined
                ? (previous as T)
                : updater(previous, entry.params),
            ),
          ),
        );
        return {
          writes,
          async rollback() {
            await Promise.all(writes.map((write) => write.rollback()));
          },
        };
      },
      async revalidate(resource: string, ...params: WorkbenchKeyPart[]) {
        lifetime.throwIfAborted();
        await resourceFor(scope, resource, params).revalidate();
      },
      async revalidateResource(
        resource: string,
        options?: WorkbenchRevalidateOptions,
      ) {
        lifetime.throwIfAborted();
        const targetName = identityPart(resource);
        const targets = [...resources.values()].filter(
          (entry) => entry.resourceName === targetName,
        );
        await Promise.all(targets.map((entry) => entry.revalidate(options)));
      },
      async cancel(resource: string, ...params: WorkbenchKeyPart[]) {
        if (lifetime.aborted) return;
        const key = resourceKey(prefix, resource, params);
        const entry = resources.get(JSON.stringify(key));
        if (!entry) return;
        await entry.cancel();
      },
      clearKeyData(resource: string, ...params: WorkbenchKeyPart[]) {
        if (lifetime.aborted) return;
        const key = resourceKey(prefix, resource, params);
        const entry = resources.get(JSON.stringify(key));
        entry?.clearData();
      },
      clearData(resource: string, ...params: WorkbenchKeyPart[]) {
        if (lifetime.aborted) return;
        scope.clearKeyData(resource, ...params);
        bumpDenialRevision();
      },
      clearResourceData(resource: string) {
        if (lifetime.aborted) return;
        const targetName = identityPart(resource);
        for (const entry of [...resources.values()]) {
          if (entry.resourceName === targetName) {
            entry.clearData();
          }
        }
        bumpDenialRevision();
      },
      async evict(resource: string, ...params: WorkbenchKeyPart[]) {
        lifetime.throwIfAborted();
        resourceFor(scope, resource, params).evict();
      },
      evictResource(
        resource: string,
        options?: {
          excludeParams?: readonly WorkbenchKeyPart[];
          predicate?: (params: readonly WorkbenchKeyPart[]) => boolean;
        },
      ) {
        if (lifetime.aborted) return;
        const targetName = identityPart(resource);
        const excludeKey = options?.excludeParams
          ? JSON.stringify(resourceKey(prefix, resource, options.excludeParams))
          : null;
        for (const [key, entry] of [...resources.entries()]) {
          if (
            entry.resourceName === targetName &&
            key !== excludeKey &&
            (!options?.predicate || options.predicate(entry.params))
          ) {
            entry.evict();
          }
        }
        bumpDenialRevision();
      },
      async invalidate(resource: string, ...params: WorkbenchKeyPart[]) {
        lifetime.throwIfAborted();
        resourceFor(scope, resource, params).evict();
      },
      evictAll() {
        if (lifetime.aborted) return;
        for (const entry of [...resources.values()]) entry.evict();
        bumpDenialRevision();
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
        const remove = (resource: string, ...params: WorkbenchKeyPart[]) => {
          const logicalKey = JSON.stringify([resource, ...params]);
          entries.delete(logicalKey);
          if (!lifetime.aborted) {
            const key = resourceKey(prefix, resource, params);
            resources.get(JSON.stringify(key))?.evict();
          }
        };
        const deleteMatching = (
          resource: string,
          predicate: (params: readonly WorkbenchKeyPart[]) => boolean,
        ) => {
          for (const [logicalKey, item] of [...entries.entries()]) {
            if (item.resource === resource && predicate(item.params)) {
              entries.delete(logicalKey);
              if (!lifetime.aborted) {
                const key = resourceKey(prefix, item.resource, item.params);
                resources.get(JSON.stringify(key))?.evict();
              }
            }
          }
        };
        const has = (resource: string, ...params: WorkbenchKeyPart[]) =>
          !lifetime.aborted &&
          entries.has(JSON.stringify([resource, ...params]));
        return Object.freeze({
          maxEntries,
          touch,
          delete: remove,
          deleteMatching,
          has,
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
        denialListeners.add(listener);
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
          denialListeners.delete(listener);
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
      denialRevision: () => denialVersion,
      subscribeDenial(listener) {
        if (lifetime.aborted) return () => undefined;
        denialListeners.add(listener);
        return () => {
          denialListeners.delete(listener);
        };
      },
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
        bumpDenialRevision();
        denialListeners.clear();
      },
      { once: true },
    );
    // Reserve the new revision before abort listeners can re-enter admission.
    current?.active?.retire.abort();
    lifetime.throwIfAborted();
    return scope;
  }

  const doc: WorkbenchQueryDocument = Object.freeze({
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
    denyScope,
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
  return { doc, activate };
}

export function useLocalWorkbenchQueryScope(
  provided: WorkbenchQueryScope | undefined,
  ownerKey: string,
  workspaceId: string,
  viewerId: string | undefined,
  moduleId: string,
  dataClient: unknown,
) {
  const id = useId();
  const local = useMemo(() => {
    if (provided) return;
    const { doc, activate } = prepareQueryDocument(
      {
        documentGeneration: 'panel-local-' + id,
        organizationId: 'panel-local',
        personId: viewerId?.trim() || 'panel-viewer',
      },
      new AbortController().signal,
    );
    const scope = doc.openWorkspaceScope(
      { workspaceId: workspaceId.trim() || 'panel-workspace', moduleId },
      doc.signal,
    );
    return { doc, scope, activate, retained: false };
  }, [provided, id, ownerKey, workspaceId, viewerId, moduleId, dataClient]);
  useEffect(() => {
    if (!local) return;
    local.retained = true;
    local.activate();
    return () => {
      local.retained = false;
      // StrictMode reclaims the same owner during synchronous effect replay.
      queueMicrotask(() => {
        if (!local.retained) local.doc.dispose();
      });
    };
  }, [local]);
  return provided ?? local!.scope;
}

const DENIED_QUERY_CLIENT = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      enabled: false,
    },
  },
});

let deniedScopeSeq = 0;

/**
 * Explicit already-aborted query scope representing a denied or retired
 * authority boundary. Passing this across host-to-panel props prevents panel
 * hooks from falling back to a fresh standalone local query document.
 */
export function createDeniedWorkbenchQueryScope(
  reason: unknown = new DOMException(
    'Workbench scope access denied',
    'AbortError',
  ),
): WorkbenchQueryScope {
  const signal = AbortSignal.abort(reason);
  const prefix = Object.freeze([
    'allrice-workbench',
    '__denied__',
    ++deniedScopeSeq,
  ] as const);
  const resources = new Map<string, ReturnType<typeof createResource>>();
  let sequence = 0;
  const nextGeneration = () => ++sequence;
  const rejectAborted = () => Promise.reject(signal.reason);
  const scope: WorkbenchQueryScope = Object.freeze({
    signal,
    get denialRevision() {
      return 1;
    },
    denyLogin() {},
    fetch: rejectAborted,
    prefetch: rejectAborted,
    prefetchInfinite: rejectAborted,
    getData: () => undefined,
    getDataUpdatedAt: () => undefined,
    setData: rejectAborted,
    setResourceData: rejectAborted,
    revalidate: rejectAborted,
    revalidateResource: rejectAborted,
    async cancel() {},
    clearKeyData() {},
    clearData() {},
    clearResourceData() {},
    evict: rejectAborted,
    evictResource() {},
    invalidate: rejectAborted,
    evictAll() {},
    createLru(maxEntries = DEFAULT_PREVIEW_LRU_LIMIT) {
      if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
        throw new RangeError('Workbench LRU maxEntries must be >= 1');
      }
      return Object.freeze({
        maxEntries,
        touch() {
          signal.throwIfAborted();
        },
        delete() {},
        deleteMatching() {},
        has: () => false,
        fetch: rejectAborted,
        size: () => 0,
        keys: () => [],
        clear() {},
      });
    },
    subscribe: () => () => undefined,
  });
  bindings.set(scope, {
    prefix,
    resources,
    client: DENIED_QUERY_CLIENT,
    nextGeneration,
    denialRevision: () => 1,
    subscribeDenial: () => () => undefined,
    active: () => false,
    subscribe: () => () => undefined,
    Provider({ children }) {
      return (
        <QueryClientProvider client={DENIED_QUERY_CLIENT}>
          <ScopeContext.Provider value={scope}>
            {children}
          </ScopeContext.Provider>
        </QueryClientProvider>
      );
    },
  });
  return scope;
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

function createDenialGuardedPlaceholderData(
  client: QueryClient,
  prefix: readonly WorkbenchKeyPart[],
  denialRevision: number,
) {
  return <TData,>(
    previousData: TData | undefined,
    previousQuery:
      | {
          readonly queryHash: string;
          readonly queryKey: readonly unknown[];
          readonly meta?: Record<string, unknown>;
        }
      | undefined,
  ): TData | undefined => {
    if (previousData === undefined || !previousQuery) return undefined;
    const live = client.getQueryCache().get(previousQuery.queryHash);
    if (!live || live !== previousQuery) return undefined;
    if (
      !Array.isArray(previousQuery.queryKey) ||
      !prefix.every((part, index) => previousQuery.queryKey[index] === part)
    )
      return undefined;
    const getRev = previousQuery.meta?.workbenchDataDenialRevision as
      (() => number) | undefined;
    if (typeof getRev !== 'function' || getRev() !== denialRevision)
      return undefined;
    return previousData;
  };
}

// TanStack's React hooks retain their first observer for the component lifetime.
// A panel can survive a document change. Subscribe to a new public observer
// for each client, while retaining its placeholder history within one client.
function useObserverSubscription(observer: {
  subscribe(listener: () => void): () => void;
  updateResult(): void;
  getCurrentResult(): unknown;
}) {
  const subscribe = useCallback(
    (notify: () => void) => {
      const unsubscribe = observer.subscribe(notifyManager.batchCalls(notify));
      observer.updateResult();
      return unsubscribe;
    },
    [observer],
  );
  const snapshot = () => observer.getCurrentResult();
  useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** The read contract deliberately uses the admitted scope and the current key. */
export function useWorkbenchQuery<T, Selected = T>(
  request: WorkbenchRead<T>,
  select?: (data: T) => Selected,
  scopeOverride?: WorkbenchQueryScope,
) {
  const inherited = useContext(ScopeContext);
  const scope = scopeOverride ?? inherited;
  if (!scope) throw new Error('Workbench queries need an admitted scope');
  const binding = getBinding(scope);
  const scopeActive = useSyncExternalStore(
    binding.subscribe,
    binding.active,
    binding.active,
  );
  const denialRevision = useSyncExternalStore(
    binding.subscribeDenial,
    binding.denialRevision,
    binding.denialRevision,
  );
  const resource = resourceFor(scope, request.resource, request.params ?? []);
  const generation = useSyncExternalStore(
    resource.subscribe,
    resource.snapshot,
    resource.snapshot,
  );
  const paramsKey = JSON.stringify(request.params ?? []);
  const initialSeedRef = useRef<{
    scope: WorkbenchQueryScope;
    resource: string;
    paramsKey: string;
    denialRevision: number;
    generationKey: readonly WorkbenchKeyPart[];
  } | null>(null);
  let allowInitialData = false;
  if (scopeActive && request.initialData !== undefined) {
    const prev = initialSeedRef.current;
    if (
      !prev ||
      prev.scope !== scope ||
      prev.resource !== request.resource ||
      prev.paramsKey !== paramsKey
    ) {
      initialSeedRef.current = {
        scope,
        resource: request.resource,
        paramsKey,
        denialRevision,
        generationKey: generation.key,
      };
      allowInitialData = true;
    } else {
      allowInitialData =
        prev.denialRevision === denialRevision &&
        prev.generationKey === generation.key;
    }
  } else if (request.initialData === undefined) {
    initialSeedRef.current = null;
  }
  const placeholderData = useMemo(
    () =>
      request.keepPreviousData && scopeActive
        ? createDenialGuardedPlaceholderData(
            binding.client,
            binding.prefix,
            denialRevision,
          )
        : undefined,
    [request.keepPreviousData, scopeActive, scope, binding, denialRevision],
  );
  const enabled =
    scopeActive && request.enabled !== false && !generation.signal.aborted;
  const client = binding.client;
  const options = client.defaultQueryOptions<T, Error, Selected, T>({
    ...optionsFor(request, generation, { allowInitialData }),
    _optimisticResults: 'optimistic',
    placeholderData,
    enabled,
    select,
  });
  const observer = useMemo(
    () => new QueryObserver<T, Error, Selected>(client, options),
    [client],
  );
  const { data, error, status, fetchStatus, isPending, isFetching, refetch } =
    observer.getOptimisticResult(options);
  useEffect(() => observer.setOptions(options), [observer, options]);
  useObserverSubscription(observer);
  return {
    data: scopeActive ? data : undefined,
    error: scopeActive ? error : null,
    status: scopeActive ? status : ('pending' as const),
    fetchStatus: scopeActive ? fetchStatus : ('idle' as const),
    isPending: scopeActive ? isPending : false,
    isFetching: scopeActive ? isFetching : false,
    refetch: useCallback(
      (...args: Parameters<typeof refetch>) =>
        !scopeActive || generation.signal.aborted
          ? Promise.resolve()
          : refetch(...args),
      [scopeActive, generation, refetch],
    ),
  };
}

/** Cursor-paginated SWR read bound to an admitted workbench query scope. */
export function useWorkbenchInfiniteQuery<TPage, TPageParam = string | null>(
  request: WorkbenchInfiniteRead<TPage, TPageParam>,
  scopeOverride?: WorkbenchQueryScope,
) {
  const inherited = useContext(ScopeContext);
  const scope = scopeOverride ?? inherited;
  if (!scope) throw new Error('Workbench queries need an admitted scope');
  const binding = getBinding(scope);
  const scopeActive = useSyncExternalStore(
    binding.subscribe,
    binding.active,
    binding.active,
  );
  const denialRevision = useSyncExternalStore(
    binding.subscribeDenial,
    binding.denialRevision,
    binding.denialRevision,
  );
  const resource = resourceFor(scope, request.resource, request.params ?? []);
  const generation = useSyncExternalStore(
    resource.subscribe,
    resource.snapshot,
    resource.snapshot,
  );
  const placeholderData = useMemo(
    () =>
      request.keepPreviousData && scopeActive
        ? createDenialGuardedPlaceholderData(
            binding.client,
            binding.prefix,
            denialRevision,
          )
        : undefined,
    [request.keepPreviousData, scopeActive, scope, binding, denialRevision],
  );
  const enabled =
    scopeActive && request.enabled !== false && !generation.signal.aborted;
  type Pages = InfiniteData<TPage, TPageParam>;
  const client = binding.client;
  const input = infiniteOptionsFor(request, generation);
  // defaultQueryOptions returns the ordinary query function type. Keep the
  // public infinite observer's page-aware options, including its queryFn.
  const { queryHash, refetchOnReconnect, throwOnError } =
    client.defaultQueryOptions<
      TPage,
      Error,
      Pages,
      Pages,
      readonly unknown[],
      TPageParam
    >({
      ...input,
      placeholderData,
      enabled,
    });
  const options = {
    ...input,
    _optimisticResults: 'optimistic' as const,
    placeholderData,
    enabled,
    queryHash,
    refetchOnReconnect,
    throwOnError,
  };
  const observer = useMemo(
    () =>
      new InfiniteQueryObserver<
        TPage,
        Error,
        Pages,
        readonly unknown[],
        TPageParam
      >(client, options),
    [client],
  );
  const result = observer.getOptimisticResult(options);
  useEffect(() => observer.setOptions(options), [observer, options]);
  useObserverSubscription(observer);
  return {
    data: scopeActive ? result.data : undefined,
    error: scopeActive ? result.error : null,
    status: scopeActive ? result.status : ('pending' as const),
    fetchStatus: scopeActive ? result.fetchStatus : ('idle' as const),
    isPending: scopeActive ? result.isPending : false,
    isFetching: scopeActive ? result.isFetching : false,
    isFetchingNextPage: scopeActive ? result.isFetchingNextPage : false,
    hasNextPage: scopeActive ? result.hasNextPage : false,
    fetchNextPage: useCallback(
      (...args: Parameters<typeof result.fetchNextPage>) =>
        !scopeActive || generation.signal.aborted
          ? Promise.resolve()
          : result.fetchNextPage(...args),
      [scopeActive, generation, result.fetchNextPage],
    ),
    refetch: useCallback(
      (...args: Parameters<typeof result.refetch>) =>
        !scopeActive || generation.signal.aborted
          ? Promise.resolve()
          : result.refetch(...args),
      [scopeActive, generation, result.refetch],
    ),
  };
}
