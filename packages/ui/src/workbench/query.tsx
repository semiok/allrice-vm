'use client';

import {
  QueryClient,
  QueryClientProvider,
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

type KeyPart = string | number | boolean | null;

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
  prefix: readonly KeyPart[],
  resource: string,
  params: readonly KeyPart[],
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
  ...params: KeyPart[]
) {
  return resourceKey(prefixFor(document, address), resource, params);
}

export interface WorkbenchRead<T> {
  resource: string;
  params?: readonly KeyPart[];
  read(signal: AbortSignal): Promise<T>;
  staleTime?: number;
}

export interface WorkbenchQueryScope {
  readonly signal: AbortSignal;
  fetch<T>(read: WorkbenchRead<T>): Promise<T>;
  prefetch<T>(read: WorkbenchRead<T>): Promise<void>;
  invalidate(resource: string, ...params: KeyPart[]): Promise<void>;
}

export interface WorkbenchQueryDocument {
  readonly signal: AbortSignal;
  openScope(
    address: WorkbenchQueryAddress,
    authority: AbortSignal,
  ): WorkbenchQueryScope;
  dispose(): void;
}

const ScopeContext = createContext<WorkbenchQueryScope | null>(null);
const bindings = new WeakMap<
  WorkbenchQueryScope,
  {
    prefix: readonly KeyPart[];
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
  key: readonly KeyPart[];
  signal: AbortSignal;
  collectIfCurrent(): void;
}

function createResource(
  key: readonly KeyPart[],
  authority: AbortSignal,
  client: QueryClient,
  nextGeneration: () => number,
  forget: () => void,
) {
  let retirement = new AbortController();
  const listeners = new Set<() => void>();
  function collectIfUnused() {
    if (!listeners.size && !client.getQueryState(current.key)) forget();
  }
  function generation(): ResourceGeneration {
    const versionedKey = [...key, nextGeneration()] as const;
    return {
      key: versionedKey,
      signal: AbortSignal.any([authority, retirement.signal]),
      collectIfCurrent() {
        if (current.key === versionedKey) collectIfUnused();
      },
    };
  }
  let current = generation();
  return {
    snapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        collectIfUnused();
      };
    },
    invalidate() {
      const previous = current;
      const retire = retirement;
      retirement = new AbortController();
      // Retire the cache key itself. A settled retryer can still commit its
      // result after cancellation and must only have access to the old key.
      current = generation();
      retire.abort();
      client.removeQueries({ queryKey: previous.key, exact: true });
      for (const listener of [...listeners]) listener();
      collectIfUnused();
    },
  };
}

function resourceFor(
  scope: WorkbenchQueryScope,
  resource: string,
  params: readonly KeyPart[],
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
    meta: { collectWorkbenchResource: generation.collectIfCurrent },
    // Mounting and unmounting observers does not own the lifetime of a shared
    // read. The admitted scope and exact invalidation own its cancellation.
    async queryFn() {
      generation.signal.throwIfAborted();
      const value = await request.read(generation.signal);
      generation.signal.throwIfAborted();
      return value;
    },
  };
}

/** Create exactly once for an admitted account document. The owner supplies
 * authority lifetimes and disposes the boundary when replacing the document. */
export function createWorkbenchQueryDocument(
  document: WorkbenchDocumentIdentity,
  authority: AbortSignal,
): WorkbenchQueryDocument {
  authority.throwIfAborted();
  const identity = { ...document };
  const controller = new AbortController();
  const signal = AbortSignal.any([authority, controller.signal]);
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        networkMode: 'always',
        refetchOnReconnect: true,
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
        authority: AbortSignal;
        retire: AbortController;
        scope: WorkbenchQueryScope;
      };
    }
  >();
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
      unsubscribeCache();
      client.clear();
      client.unmount();
    },
    { once: true },
  );

  return Object.freeze({
    signal,
    openScope(address: WorkbenchQueryAddress, authority: AbortSignal) {
      signal.throwIfAborted();
      authority.throwIfAborted();
      const addressKey = prefixFor(identity, address);
      const revision = addressKey[8];
      const family = JSON.stringify(addressKey.slice(0, -1));
      const current = scopes.get(family);
      if (current && current.revision > revision)
        throw new RangeError('Stale workbench module revision');
      if (
        current?.revision === revision &&
        current.active?.authority === authority &&
        !current.active.scope.signal.aborted
      )
        return current.active.scope;

      const prefix = [...addressKey, nextGeneration()] as const;
      const retire = new AbortController();
      const lifetime = AbortSignal.any([signal, authority, retire.signal]);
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
        async invalidate(resource: string, ...params: KeyPart[]) {
          lifetime.throwIfAborted();
          resourceFor(scope, resource, params).invalidate();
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
      scopes.set(family, { revision, active: { authority, retire, scope } });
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
