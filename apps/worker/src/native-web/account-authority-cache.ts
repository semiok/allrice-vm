import { AsyncLocalStorage } from 'node:async_hooks';
import {
  sameDEntryAccountHost,
  type DEntryAccountHostKey,
  type DEntryAccountWorkbenchRoot,
} from '@allrice/contracts';
import {
  DataAccessError,
  matchesDEntryA2AuthorityHint,
  subscribeDEntryAccountRouteChanges,
  type DEntryAuthorityChange,
} from '@allrice/database';
import { createLinkedAbortSignal } from '@allrice/person-vm';
import { LRUCache } from 'lru-cache';
import { AccountAuthorityLeaseBusy } from '../d-entry/account-stream-authority.js';
import type { BusinessTransaction } from '../person-vm/production-dentry-business.js';
import { waitForPromptFact } from './prompt-observation.js';

const refreshMs = 650;
const expirationMs = 950;

export type AccountRouteScope = Readonly<{
  root: Readonly<
    Pick<
      DEntryAccountWorkbenchRoot,
      | 'organizationId'
      | 'workspaceId'
      | 'personId'
      | 'employeeInstanceId'
      | 'vmId'
    > &
      Partial<
        Pick<
          DEntryAccountWorkbenchRoot,
          'threadId' | 'nativeWorkspaceId' | 'nativeSessionId'
        >
      >
  >;
  loginId: string;
  host: DEntryAccountHostKey;
  jobId: string;
}>;

export type AccountRoutePreparation = Readonly<{
  loginDeadline: number;
  employeeId: string | null;
}>;

/** This query proves loss of the original login alone. A bound browser
 * separately determines whether the subject was also withdrawn. */
export class AccountWorkbenchCarrierLoginDenied extends DataAccessError {
  constructor() {
    super('authentication_required');
  }
}

type Prepared = Readonly<{
  scope: AccountRouteScope;
  facts: AccountRoutePreparation;
  readAt: number;
}>;

function routeKey({ root, loginId, host, jobId }: AccountRouteScope) {
  return JSON.stringify([
    root.organizationId,
    root.workspaceId,
    root.personId,
    root.employeeInstanceId,
    root.threadId,
    root.nativeWorkspaceId,
    root.nativeSessionId,
    root.vmId,
    loginId,
    host.organizationId,
    host.personId,
    host.vmId,
    host.instanceId,
    host.leaseEpoch,
    host.generation,
    jobId,
  ]);
}

function matches(
  change: DEntryAuthorityChange,
  { root, loginId }: AccountRouteScope,
  employeeId?: string | null,
) {
  if (change.table === 'allrice_d_entry_a2_revocation_freezes')
    return matchesDEntryA2AuthorityHint(change, { ...root, employeeId });
  switch (change.table) {
    case 'allrice_sessions':
      return change.id === loginId;
    case 'allrice_users':
      return change.id === root.personId;
    case 'allrice_organizations':
      return change.id === root.organizationId;
    case 'allrice_workspaces':
      return change.id === root.workspaceId;
  }
  if (change.organizationId && change.organizationId !== root.organizationId)
    return false;
  if (change.workspaceId && change.workspaceId !== root.workspaceId)
    return false;
  if (change.personId && change.personId !== root.personId) return false;
  switch (change.table) {
    case 'allrice_chat_sessions':
      return change.id === root.threadId;
    case 'allrice_employee_instances':
      return change.id === root.employeeInstanceId;
    case 'allrice_employee_assignments':
    case 'allrice_settings':
    case 'allrice_d_entry_account_hosts':
    case 'person_virtual_machines':
      return true;
    default:
      return false;
  }
}

type CarrierRead = (
  signal: AbortSignal,
  read: (tx: BusinessTransaction, active: AbortSignal) => Promise<void>,
) => Promise<void>;

const workbenchRoute = new AsyncLocalStorage<
  | { kind: 'preparation'; scope: AccountRouteScope; current(): boolean }
  | {
      kind: 'carrier';
      scope: AccountRouteScope;
      active: boolean;
      read: CarrierRead;
    }
