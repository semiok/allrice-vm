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
    reads: Map<string, AbortController>;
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

function optionsFor<T>(scope: WorkbenchQueryScope, request: WorkbenchRead<T>) {
  const { prefix, reads } = getBinding(scope);
  const queryKey = resourceKey(prefix, request.resource, request.params ?? []);
  return {
    queryKey,
    staleTime: request.staleTime,
    // Mounting and unmounting observers does not own the lifetime of a shared
    // read. The admitted scope and exact invalidation own its cancellation.
    async queryFn() {
      scope.signal.throwIfAborted();
      const key = JSON.stringify(queryKey);
      const read = new AbortController();
      reads.set(key, read);
      const lifetime = AbortSignal.any([scope.signal, read.signal]);
      try {
        const value = await request.read(lifetime);
        lifetime.throwIfAborted();
        return value;
      } finally {
        if (reads.get(key) === read) reads.delete(key);
      }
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
    defaultOptions: { queries: { retry: false } },
  });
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
  let admission = 0;
  signal.addEventListener(
    'abort',
    () => {
      scopes.clear();
      client.clear();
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

      const prefix = [...addressKey, ++admission] as const;
      const retire = new AbortController();
      const lifetime = AbortSignal.any([signal, authority, retire.signal]);
      const reads = new Map<string, AbortController>();
      const scope: WorkbenchQueryScope = Object.freeze({
        signal: lifetime,
        async fetch<T>(read: WorkbenchRead<T>) {
          lifetime.throwIfAborted();
          const data = await client.fetchQuery(optionsFor(scope, read));
          lifetime.throwIfAborted();
          return data;
        },
        prefetch<T>(read: WorkbenchRead<T>) {
          lifetime.throwIfAborted();
          return client.prefetchQuery(optionsFor(scope, read));
        },
        async invalidate(resource: string, ...params: KeyPart[]) {
          lifetime.throwIfAborted();
          const queryKey = resourceKey(prefix, resource, params);
          const filter = { queryKey, exact: true };
          const prior = reads.get(JSON.stringify(queryKey));
          const cancelled = client.cancelQueries(filter);
          const refreshed = client.invalidateQueries(filter);
          prior?.abort();
          await Promise.all([cancelled, refreshed]);
          lifetime.throwIfAborted();
        },
      });
      bindings.set(scope, {
        prefix,
        reads,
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
          reads.clear();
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
  const { data, error, status, fetchStatus, isPending, isFetching } = useQuery({
    ...optionsFor(scope, request),
    enabled: !scope.signal.aborted,
    select,
  });
  return { data, error, status, fetchStatus, isPending, isFetching };
}
