import type {
  MeIndustryPackView,
  UpdateIndustryPackEmployeesResponse,
} from '@allrice/contracts';
import type { EmployeeWorkbenchQueryHub } from './employee-account-workbench';
import {
  readVocationalCatalog,
  verifyVocationalPanelAccess,
  type VocationalCatalog,
  type VocationalSkillScope,
} from './employee-vocational-skills-http';

export type VocationalPanelRead =
  | 'skills'
  | 'brand-media'
  | 'team-task'
  | 'subagent'
  | 'industry-packs'
  | 'mcp-services'
  | 'mcp-employees';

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

function isWorkspaceRead(resource: VocationalPanelRead) {
  return resource === 'mcp-services' || resource === 'mcp-employees';
}

function readKey(
  scope: VocationalSkillScope,
  resource: VocationalPanelRead,
  variant?: string,
) {
  return JSON.stringify([
    isWorkspaceRead(resource) ? workspaceKey(scope) : scopeKey(scope),
    resource,
    variant ?? null,
  ]);
}

type PanelReadAddress = {
  scope: string;
  employee: string;
  workspace: string;
  workspaceId: string;
  employeeInstanceId: string;
  resource: VocationalPanelRead;
  roster?: readonly string[];
};

type CachedPanelRead = PanelReadAddress & {
  value: unknown;
  receivedAt: number;
  needsRefresh?: true;
};

type PanelRead = PanelReadAddress & {
  key: string;
  controller: AbortController;
  result: Promise<unknown>;
  discard: boolean;
  crossEmployee: boolean;
  concurrentMcpRoster?: ReadonlySet<string>;
};

