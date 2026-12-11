import type { VocationalSkillScope } from './employee-vocational-skills-http';

export type VocationalPanelRead =
  | 'skills'
  | 'workflows'
  | 'brand-media'
  | 'team-task'
  | 'subagent'
  | 'industry-packs';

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

type PanelRead = {
  key: string;
  scope: string;
  employee: string;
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
  #entries = new Map<
    string,
    {
      scope: string;
      employee: string;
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

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  revision = () => this.#revision;

  skillRevision = () => this.#skillRevision;
  workflowRevision = () => this.#workflowRevision;

  withdrawalRevision = () => this.#withdrawalRevision;

  workflowWithdrawn(scope: VocationalSkillScope, detail: string) {
    return this.#withdrawn.has(JSON.stringify([employeeKey(scope), detail]));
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
    return (
      this.#loginLost ||
      this.#deniedWorkspaces.has(workspaceKey(scope)) ||
      this.#deniedEmployees.has(employeeKey(scope)) ||
      this.#denied.has(scopeKey(scope))
    );
  }

  hasReads(scope: VocationalSkillScope) {
    if (!scope.loginSessionId) return false;
    const key = scopeKey(scope);
    for (const entry of this.#entries.values())
      if (
        entry.scope === key &&
        Date.now() - entry.receivedAt < cacheLifetimeMs
      )
        return true;
    for (const request of this.#requests)
      if (request.scope === key && !request.controller.signal.aborted)
        return true;
    return false;
  }

  get<T>(
    scope: VocationalSkillScope,
    resource: VocationalPanelRead,
    variant?: string,
  ) {
    if (!scope.loginSessionId || this.blocked(scope)) return undefined;
    const entry = this.#entries.get(readKey(scope, resource, variant));
    return entry && Date.now() - entry.receivedAt < cacheLifetimeMs
      ? (entry.value as T)
      : undefined;
  }

  invalidate(...resources: VocationalPanelRead[]) {
    for (const [key, entry] of this.#entries)
      if (!resources.length || resources.includes(entry.resource))
        this.#entries.delete(key);
    for (const request of this.#requests) {
      if (resources.length && !resources.includes(request.resource)) continue;
      request.controller.abort();
    }
  }

  reset() {
    this.invalidate();
    this.#denied.clear();
    this.#deniedEmployees.clear();
    this.#deniedWorkspaces.clear();
    this.#withdrawn.clear();
    this.#revision++;
    for (const listener of this.#listeners) listener();
  }

  /** Do not cancel a pending authority reply when evicting an exact result. */
  forgetEmployeeResource(
    scope: VocationalSkillScope,
    resource: VocationalPanelRead,
  ) {
    const employee = employeeKey(scope);
    for (const [key, entry] of this.#entries)
      if (entry.employee === employee && entry.resource === resource)
        this.#entries.delete(key);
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
    this.#withdrawn.add(JSON.stringify([employee, detail]));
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
      this.reset();
    } else if (
      loss === 'workspace' ||
      loss === 'employee' ||
      panelReadStatus(error) === 403
    ) {
      this.invalidate();
      if (loss === 'workspace') this.#deniedWorkspaces.add(workspaceKey(scope));
      else if (loss === 'employee')
        this.#deniedEmployees.add(employeeKey(scope));
      else this.#denied.add(scopeKey(scope));
      this.#revision++;
      for (const listener of this.#listeners) listener();
    } else if (resource === 'skills') {
      this.invalidate();
      this.#denied.add(scopeKey(scope));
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
        Date.now() - entry.receivedAt < vocationalPanelFreshMs
      )
        return entry.value as T;
    }
    const request: PanelRead = {
      key,
      scope: scopeKey(scope),
      resource,
      detail,
      employee: employeeKey(scope),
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
    const deadline = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(8_000),
    ]);
    try {
      deadline.throwIfAborted();
      const value = await waitForRead(read(deadline), deadline);
      deadline.throwIfAborted();
      if (request.discard) throw new DOMException('Superseded', 'AbortError');
      if (scope.loginSessionId && detail === undefined && store) {
        this.#entries.delete(key);
        this.#entries.set(key, {
          scope: request.scope,
          employee,
          resource,
          value,
          receivedAt: Date.now(),
        });
        if (this.#entries.size > maxEntries) {
          const [oldest] = this.#entries.keys();
          this.#entries.delete(oldest!);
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
        if (!request.discard && !panelReadRetryable(error))
          this.#entries.delete(key);
        this.readFailed(scope, resource, error);
      }
      throw error;
    } finally {
      this.#requests.delete(request);
    }
  }
}
