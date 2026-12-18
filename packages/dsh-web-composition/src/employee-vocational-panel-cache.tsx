import type { EmployeeWorkbenchQueryHub } from './employee-account-workbench';
import {
  readVocationalCatalog,
  verifyVocationalPanelAccess,
  type VocationalCatalog,
  type VocationalSkillScope,
} from './employee-vocational-skills-http';

export type VocationalPanelRead =
  'skills' | 'brand-media' | 'team-task' | 'subagent' | 'industry-packs';

export function vocationalPluginVariant(
  roster: readonly string[],
  writable: boolean,
) {
  return JSON.stringify([writable, roster]);
}

export interface VocationalPanelCacheOptions {
  queryHub?: EmployeeWorkbenchQueryHub;
  freshMs?: number;
  lifetimeMs?: number;
}

export function panelReadStatus(error: unknown) {
  return error instanceof Error &&
    'status' in error &&
    typeof error.status === 'number'
    ? error.status
    : undefined;
}

export function panelReadDenied(error: unknown) {
  const status = panelReadStatus(error);
  return (
    panelReadAccessLoss(error) !== undefined ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 410
  );
}

export function panelReadAccessLoss(error: unknown) {
  const loss =
    error instanceof Error && 'panelAccessLoss' in error
      ? error.panelAccessLoss
      : undefined;
  return loss === 'login' || loss === 'workspace' || loss === 'employee'
    ? loss
    : undefined;
}

export function panelReadRetryable(error: unknown) {
  const status = panelReadStatus(error);
  return (
    status === 408 ||
    (status !== undefined && status >= 500) ||
    error instanceof TypeError ||
    (error instanceof DOMException && error.name === 'TimeoutError')
  );
}

const cacheLifetimeMs = 90_000;
export const vocationalPanelFreshMs = 2_000;
const maxEntries = 48;

function workspaceKey(scope: VocationalSkillScope) {
  return JSON.stringify([
    scope.organizationId,
    scope.personId,
    scope.loginSessionId,
    scope.workspaceId,
  ]);
}

function scopeKey(scope: VocationalSkillScope) {
  return JSON.stringify([employeeKey(scope), scope.threadId ?? null]);
}

function employeeKey(scope: VocationalSkillScope) {
  return JSON.stringify([workspaceKey(scope), scope.employeeInstanceId]);
}

function readKey(
  scope: VocationalSkillScope,
  resource: VocationalPanelRead,
  variant?: string,
) {
  return JSON.stringify([scopeKey(scope), resource, variant ?? null]);
}

type PanelReadAddress = {
  scope: string;
  employee: string;
  workspaceId: string;
  employeeInstanceId: string;
  resource: VocationalPanelRead;
  roster?: readonly string[];
};

type PanelRead = PanelReadAddress & {
  key: string;
  controller: AbortController;
  result: Promise<unknown>;
  discard: boolean;
};

function waitForRead<T>(result: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  let stop: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
  });
  return Promise.race([result, cancelled]).finally(() =>
    signal.removeEventListener('abort', stop),
  );
}

/** Lives with the authenticated workbench. Cached projections carry no write
 * authority, and private values never leave this document's memory. */
export class VocationalPanelCache {
  readonly freshMs: number;
  readonly #lifetimeMs: number;
  readonly #queryHub?: EmployeeWorkbenchQueryHub;
  #entries = new Map<
    string,
    PanelReadAddress & {
      value: unknown;
      receivedAt: number;
    }
  >();
  #requests = new Set<PanelRead>();
  #listeners = new Set<() => void>();
  #denied = new Set<string>();
  #deniedEmployees = new Set<string>();
  #deniedWorkspaces = new Set<string>();
  #unqualifiedPluginRosters = new Set<string>();
  #revision = 0;
  #skillRevision = 0;
  #loginLost = false;
  #resetEpoch = 0;
  #resourceEpochs = new Map<VocationalPanelRead, number>();
  #trackedScopes = new Map<
    string,
    { workspaceId: string; employeeInstanceId: string; keys: Set<string> }
  >();