type PanelReadOptions<T> = {
  revalidate?: true;
  variant?: string;
  store?: false;
  roster?: readonly string[];
  project?: (value: T) => { value: T; roster: readonly string[] };
  observe?: (value: T, producer: PanelRead) => void;
  onFailure?: (error: unknown) => void;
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
  #entries = new Map<string, CachedPanelRead>();
  #requests = new Set<PanelRead>();
  #updates = new Map<string, symbol>();
  #listeners = new Set<() => void>();
  #denied = new Set<string>();
  #deniedEmployees = new Set<string>();
  #deniedWorkspaces = new Set<string>();
  #unqualifiedPluginRosters = new Set<string>();
  #revision = 0;
  #skillRevision = 0;
  #workspaceRevision = 0;
  #industryRefresh = 0;
  #industryViews = new Map<string, { subscribers: number; revision: number }>();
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
              this.#evictEntry(key, entry);
              purged = true;
            }
          }
          for (const request of this.#requests) {
            if (
              this.#documentDenied(request) ||
              (accessChanged && request.crossEmployee)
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

  workspaceRevision = () => this.#workspaceRevision;

  #publishWorkspaceChange() {
    this.#workspaceRevision++;
    for (const listener of this.#listeners) listener();
  }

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
    const workspace = workspaceKey(scope);
    const matches = (read: PanelReadAddress) =>
      isWorkspaceRead(read.resource)
        ? read.workspace === workspace
        : read.scope === key;
    for (const entry of this.#entries.values())
      if (matches(entry) && Date.now() - entry.receivedAt < this.#lifetimeMs)
        return true;
    for (const request of this.#requests)
      if (matches(request) && !request.controller.signal.aborted) return true;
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
    if (isWorkspaceRead(resource)) return undefined;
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
    return entry &&
      !entry.needsRefresh &&
      Date.now() - entry.receivedAt < this.freshMs
      ? entry
      : undefined;
  }

  #retireRead(key: string) {
    const request = this.#pendingRead(key);
    if (!request) return;
    request.discard = true;
    request.controller.abort();
  }

  cancel(
    scope: VocationalSkillScope,
    resource: VocationalPanelRead,
    variant?: string,
  ) {
    this.#retireRead(readKey(scope, resource, variant));
  }

  evict(
    scope: VocationalSkillScope,
    resource: VocationalPanelRead,
    variant?: string,
  ) {
    const key = readKey(scope, resource, variant);
    const pending = this.#pendingRead(key);
    this.#retireRead(key);
    const entry = this.#entries.get(key);
    if (entry) this.#evictEntry(key, entry);
    else if (isWorkspaceRead(resource)) {
      if (pending) this.#publishWorkspaceChange();
    } else {
      const queryScope = this.#queryHub?.peekEmployeeScope(
        scope.workspaceId,
        scope.employeeInstanceId,
        'vocational',
      );
      if (queryScope && !queryScope.signal.aborted)
        void queryScope.evict(key).catch(() => {});
    }
  }

  evictWorkspaceResource(
    scope: VocationalSkillScope,
    resource: 'mcp-services' | 'mcp-employees',
    exceptVariant?: string,
  ) {
    const workspace = workspaceKey(scope);
    const except =
      exceptVariant === undefined
        ? undefined
        : readKey(scope, resource, exceptVariant);
    for (const request of this.#requests) {
      if (
        request.workspace === workspace &&
        request.resource === resource &&
        request.key !== except
      )
        this.#retireRead(request.key);
    }
    for (const [key, entry] of this.#entries) {
      if (
        entry.workspace === workspace &&
        entry.resource === resource &&
        key !== except
      )
        this.#evictEntry(key, entry);
    }
  }

  #reconcileMcpRoster(
    scope: VocationalSkillScope,
    variant: string,
    roster: readonly string[],
    producer?: PanelRead,
  ) {
    const workspace = workspaceKey(scope);
    const eligible = new Set(roster);
    // Eligibility is shared by all MCP services in the workspace.
    for (const entry of this.#entries.values()) {
      if (
        entry.workspace === workspace &&
        entry.resource === 'mcp-employees' &&
        entry.roster?.some((employee) => !eligible.has(employee))
      ) {
        this.evictWorkspaceResource(scope, 'mcp-employees', variant);
        break;
      }
    }
    // Two producers can reach the server on opposite sides of a roster change.
    // A conflicting expansion requires a fresh GET before exposing those rows.
    const concurrent = producer?.concurrentMcpRoster;
    if (concurrent && roster.some((employee) => !concurrent.has(employee)))
      return false;
    for (const request of this.#requests) {
      if (
        request.workspace === workspace &&
        request.resource === 'mcp-employees' &&
        request !== producer
      )
        request.concurrentMcpRoster = eligible;
    }
    return true;
  }

  replace<T>(
    scope: VocationalSkillScope,
    resource: VocationalPanelRead,
    expected: T,
    next: T,
    variant?: string,
    roster?: readonly string[],
  ) {
    const key = readKey(scope, resource, variant);
    const entry = this.#entries.get(key);
    if (!entry || entry.value !== expected || this.blocked(scope)) return false;
    this.#retireRead(key);
    if (resource === 'mcp-employees' && roster && variant !== undefined)
      this.#reconcileMcpRoster(scope, variant, roster);
    this.#entries.set(key, {
      ...entry,
      value: next,
      roster: roster ?? entry.roster,
      receivedAt: Date.now(),
    });
    if (isWorkspaceRead(resource)) {
      this.#publishWorkspaceChange();
      return true;
    }
    const queryScope = this.#queryHub?.peekEmployeeScope(
      scope.workspaceId,
      scope.employeeInstanceId,
      'vocational',
    );
    if (queryScope && !queryScope.signal.aborted)
      void queryScope.setData(key, next).catch(() => {});
    return true;
  }

  beginUpdate<T>(
    scope: VocationalSkillScope,
    resource: 'mcp-employees',
    expected: T,
    optimistic: T,
    variant: string,
  ) {
    const key = readKey(scope, resource, variant);
    if (this.#updates.has(key)) return undefined;
    const update = Symbol();
    this.#updates.set(key, update);
    if (!this.replace(scope, resource, expected, optimistic, variant)) {
      this.#updates.delete(key);
      return undefined;
    }
    return (value?: T, roster?: readonly string[]) => {
      if (this.#updates.get(key) !== update) return false;
      this.#updates.delete(key);
      if (!this.#entries.has(key)) {
        if (roster && !this.blocked(scope))
          this.#reconcileMcpRoster(scope, variant, roster);
        // A roster change retired the projection. Read only after the PUT settles.
        this.#publishWorkspaceChange();
        return false;
      }
      if (value !== undefined)
        return this.replace(
          scope,
          resource,
          optimistic,
          value,
          variant,
          roster,
        );
      this.evict(scope, resource, variant);
      return false;
    };
  }

  isUpdatingMcpEmployees(scope: VocationalSkillScope, variant: string) {
    return this.#updates.has(readKey(scope, 'mcp-employees', variant));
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

  needsMcpRefresh(
    scope: VocationalSkillScope,
    resource: 'mcp-services' | 'mcp-employees',
    variant?: string,
  ) {
    return (
      this.#entries.get(readKey(scope, resource, variant))?.needsRefresh ===
      true
    );
  }

  loadCatalog(
    scope: VocationalSkillScope,
    signal: AbortSignal,
    read = readVocationalCatalog,
  ) {
    const canRead = (id: string) => this.canReadEmployee(scope, id);
    return this.load(scope, 'skills', signal, (active) => read(scope, active), {
      project: (catalog) => {
        const library = catalog.library.map((item) => ({
          ...item,
          bindings: item.bindings.filter(({ instanceId }) =>
            canRead(instanceId),
          ),
        }));
        const official = catalog.official.map((skill) => ({
          ...skill,
          enabledEmployeeIds: skill.enabledEmployeeIds.filter(canRead),
        }));
        const roster = new Set([
          ...library.flatMap(({ bindings }) =>
            bindings.map(({ instanceId }) => instanceId),
          ),
          ...official.flatMap(({ enabledEmployeeIds }) => enabledEmployeeIds),
        ]);
        return {
          value: { ...catalog, library, official },
          roster: [...roster],
        };
      },
    });
  }

  loadIndustryPacks(
    scope: VocationalSkillScope,
    signal: AbortSignal,
    read: (active: AbortSignal) => Promise<readonly MeIndustryPackView[]>,
  ) {
    return this.load(scope, 'industry-packs', signal, read, {
      project: (packs) => this.#projectIndustryPacks(scope, packs),
      observe: (packs, producer) =>
        this.#observeIndustryPacks(scope, packs, producer),
    });
  }

  #projectIndustryPacks(
    scope: VocationalSkillScope,
    packs: readonly MeIndustryPackView[],
  ) {
    const value = packs.map((pack) => ({
      ...pack,
      employees: pack.employees.filter(({ instanceId }) =>
        this.canReadEmployee(scope, instanceId),
      ),
    }));
    return {
      value,
      roster: [
        ...new Set(
          value.flatMap(({ employees }) =>
            employees.map(({ instanceId }) => instanceId),
          ),
        ),
      ],
    };
  }

  subscribeIndustry = (scope: VocationalSkillScope, listener: () => void) => {
    const key = scopeKey(scope);
    const view = this.#industryViews.get(key) ?? {
      subscribers: 0,
      revision: 0,
    };
    view.subscribers++;
    this.#industryViews.set(key, view);
    const unsubscribe = this.subscribe(listener);
    return () => {
      unsubscribe();
      if (--view.subscribers === 0) this.#industryViews.delete(key);
    };
  };

  industryRevision = (scope: VocationalSkillScope) =>
    this.#resetEpoch +
    (this.#resourceEpochs.get('industry-packs') ?? 0) +
    (this.#industryViews.get(scopeKey(scope))?.revision ?? 0);

  industryRefreshRevision = (scope: VocationalSkillScope) =>
    this.#industryRefresh +
    (this.#industryViews.get(scopeKey(scope))?.revision ?? 0);

  getIndustryPacks(scope: VocationalSkillScope) {
    if (!scope.loginSessionId || this.blocked(scope)) return undefined;
    const entry = this.#entries.get(readKey(scope, 'industry-packs'));
    if (entry && Date.now() - entry.receivedAt < this.#lifetimeMs)
      return entry.value as readonly MeIndustryPackView[];
  }

  retainsIndustryPacks(
    scope: VocationalSkillScope,
    packs: readonly MeIndustryPackView[],
  ) {
    return this.getIndustryPacks(scope) === packs;
  }

  confirmIndustryEmployees(
    scope: VocationalSkillScope,
    revision: number,
    result: UpdateIndustryPackEmployeesResponse,
  ) {
    const key = readKey(scope, 'industry-packs');
    const entry = this.#entries.get(key);
    const packs = this.getIndustryPacks(scope);
    const target = packs?.find(({ packId }) => packId === result.packId);
    if (
      !entry ||
      !packs ||
      !target?.canManage ||
      this.industryRevision(scope) !== revision
    )
      return false;

    // Organization release and employee binding revisions advance separately.
    // The current GET may have seen a later employee change or lost the employee.
    const receiptEmployees = new Map(
      result.employees.map((employee) => [employee.instanceId, employee]),
    );
    const employees = target.employees.flatMap((current) => {
      const receipt = receiptEmployees.get(current.instanceId);
      if (!receipt) return [];
      return [
        (receipt.bindingRevision ?? 0) > (current.bindingRevision ?? 0)
          ? receipt
          : current,
      ];
    });
    const projection = this.#projectIndustryPacks(
      scope,
      packs.map((pack) =>
        pack === target && result.revision >= pack.revision
          ? { ...pack, revision: result.revision, employees }
          : pack,
      ),
    );
    this.#entries.set(key, { ...entry, ...projection, needsRefresh: true });
    const queryScope = this.#queryHub?.peekEmployeeScope(
      scope.workspaceId,
      scope.employeeInstanceId,
      'vocational',
    );
    if (queryScope && !queryScope.signal.aborted)
      void queryScope.setData(key, projection.value).catch(() => {});
    this.#retireIndustryReads(
      entry.workspace,
      (candidate) => candidate !== key,
      undefined,
      entry.scope,
    );
    return true;
  }

  observeIndustryPacks(
    scope: VocationalSkillScope,
    current: readonly MeIndustryPackView[] | undefined,
  ) {
    this.#observeIndustryPacks(scope, current);
  }

  #observeIndustryPacks(
    scope: VocationalSkillScope,
    current: readonly MeIndustryPackView[] | undefined,
    producer?: PanelRead,
  ) {
    const next = new Map(current?.map((pack) => [pack.packId, pack]));
    const isSuperseded = (key: string, entry: CachedPanelRead) => {
      if (key === producer?.key) return false;
      if (!current) return true;
      const previous = entry.value as readonly MeIndustryPackView[];
      return previous.some((pack) => {
        const update = next.get(pack.packId);
        if (
          !update ||
          update.revision !== pack.revision ||
          update.volumeHealth !== pack.volumeHealth ||
          update.releaseDigest !== pack.releaseDigest ||
          (pack.canManage && !update.canManage)
        )
          return true;
        const employees = new Map(
          update.employees.map((item) => [item.instanceId, item]),
        );
        return pack.employees.some((item) => {
          const current = employees.get(item.instanceId);
          return (
            !current ||
            current.enabled !== item.enabled ||
            current.bindingRevision !== item.bindingRevision ||
            current.revokedAt !== item.revokedAt
          );
        });
      });
    };
    this.#retireIndustryReads(workspaceKey(scope), isSuperseded, producer);
  }

  #retireIndustryReads(
    workspace: string,
    isSuperseded: (key: string, entry: CachedPanelRead) => boolean,
    producer?: PanelRead,
    refreshScope?: string,
  ) {
    const matches = (entry: PanelReadAddress) =>
      entry.resource === 'industry-packs' && entry.workspace === workspace;
    const retired = new Set<string>();
    if (refreshScope) retired.add(refreshScope);
    for (const [key, entry] of this.#entries) {
      if (!matches(entry) || !isSuperseded(key, entry)) continue;
      this.#evictEntry(key, entry);
      retired.add(entry.scope);
    }
    for (const request of this.#requests) {
      if (
        request === producer ||
        request.controller.signal.aborted ||
        !matches(request)
      )
        continue;
      request.controller.abort();
      retired.add(request.scope);
    }
    for (const key of retired) this.#retireIndustryView(key);
    if (retired.size) {
      for (const listener of this.#listeners) listener();
    }
  }

  #retireIndustryView(key: string) {
    const view = this.#industryViews.get(key);
    if (view) view.revision++;
  }

  #evictEntry(key: string, entry: PanelReadAddress) {
    const removed = this.#entries.delete(key);
    if (isWorkspaceRead(entry.resource)) {
      if (removed) this.#publishWorkspaceChange();
      return;
    }
    this.#trackedScopes.get(entry.employee)?.keys.delete(key);
    const queryScope = this.#queryHub?.peekEmployeeScope(
      entry.workspaceId,
      entry.employeeInstanceId,
      'vocational',
    );
    if (queryScope && !queryScope.signal.aborted)
      void queryScope.evict(key).catch(() => {});
  }

  async verifyOpening(scope: VocationalSkillScope, lifetime: AbortSignal) {
    // Without an expected login there is no retained value to reveal. The
    // mounted catalog uses its ordinary authenticated GET without caching.
    if (!scope.loginSessionId) return;
    if (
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
    await this.loadCatalog(scope, lifetime, async (opening, active) => {
      const current = await readVocationalCatalog(opening, active);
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
          'mcp-services',
          'mcp-employees',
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
    this.#invalidate(resources, true);
  }

  #invalidate(
    resources: readonly VocationalPanelRead[],
    refreshIndustry: boolean,
  ) {
    // Projection resets still fence outstanding PUTs. Their own bounded
    // request lifetime ends the reservation, even after an authority reset.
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
        if (isWorkspaceRead(entry.resource)) this.#evictEntry(key, entry);
        else this.#entries.delete(key);
      }
    }
    let retiredWorkspaceRead = false;
    for (const request of this.#requests) {
      if (
        request.controller.signal.aborted ||
        (resources.length && !resources.includes(request.resource))
      )
        continue;
      request.controller.abort();
      retiredWorkspaceRead ||= isWorkspaceRead(request.resource);
    }
    if (retiredWorkspaceRead) this.#publishWorkspaceChange();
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
    if (resources.includes('industry-packs')) {
      if (refreshIndustry) this.#industryRefresh++;
      for (const listener of this.#listeners) listener();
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

  canReadEmployee(scope: VocationalSkillScope, employeeInstanceId: string) {
    return !this.blocked(
      employeeInstanceId === scope.employeeInstanceId
        ? scope
        : { ...scope, employeeInstanceId, threadId: undefined },
    );
  }

  canReadPluginEmployee(
    scope: VocationalSkillScope,
    employeeInstanceId: string,
  ) {
    return (
      (employeeInstanceId === scope.employeeInstanceId ||
        !this.#unqualifiedPluginRosters.has(workspaceKey(scope))) &&
      this.canReadEmployee(scope, employeeInstanceId)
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
    } else {
      // A denied resource retires its projections without reissuing the denied
      // request. A later opening, explicit retry, or real change can read again.
      this.#invalidate([resource], false);
    }
  }

  async load<T>(
    scope: VocationalSkillScope,
    resource: VocationalPanelRead,
    signal: AbortSignal,
    read: (signal: AbortSignal) => Promise<T>,
    options?: PanelReadOptions<T>,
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
      if (this.#updates.has(key)) {
        const updating = this.#entries.get(key);
        if (updating) return updating.value as T;
        throw new DOMException('Employee update in progress', 'AbortError');
      }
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
      workspace: workspaceKey(scope),
      workspaceId: scope.workspaceId,
      employeeInstanceId: scope.employeeInstanceId,
      roster: options?.roster,
      controller: new AbortController(),
      discard: false,
      crossEmployee: options?.project !== undefined,
      result: Promise.resolve().then(() =>
        this.#read(scope, request, read, options),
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
    options?: PanelReadOptions<T>,
  ) {
    const { key, resource, employee, controller } = request;
    const capturedResetEpoch = this.#resetEpoch;
    const capturedResourceEpoch = this.#resourceEpochs.get(resource) ?? 0;
    const deadline = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(8_000),
    ]);
    let retryMcpRoster = false;
    try {
      deadline.throwIfAborted();
      const received = await waitForRead(read(deadline), deadline);
      deadline.throwIfAborted();
      // A write or authority change can supersede a producer before it publishes.
      if (
        request.discard ||
        capturedResetEpoch !== this.#resetEpoch ||
        capturedResourceEpoch !== (this.#resourceEpochs.get(resource) ?? 0) ||
        this.blocked(scope)
      )
        throw new DOMException('Superseded', 'AbortError');
      const projection = options?.project?.(received);
      const value = projection ? projection.value : received;
      let industryChanged = false;
      if (scope.loginSessionId && options?.store !== false) {
        if (
          resource === 'mcp-employees' &&
          projection &&
          options?.variant !== undefined &&
          !this.#reconcileMcpRoster(
            scope,
            options.variant,
            projection.roster,
            request,
          )
        ) {
          retryMcpRoster = true;
          request.discard = true;
          this.#evictEntry(key, request);
          throw new DOMException('Employee roster changed', 'AbortError');
        }
        this.#entries.delete(key);
        this.#entries.set(key, {
          scope: request.scope,
          employee,
          workspace: request.workspace,
          workspaceId: scope.workspaceId,
          employeeInstanceId: scope.employeeInstanceId,
          roster: projection?.roster ?? request.roster,
          resource,
          value,
          receivedAt: Date.now(),
        });
        industryChanged = resource === 'industry-packs';
        const queryScope = isWorkspaceRead(resource)
          ? undefined
          : this.#openQueryScope(scope);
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
          for (const [oldestKey, oldestEntry] of this.#entries) {
            if (this.#updates.has(oldestKey)) continue;
            this.#evictEntry(oldestKey, oldestEntry);
            if (oldestEntry.resource === 'industry-packs') {
              this.#retireIndustryView(oldestEntry.scope);
              industryChanged = true;
            }
            break;
          }
        }
      }
      options?.observe?.(value, request);
      if (isWorkspaceRead(resource)) this.#publishWorkspaceChange();
      if (industryChanged) {
        for (const listener of this.#listeners) listener();
      }
      return value;
    } catch (error) {
      if (!controller.signal.aborted) {
        // Cancelling a consumer revalidation does not disqualify a confirmed
        // shared view.
        const cancelledSharedRead =
          (resource === 'industry-packs' || isWorkspaceRead(resource)) &&
          error instanceof DOMException &&
          error.name === 'AbortError';
        const retryable = panelReadRetryable(error);
        const previous = this.#entries.get(key);
        if (
          !request.discard &&
          retryable &&
          isWorkspaceRead(resource) &&
          previous &&
          !previous.needsRefresh
        ) {
          this.#entries.set(key, { ...previous, needsRefresh: true });
          this.#publishWorkspaceChange();
        }
        if (!request.discard && !cancelledSharedRead && !retryable) {
          const hadIndustry =
            resource === 'industry-packs' && this.#entries.has(key);
          this.#evictEntry(key, request);
          if (hadIndustry) {
            for (const listener of this.#listeners) listener();
          }
        }
        if (options?.onFailure) options.onFailure(error);
        else this.readFailed(scope, resource, error);
      }
      throw error;
    } finally {
      this.#requests.delete(request);
      if (retryMcpRoster) this.#publishWorkspaceChange();
    }
  }
}
