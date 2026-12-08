import type { VocationalSkillScope } from './employee-vocational-skills-http';

export type VocationalPanelRead =
  'skills' | 'workflows' | 'brand-media' | 'team-task' | 'subagent';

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

/** Lives with the authenticated workbench. Cached projections carry no write
 * authority, and private values never leave this document's memory. */
export class VocationalPanelCache {
  #entries = new Map<
    string,
    {
      employee: string;
      resource: VocationalPanelRead;
      value: unknown;
      expires: number;
    }
  >();
  #requests = new Set<{
    key: string;
    employee: string;
    resource: VocationalPanelRead;
    controller: AbortController;
    discard: boolean;
  }>();
  #listeners = new Set<() => void>();
  #denied = new Set<string>();
  #deniedEmployees = new Set<string>();
  #deniedWorkspaces = new Set<string>();
  #revision = 0;
  #skillRevision = 0;
  #workflowRevision = 0;
  #loginLost = false;

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  revision = () => this.#revision;

  skillRevision = () => this.#skillRevision;
  workflowRevision = () => this.#workflowRevision;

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

  get<T>(scope: VocationalSkillScope, resource: VocationalPanelRead) {
    if (!scope.loginSessionId || this.blocked(scope)) return undefined;
    const entry = this.#entries.get(scopeKey(scope) + resource);
    return entry && entry.expires > Date.now() ? (entry.value as T) : undefined;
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
      if (request.employee === employee && request.resource === resource)
        request.discard = true;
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
    } else if (loss === 'workspace' || loss === 'employee') {
      this.invalidate();
      if (loss === 'workspace') this.#deniedWorkspaces.add(workspaceKey(scope));
      else this.#deniedEmployees.add(employeeKey(scope));
      this.#revision++;
      for (const listener of this.#listeners) listener();
    } else if (resource === 'skills') {
      this.invalidate();
      this.#denied.add(scopeKey(scope));
      this.#revision++;
      for (const listener of this.#listeners) listener();
    } else if (resource === 'brand-media') {
      const key = scopeKey(scope) + resource;
      this.#entries.delete(key);
      for (const request of this.#requests)
        if (request.key === key) request.controller.abort();
    } else this.invalidate(resource);
  }

  async load<T>(
    scope: VocationalSkillScope,
    resource: VocationalPanelRead,
    signal: AbortSignal,
    read: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (this.blocked(scope))
      throw new DOMException('Access lost', 'AbortError');
    const key = scopeKey(scope) + resource;
    const controller = new AbortController();
    const lifetime = AbortSignal.any([signal, controller.signal]);
    lifetime.throwIfAborted();
    const deadline = AbortSignal.any([lifetime, AbortSignal.timeout(8_000)]);
    const employee = employeeKey(scope);
    const request = { key, employee, resource, controller, discard: false };
    this.#requests.add(request);
    try {
      const value = await read(deadline);
      deadline.throwIfAborted();
      if (scope.loginSessionId && !request.discard) {
        this.#entries.delete(key);
        this.#entries.set(key, {
          employee,
          resource,
          value,
          expires: Date.now() + cacheLifetimeMs,
        });
        if (this.#entries.size > maxEntries) {
          const [oldest] = this.#entries.keys();
          this.#entries.delete(oldest!);
        }
      }
      return value;
    } catch (error) {
      if (!lifetime.aborted) {
        if (!panelReadRetryable(error)) this.#entries.delete(key);
        this.readFailed(scope, resource, error);
      }
      throw error;
    } finally {
      this.#requests.delete(request);
    }
  }
}