  constructor(options?: VocationalPanelCacheOptions) {
    this.#queryHub = options?.queryHub;
    this.freshMs = options?.freshMs ?? vocationalPanelFreshMs;
    this.#lifetimeMs = Math.max(
      options?.lifetimeMs ?? cacheLifetimeMs,
      this.freshMs * 2,
    );
    if (this.#queryHub) {
      const docSignal = this.#queryHub.document.signal;
      if (docSignal.aborted) {
        this.#loginLost = true;
      } else {
        let lastAccessVersion = this.#queryHub.document.accessRevision();
        const stopAccess = this.#queryHub.document.subscribeAccess(() => {
          const hub = this.#queryHub;
          if (!hub) return;
          const nextAccessVersion = hub.document.accessRevision();
          const accessChanged = nextAccessVersion !== lastAccessVersion;
          lastAccessVersion = nextAccessVersion;
          if (hub.document.signal.aborted || hub.document.isDenied({})) {
            this.#loginLost = true;
            this.invalidate();
            this.#revision++;
            for (const listener of this.#listeners) listener();
            return;
          }
          let purged = false;
          for (const [key, entry] of this.#entries) {
            if (this.#documentDenied(entry)) {
              this.#entries.delete(key);
              const queryScope = hub.peekEmployeeScope(
                entry.workspaceId,
                entry.employeeInstanceId,
                'vocational',
              );
              if (queryScope && !queryScope.signal.aborted)
                void queryScope.evict(key).catch(() => {});
              this.#trackedScopes.get(entry.employee)?.keys.delete(key);
              purged = true;
            }
          }
          for (const request of this.#requests) {
            if (this.#documentDenied(request)) {
              request.discard = true;
              request.controller.abort();
              purged = true;
            }
          }
          if (purged || accessChanged) {
            this.#revision++;
            for (const listener of this.#listeners) listener();
          }
        });
        docSignal.addEventListener(
          'abort',
          () => {
            stopAccess();
            this.#loginLost = true;
            this.reset();
          },
          { once: true },
        );
      }
    }
  }

  #deniedRoster(workspaceId: string, roster?: readonly string[]) {
    const document = this.#queryHub?.document;
    return (
      document &&
      roster?.some((employeeInstanceId) =>
        document.isDenied({
          workspaceId,
          employeeInstanceId,
          moduleId: 'vocational',
        }),
      )
    );
  }

  #documentDenied(entry: PanelReadAddress) {
    return (
      this.#queryHub?.document.isDenied({
        workspaceId: entry.workspaceId,
        employeeInstanceId: entry.employeeInstanceId,
        moduleId: 'vocational',
        scopeKey: entry.scope,
      }) || this.#deniedRoster(entry.workspaceId, entry.roster)
    );
  }

  #openQueryScope(scope: VocationalSkillScope) {
    if (!this.#queryHub || this.#queryHub.document.signal.aborted)
      return undefined;
    try {
      return this.#queryHub.openEmployeeScope(
        scope.workspaceId,
        scope.employeeInstanceId,
        'vocational',
      );
    } catch {
      return undefined;
    }
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  revision = () => this.#revision;

  skillRevision = () => this.#skillRevision;
  skillsChanged = () => {
    this.invalidate('skills');
    this.#skillRevision++;
    for (const listener of this.#listeners) listener();
  };

  blocked(scope: VocationalSkillScope) {
    if (
      this.#loginLost ||
      this.#deniedWorkspaces.has(workspaceKey(scope)) ||
      this.#deniedEmployees.has(employeeKey(scope)) ||
      this.#denied.has(scopeKey(scope))
    )
      return true;
    if (this.#queryHub) {
      if (this.#queryHub.document.signal.aborted) return true;
      if (
        this.#queryHub.document.isDenied({
          workspaceId: scope.workspaceId,
          employeeInstanceId: scope.employeeInstanceId,
          moduleId: 'vocational',
          scopeKey: scopeKey(scope),
        })
      )
        return true;
    }
    return false;
  }

  hasReads(scope: VocationalSkillScope) {
    if (!scope.loginSessionId || this.blocked(scope)) return false;
    const key = scopeKey(scope);
    for (const entry of this.#entries.values())
      if (
        entry.scope === key &&
        Date.now() - entry.receivedAt < this.#lifetimeMs
      )
        return true;
    for (const request of this.#requests)
      if (request.scope === key && !request.controller.signal.aborted)
        return true;
    const tracked = this.#trackedScopes.get(employeeKey(scope));
    if (tracked && this.#queryHub) {
      const queryScope = this.#queryHub.peekEmployeeScope(
        scope.workspaceId,
        scope.employeeInstanceId,
        'vocational',
      );
      if (queryScope && !queryScope.signal.aborted) {
        for (const entryKey of tracked.keys) {
          let entryScope: unknown;
          try {
            const parsed = JSON.parse(entryKey) as unknown;
            entryScope = Array.isArray(parsed) ? parsed[0] : undefined;
          } catch {
            entryScope = undefined;
          }
          if (entryScope !== key) continue;
          const updatedAt = queryScope.getDataUpdatedAt(entryKey);
          if (
            updatedAt !== undefined &&
            Date.now() - updatedAt < this.#lifetimeMs
          )
            return true;
        }
      }
    }
    return false;
  }

  get<T>(
    scope: VocationalSkillScope,
    resource: VocationalPanelRead,
    variant?: string,
  ) {
    if (!scope.loginSessionId || this.blocked(scope)) return undefined;
    const key = readKey(scope, resource, variant);
    const entry = this.#entries.get(key);
    if (entry && Date.now() - entry.receivedAt < this.#lifetimeMs)
      return entry.value as T;
    const queryScope = this.#queryHub?.peekEmployeeScope(
      scope.workspaceId,
      scope.employeeInstanceId,
      'vocational',
    );
    if (queryScope && !queryScope.signal.aborted) {
      const updatedAt = queryScope.getDataUpdatedAt(key);
      if (
        updatedAt !== undefined &&
        Date.now() - updatedAt < this.#lifetimeMs
      ) {
        return queryScope.getData<T>(key);
      }
    }
    return undefined;
  }

  #freshEntry(key: string) {
    const entry = this.#entries.get(key);
    return entry && Date.now() - entry.receivedAt < this.freshMs
      ? entry
      : undefined;
  }

  hasFresh(
    scope: VocationalSkillScope,
    resource: VocationalPanelRead,
    variant?: string,
  ) {
    return (
      !!scope.loginSessionId &&
      !this.blocked(scope) &&
      this.#freshEntry(readKey(scope, resource, variant)) !== undefined
    );
  }

  async verifyOpening(scope: VocationalSkillScope, lifetime: AbortSignal) {
    if (
      !scope.loginSessionId ||
      this.hasFresh(scope, 'skills') ||
      this.#pendingRead(readKey(scope, 'skills'))
    ) {
      // A retained value or an earlier prefetch cannot prove today's Cookie.
      return this.checkAccess(scope, lifetime);
    }

    const cached = this.get<VocationalCatalog>(scope, 'skills');
    const hadReads = this.hasReads(scope);
    // A GET started by this opening carries the same expected login and
    // viewer, and the handler rechecks current authority before delivery.
    await this.load(scope, 'skills', lifetime, async (active) => {
      const current = await readVocationalCatalog(scope, active);
      active.throwIfAborted();
      if (
        cached
          ? cached.canManageModules !== current.canManageModules
          : hadReads && !current.canManageModules
      ) {
        this.invalidate(
          'brand-media',
          'team-task',
          'subagent',
          'industry-packs',
        );
      }
      return current;
    });
  }

  async checkAccess(scope: VocationalSkillScope, lifetime: AbortSignal) {
    // Each opening requalifies its own Cookie even during an earlier hover.
    const revision = this.#revision;
    const bounded = AbortSignal.any([lifetime, AbortSignal.timeout(8_000)]);
    const { readOnly } = await verifyVocationalPanelAccess(
      scope,
      bounded,
    ).catch((failure: unknown) => {
      if (!lifetime.aborted && revision === this.#revision)
        this.readFailed(scope, 'skills', failure);
      throw failure;
    });
    lifetime.throwIfAborted();
    if (revision !== this.#revision)
      throw new DOMException('Superseded', 'AbortError');
    const catalog = this.get<VocationalCatalog>(scope, 'skills');
    if (
      catalog
        ? catalog.canManageModules === readOnly
        : readOnly && this.hasReads(scope)
    )
      this.invalidateAuthority();
  }

  invalidate(...resources: VocationalPanelRead[]) {
    if (!resources.length) {
      this.#resetEpoch += 1;
    } else {
      for (const resource of resources) {
        this.#resourceEpochs.set(
          resource,
          (this.#resourceEpochs.get(resource) ?? 0) + 1,
        );
      }
    }
    for (const [key, entry] of this.#entries) {
      if (!resources.length || resources.includes(entry.resource)) {
        this.#entries.delete(key);
      }
    }
    for (const request of this.#requests) {
      if (resources.length && !resources.includes(request.resource)) continue;
      request.controller.abort();
    }
    if (this.#queryHub && !this.#queryHub.document.signal.aborted) {
      if (!resources.length) {
        this.#queryHub.document.evictModule('vocational');
      } else {
        for (const key of this.#trackedScopes.values()) {
          const queryScope = this.#queryHub.peekEmployeeScope(
            key.workspaceId,
            key.employeeInstanceId,
            'vocational',
          );
          if (!queryScope || queryScope.signal.aborted) continue;
          for (const entryKey of [...key.keys]) {
            let entryResource: unknown;
            try {
              const parsed = JSON.parse(entryKey) as unknown;
              entryResource = Array.isArray(parsed) ? parsed[1] : undefined;
            } catch {
              entryResource = undefined;
            }
            if (
              typeof entryResource === 'string' &&
              resources.includes(entryResource as VocationalPanelRead)
            ) {
              void queryScope.evict(entryKey).catch(() => {});
              key.keys.delete(entryKey);
            }
          }
        }
      }
    }
  }

  invalidateAuthority() {
    this.invalidate();
    this.#revision++;
    for (const listener of this.#listeners) listener();
  }

  restrictPluginRoster(scope: VocationalSkillScope) {
    // A batch rejection establishes uncertainty about the roster. Retire its
    // projections before the next panel opening requalifies the anchor.
    this.#unqualifiedPluginRosters.add(workspaceKey(scope));
    this.invalidate('brand-media', 'team-task', 'subagent');
    this.#revision++;
    for (const listener of this.#listeners) listener();
  }

  canReadPluginEmployee(
    scope: VocationalSkillScope,
    employeeInstanceId: string,
  ) {
    if (employeeInstanceId === scope.employeeInstanceId)
      return !this.blocked(scope);
    return (
      !this.#unqualifiedPluginRosters.has(workspaceKey(scope)) &&
      !this.blocked({ ...scope, employeeInstanceId, threadId: undefined })
    );
  }

  reset() {
    this.#denied.clear();
    this.#deniedEmployees.clear();
    this.#deniedWorkspaces.clear();
    this.#unqualifiedPluginRosters.clear();
    this.#trackedScopes.clear();
    this.invalidateAuthority();
  }

  readFailed(
    scope: VocationalSkillScope,
    resource: VocationalPanelRead,
    error: unknown,
  ) {
    if (!panelReadDenied(error)) return;
    const loss = panelReadAccessLoss(error);
    if (
      loss === 'login' ||
      panelReadStatus(error) === 401 ||
      panelReadStatus(error) === 410
    ) {
      this.#loginLost = true;
      this.#queryHub?.document.denyScope('login');
      this.reset();
    } else if (
      loss === 'workspace' ||
      loss === 'employee' ||
      panelReadStatus(error) === 403
    ) {
      this.invalidate();
      if (loss === 'workspace') {
        this.#deniedWorkspaces.add(workspaceKey(scope));
        this.#queryHub?.document.denyScope('workspace', {
          workspaceId: scope.workspaceId,
        });
      } else if (loss === 'employee') {
        this.#deniedEmployees.add(employeeKey(scope));
        this.#queryHub?.document.denyScope('employee', {
          workspaceId: scope.workspaceId,
          employeeInstanceId: scope.employeeInstanceId,
        });
      } else {
        this.#denied.add(scopeKey(scope));
        this.#queryHub?.document.denyScope('scope', {
          workspaceId: scope.workspaceId,
          employeeInstanceId: scope.employeeInstanceId,
          moduleId: 'vocational',
          scopeKey: scopeKey(scope),
        });
      }
      this.#revision++;
      for (const listener of this.#listeners) listener();
    } else if (resource === 'skills') {
      this.invalidate();
      this.#denied.add(scopeKey(scope));
      this.#queryHub?.document.denyScope('scope', {
        workspaceId: scope.workspaceId,
        employeeInstanceId: scope.employeeInstanceId,
        moduleId: 'vocational',
        scopeKey: scopeKey(scope),
      });
      this.#revision++;
      for (const listener of this.#listeners) listener();
    } else this.invalidate(resource);
  }

  async load<T>(
    scope: VocationalSkillScope,
    resource: VocationalPanelRead,
    signal: AbortSignal,
    read: (signal: AbortSignal) => Promise<T>,
    options?: {
      revalidate?: true;
      variant?: string;
      store?: false;
      roster?: readonly string[];
    },
  ): Promise<T> {
    signal.throwIfAborted();
    if (
      this.blocked(scope) ||
      options?.roster?.some((id) => !this.canReadPluginEmployee(scope, id))
    )
      throw new DOMException('Access lost', 'AbortError');
    const key = readKey(scope, resource, options?.variant);
    // A consumer may leave the tab while the document still owns this read.
    // Keep the producer available so the next consumer joins the same request.
    if (scope.loginSessionId) {
      const pending = this.#pendingRead(key);
      if (pending) return waitForRead(pending.result as Promise<T>, signal);
      const entry = this.#freshEntry(key);
      if (!options?.revalidate && entry) return entry.value as T;
    }
    const request: PanelRead = {
      key,
      scope: scopeKey(scope),
      resource,
      employee: employeeKey(scope),
      workspaceId: scope.workspaceId,
      employeeInstanceId: scope.employeeInstanceId,
      roster: options?.roster,
      controller: new AbortController(),
      discard: false,
      result: Promise.resolve().then(() =>
        this.#read(scope, request, read, options?.store !== false),
      ),
    };
    this.#requests.add(request);
    return waitForRead(request.result as Promise<T>, signal);
  }

  #pendingRead(key: string) {
    for (const request of this.#requests)
      if (
        request.key === key &&
        !request.discard &&
        !request.controller.signal.aborted
      )
        return request;
  }

  async #read<T>(
    scope: VocationalSkillScope,
    request: PanelRead,
    read: (signal: AbortSignal) => Promise<T>,
    store: boolean,
  ) {
    const { key, resource, employee, controller } = request;
    const capturedResetEpoch = this.#resetEpoch;
    const capturedResourceEpoch = this.#resourceEpochs.get(resource) ?? 0;
    const deadline = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(8_000),
    ]);
    try {
      deadline.throwIfAborted();
      const value = await waitForRead(read(deadline), deadline);
      deadline.throwIfAborted();
      // Monotonic writeEpoch guard: drop responses superseded by an intervening
      // write, invalidation, or access-loss eviction (P0-2).
      if (
        request.discard ||
        capturedResetEpoch !== this.#resetEpoch ||
        capturedResourceEpoch !== (this.#resourceEpochs.get(resource) ?? 0) ||
        this.blocked(scope)
      )
        throw new DOMException('Superseded', 'AbortError');
      if (scope.loginSessionId && store) {
        this.#entries.delete(key);
        this.#entries.set(key, {
          scope: request.scope,
          employee,
          workspaceId: scope.workspaceId,
          employeeInstanceId: scope.employeeInstanceId,
          roster: request.roster,
          resource,
          value,
          receivedAt: Date.now(),
        });
        const queryScope = this.#openQueryScope(scope);
        if (queryScope && !queryScope.signal.aborted) {
          void queryScope.setData(key, value).catch(() => {});
          let tracked = this.#trackedScopes.get(employee);
          if (!tracked) {
            tracked = {
              workspaceId: scope.workspaceId,
              employeeInstanceId: scope.employeeInstanceId,
              keys: new Set(),
            };
            this.#trackedScopes.set(employee, tracked);
          }
          tracked.keys.add(key);
        }
        if (this.#entries.size > maxEntries) {
          const oldest = this.#entries.entries().next().value;
          if (oldest) {
            const [oldestKey, oldestEntry] = oldest;
            this.#entries.delete(oldestKey);
            const oldestTracked = this.#trackedScopes.get(oldestEntry.employee);
            oldestTracked?.keys.delete(oldestKey);
            const oldestScope = this.#queryHub?.peekEmployeeScope(
              oldestEntry.workspaceId,
              oldestEntry.employeeInstanceId,
              'vocational',
            );
            if (oldestScope && !oldestScope.signal.aborted) {
              void oldestScope.evict(oldestKey).catch(() => {});
            }
          }
        }
      }
      return value;
    } catch (error) {
      if (!controller.signal.aborted) {
        if (!request.discard && !panelReadRetryable(error)) {
          this.#entries.delete(key);
          const queryScope = this.#queryHub?.peekEmployeeScope(
            scope.workspaceId,
            scope.employeeInstanceId,
            'vocational',
          );
          if (queryScope && !queryScope.signal.aborted)
            void queryScope.evict(key).catch(() => {});
        }
        this.readFailed(scope, resource, error);
      }
      throw error;
    } finally {
      this.#requests.delete(request);
    }
  }
}
