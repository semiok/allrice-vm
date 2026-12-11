import type { EmployeeWorkbenchQueryHub } from './employee-account-workbench';
import type { VocationalSkillScope } from './employee-vocational-skills-http';

export type VocationalPanelRead =
  | 'skills'
  | 'workflows'
  | 'brand-media'
  | 'team-task'
  | 'subagent'
  | 'industry-packs';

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

function employeeResourceEpochKey(
  employee: string,
  resource: VocationalPanelRead,
) {
  return `${employee}\u0000${resource}`;
}

type PanelRead = {
  key: string;
  scope: string;
  employee: string;
  workspaceId: string;
  employeeInstanceId: string;
  resource: VocationalPanelRead;
  detail?: string;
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
    {
      scope: string;
      employee: string;
      workspaceId: string;
      employeeInstanceId: string;
      resource: VocationalPanelRead;
      value: unknown;
      receivedAt: number;
    }
  >();
  #requests = new Set<PanelRead>();
  #listeners = new Set<() => void>();
  #denied = new Set<string>();
  #deniedEmployees = new Set<string>();
  #deniedWorkspaces = new Set<string>();
  #revision = 0;
  #skillRevision = 0;
  #workflowRevision = 0;
  #withdrawalRevision = 0;
  #withdrawn = new Set<string>();
  #loginLost = false;
  #resetEpoch = 0;
  #resourceEpochs = new Map<VocationalPanelRead, number>();
  #employeeResourceEpochs = new Map<string, number>();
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
            if (
              hub.document.isDenied({
                workspaceId: entry.workspaceId,
                employeeInstanceId: entry.employeeInstanceId,
                moduleId: 'vocational',
                scopeKey: entry.scope,
              })
            ) {
              this.#entries.delete(key);
              purged = true;
            }
          }
          for (const request of this.#requests) {
            if (
              hub.document.isDenied({
                workspaceId: request.workspaceId,
                employeeInstanceId: request.employeeInstanceId,
                moduleId: 'vocational',
                scopeKey: request.scope,
              })
            ) {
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
        if (typeof window !== 'undefined') {
          window.addEventListener(
            'allrice:industry-pack-changed',
            () => this.invalidate('industry-packs'),
            { signal: docSignal },
          );
        }
      }
    }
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
  workflowRevision = () => this.#workflowRevision;

  withdrawalRevision = () => this.#withdrawalRevision;

  workflowWithdrawn(scope: VocationalSkillScope, detail: string) {
    const withdrawnKey = JSON.stringify([employeeKey(scope), detail]);
    if (this.#withdrawn.has(withdrawnKey)) return true;
    return (
      this.#queryHub?.document.isWithdrawn('workflow', withdrawnKey) ?? false
    );
  }

  skillsChanged = () => {
    this.invalidate('skills');
    this.#skillRevision++;
    for (const listener of this.#listeners) listener();
  };

  workflowsChanged = () => {
    this.invalidate('workflows');
    this.#workflowRevision++;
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

  reset() {
    this.invalidate();
    this.#denied.clear();
    this.#deniedEmployees.clear();
    this.#deniedWorkspaces.clear();
    this.#withdrawn.clear();
    this.#trackedScopes.clear();
    this.#revision++;
    for (const listener of this.#listeners) listener();
  }

  /** Do not cancel a pending authority reply when evicting an exact result. */
  forgetEmployeeResource(
    scope: VocationalSkillScope,
    resource: VocationalPanelRead,
  ) {
    const employee = employeeKey(scope);
    const epochKey = employeeResourceEpochKey(employee, resource);
    this.#employeeResourceEpochs.set(
      epochKey,
      (this.#employeeResourceEpochs.get(epochKey) ?? 0) + 1,
    );
    const queryScope = this.#queryHub?.peekEmployeeScope(
      scope.workspaceId,
      scope.employeeInstanceId,
      'vocational',
    );
    for (const [key, entry] of this.#entries) {
      if (entry.employee === employee && entry.resource === resource) {
        this.#entries.delete(key);
        if (queryScope && !queryScope.signal.aborted)
          void queryScope.evict(key).catch(() => {});
      }
    }
    for (const request of this.#requests)
      if (
        request.employee === employee &&
        request.resource === resource &&
        request.detail === undefined
      )
        request.discard = true;
  }

  #withdrawWorkflow(scope: VocationalSkillScope, detail: string) {
    const employee = employeeKey(scope);
    const withdrawnKey = JSON.stringify([employee, detail]);
    this.#withdrawn.add(withdrawnKey);
    if (this.#queryHub && !this.#queryHub.document.signal.aborted) {
      this.#queryHub.document.markWithdrawn('workflow', withdrawnKey);
    }
    for (const request of this.#requests)
      if (
        request.resource === 'workflows' &&
        request.employee === employee &&
        request.detail === detail
      )
        request.discard = true;
    if (this.#withdrawn.size > maxEntries) {
      const [oldest] = this.#withdrawn.keys();
      this.#withdrawn.delete(oldest!);
    }
    this.#withdrawalRevision++;
    for (const listener of this.#listeners) listener();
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
      detail?: string;
      variant?: string;
      store?: false;
    },
  ): Promise<T> {
    signal.throwIfAborted();
    if (this.blocked(scope))
      throw new DOMException('Access lost', 'AbortError');
    const detail = options?.detail;
    if (
      resource === 'workflows' &&
      detail !== undefined &&
      this.workflowWithdrawn(scope, detail)
    )
      throw new DOMException('Workflow withdrawn', 'AbortError');
    const key = readKey(scope, resource, detail ?? options?.variant);
    // A consumer may leave the tab while the document still owns this read.
    // Keep the producer available so the next consumer joins the same request.
    if (scope.loginSessionId) {
      for (const pending of this.#requests)
        if (
          pending.key === key &&
          !pending.discard &&
          !pending.controller.signal.aborted
        )
          return waitForRead(pending.result as Promise<T>, signal);
      const entry = this.#entries.get(key);
      if (
        !options?.revalidate &&
        entry &&
        Date.now() - entry.receivedAt < this.freshMs
      )
        return entry.value as T;
    }
    const request: PanelRead = {
      key,
      scope: scopeKey(scope),
      resource,
      detail,
      employee: employeeKey(scope),
      workspaceId: scope.workspaceId,
      employeeInstanceId: scope.employeeInstanceId,
      controller: new AbortController(),
      discard: false,
      result: Promise.resolve().then(() =>
        this.#read(scope, request, read, options?.store !== false),
      ),
    };
    this.#requests.add(request);
    return waitForRead(request.result as Promise<T>, signal);
  }

  async #read<T>(
    scope: VocationalSkillScope,
    request: PanelRead,
    read: (signal: AbortSignal) => Promise<T>,
    store: boolean,
  ) {
    const { key, resource, employee, controller, detail } = request;
    const capturedResetEpoch = this.#resetEpoch;
    const capturedResourceEpoch = this.#resourceEpochs.get(resource) ?? 0;
    const empResKey = employeeResourceEpochKey(employee, resource);
    const capturedEmployeeResourceEpoch =
      this.#employeeResourceEpochs.get(empResKey) ?? 0;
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
        capturedEmployeeResourceEpoch !==
          (this.#employeeResourceEpochs.get(empResKey) ?? 0) ||
        this.blocked(scope)
      )
        throw new DOMException('Superseded', 'AbortError');
      if (scope.loginSessionId && detail === undefined && store) {
        this.#entries.delete(key);
        this.#entries.set(key, {
          scope: request.scope,
          employee,
          workspaceId: scope.workspaceId,
          employeeInstanceId: scope.employeeInstanceId,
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
      if (
        !controller.signal.aborted &&
        detail !== undefined &&
        panelReadStatus(error) === 404 &&
        !panelReadAccessLoss(error)
      ) {
        this.forgetEmployeeResource(scope, resource);
        if (resource === 'workflows') this.#withdrawWorkflow(scope, detail);
      } else if (!controller.signal.aborted) {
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