>();

/** Only the already-bound, internal Workbench route can reuse this snapshot.
 * Each live owner and the eventual operation still have their own checks. */
export function hasPreparedAccountRoute(
  host: DEntryAccountHostKey,
  jobId: string,
) {
  const route = workbenchRoute.getStore();
  return (
    route?.kind === 'preparation' &&
    route.scope.jobId === jobId &&
    sameDEntryAccountHost(route.scope.host, host) &&
    route.current()
  );
}

/** Bind the final carrier check to a new primary read. The carrier still
 * checks its local owner and the exact persisted VM and Host. */
export async function withAccountWorkbenchCarrierRead<T>(
  scope: AccountRouteScope,
  read: CarrierRead,
  check: () => Promise<T>,
) {
  const frame = { kind: 'carrier' as const, scope, active: true, read };
  try {
    return await workbenchRoute.run(frame, check);
  } finally {
    frame.active = false;
  }
}

export function accountWorkbenchCarrierRead(
  host: DEntryAccountHostKey,
  jobId: string,
) {
  const route = workbenchRoute.getStore();
  if (
    route?.kind === 'carrier' &&
    route.active &&
    route.scope.jobId === jobId &&
    sameDEntryAccountHost(route.scope.host, host)
  )
    return route.read;
}

type Subscribe = typeof subscribeDEntryAccountRouteChanges;
type Observation = Awaited<ReturnType<Subscribe>>;
type Fill = {
  scope: AccountRouteScope;
  dirty: boolean;
  task: Promise<Prepared | null | undefined>;
};
type ListenerGeneration = {
  stop: AbortController;
  opening: Promise<Observation>;
  subscription?: Observation;
  fills: Map<string, Fill>;
};

/** A cache of preparation facts. LISTEN starts before the first snapshot,
 * and a fill joins the observed commit stream before publishing. */
export function createAccountAuthorityCache(
  lifetime: AbortSignal,
  subscribe: Subscribe = subscribeDEntryAccountRouteChanges,
  max = 512,
) {
  const entries = new LRUCache<string, Prepared>({
    max,
    ttl: expirationMs,
    allowStale: false,
  });
  const owned = new Set<Promise<unknown>>();
  const uses = new Set<{ entry: Prepared; dirty: AbortController }>();
  let current: ListenerGeneration | undefined;
  const closed = new AbortController();

  function own<T>(task: Promise<T>) {
    owned.add(task);
    const settled = () => owned.delete(task);
    void task.then(settled, settled);
    return task;
  }

  function retire(generation: ListenerGeneration, error: unknown) {
    if (generation !== current) return;
    current = undefined;
    entries.clear();
    generation.stop.abort(error);
    generation.subscription?.close();
  }

  function connect(): ListenerGeneration {
    if (current) return current;
    lifetime.throwIfAborted();
    closed.signal.throwIfAborted();
    const stop = new AbortController();
    const fills = new Map<string, Fill>();
    const generation: ListenerGeneration = {
      stop,
      fills,
      opening: own(
        Promise.resolve().then(async () => {
          const handle = await subscribe(
            stop.signal,
            (change) => {
              if (generation !== current) return;
              for (const [key, entry] of entries)
                if (matches(change, entry.scope, entry.facts.employeeId))
                  entries.delete(key);
              for (const pending of fills.values())
                if (matches(change, pending.scope)) pending.dirty = true;
              for (const { entry, dirty } of uses)
                if (matches(change, entry.scope, entry.facts.employeeId))
                  dirty.abort(new AccountAuthorityLeaseBusy());
            },
            (error) => retire(generation, error),
          );
          if (stop.signal.aborted) handle.close();
          stop.signal.throwIfAborted();
          generation.subscription = handle;
          return handle;
        }),
      ),
    };
    current = generation;
    void generation.opening.catch((error: unknown) =>
      retire(generation, error),
    );
    return generation;
  }

  function retireCurrent() {
    if (current) retire(current, lifetime.reason);
  }
  lifetime.addEventListener('abort', retireCurrent, { once: true });

  function fill(
    generation: ListenerGeneration,
    subscription: Observation,
    key: string,
    address: AccountRouteScope,
    read: (
      scope: AccountRouteScope,
      signal: AbortSignal,
    ) => Promise<AccountRoutePreparation | null>,
  ) {
    const pending = generation.fills.get(key);
    if (pending) return pending.task;
    const scope = Object.freeze({
      ...address,
      host: Object.freeze({ ...address.host }),
      root: Object.freeze({ ...address.root }),
    });
    const signal = generation.stop.signal;
    const attempt: Fill = {
      scope,
      dirty: false,
      task: own(
        Promise.resolve().then(async () => {
          try {
            signal.throwIfAborted();
            const readAt = performance.now();
            const facts = await read(scope, signal);
            await subscription.throughCommit(signal);
            signal.throwIfAborted();
            if (attempt.dirty) return undefined;
            if (!facts) return null;
            const entry = Object.freeze({
              scope,
              facts: Object.freeze({ ...facts }),
              readAt,
            });
            entries.set(key, entry);
            return entry;
          } finally {
            generation.fills.delete(key);
          }
        }),
      ),
    };
    generation.fills.set(key, attempt);
    return attempt.task;
  }

  return {
    async withRoute<T>(
      address: AccountRouteScope,
      signal: AbortSignal,
      read: (
        scope: AccountRouteScope,
        active: AbortSignal,
      ) => Promise<AccountRoutePreparation | null>,
      route: (active: AbortSignal) => Promise<T>,
    ): Promise<T | null> {
      signal.throwIfAborted();
      const generation = connect();
      using listening = createLinkedAbortSignal([
        signal,
        generation.stop.signal,
      ]);
      const active = listening.signal;
      const subscription =
        generation.subscription ??
        (await waitForPromptFact(generation.opening, active));
      const key = routeKey(address);
      for (;;) {
        active.throwIfAborted();
        const cached = entries.get(key);
        const entry =
          cached &&
          performance.now() <
            Math.min(cached.readAt + refreshMs, cached.facts.loginDeadline)
            ? cached
            : await waitForPromptFact(
                fill(generation, subscription, key, address, read),
                active,
              );
        active.throwIfAborted();
        if (entry === null) return null;
        if (!entry || entries.peek(key) !== entry) continue;

        const dirty = new AbortController();
        const use = { entry, dirty };
        uses.add(use);
        using checking = createLinkedAbortSignal([active, dirty.signal]);
        const expiresAt = entry.readAt + expirationMs;
        // The cached login bound stops this attempt. Only a fresh check can
        // distinguish a login expiry from the conservative time window.
        const expiryError = new AccountAuthorityLeaseBusy();
        const deadline = Math.min(expiresAt, entry.facts.loginDeadline);
        const expiry = setTimeout(
          () => dirty.abort(expiryError),
          Math.ceil(deadline - performance.now()),
        ).unref();
        const assertCurrent = () => {
          checking.signal.throwIfAborted();
          if (performance.now() >= deadline) throw expiryError;
        };
        try {
          assertCurrent();
          const result = await workbenchRoute.run(
            {
              kind: 'preparation',
              scope: entry.scope,
              current() {
                if (!uses.has(use)) return false;
                assertCurrent();
                return true;
              },
            },
            () => route(checking.signal),
          );
          assertCurrent();
          return result;
        } finally {
          clearTimeout(expiry);
          uses.delete(use);
        }
      }
    },
    async close() {
      lifetime.removeEventListener('abort', retireCurrent);
      closed.abort(Error('D_ENTRY_ACCOUNT_ROUTE_CLOSED'));
      if (current) retire(current, closed.signal.reason);
      await Promise.allSettled([...owned]);
    },
  };
}
