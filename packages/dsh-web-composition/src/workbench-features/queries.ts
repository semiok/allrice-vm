import { createAccountReadLifetime } from '../employee-account-read-lifetime';
import {
  createWorkbenchQueryDocument,
  type WorkbenchQueryDocument,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import {
  employeeChoice,
  employeeChoiceId,
  employeeChoices,
} from '../../../../apps/web/app/chatflow/employee-instances';

import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountWorkbenchPort,
  EmployeeWorkbenchQueryHub,
} from '../employee-account-workbench';

interface EmployeeAccountQueries {
  /** Join the exact committed root and a server-verified module lifetime. */
  openScope(
    view: EmployeeAccountActiveRoot,
    module: { moduleId: string; moduleRevision: number },
    authority: AbortSignal,
    featureAuthority?: AbortSignal,
  ): WorkbenchQueryScope;
}

const documentQueries = new WeakMap<
  Pick<EmployeeAccountWorkbenchPort, 'principal' | 'signal'>,
  WorkbenchQueryDocument
>();

function documentQueriesFor(
  port: Pick<EmployeeAccountWorkbenchPort, 'principal' | 'signal'>,
) {
  let queries = documentQueries.get(port);
  if (!queries) {
    queries = createWorkbenchQueryDocument(
      {
        documentGeneration: crypto.randomUUID(),
        organizationId: port.principal.organizationId,
        personId: port.principal.personId,
      },
      port.signal,
    );
    documentQueries.set(port, queries);
  }
  return queries;
}

export const employeeControllerKey = (
  workspaceId: string,
  employeeInstanceId: string,
) => JSON.stringify([workspaceId, employeeInstanceId]);

type QueryPort = Pick<
  EmployeeAccountWorkbenchPort,
  | 'getDirectory'
  | 'queryReadAuthority'
  | 'principal'
  | 'bindScheduleAccess'
  | 'signal'
>;
export function createAccountWorkbenchQueries(
  port: QueryPort,
  active: AbortSignal,
  getSelected: () => EmployeeAccountActiveRoot | null,
) {
  const directoryReadAuthority = port.queryReadAuthority?.bind(port);
  const queryDocument = documentQueriesFor(port);
  const offScheduleAccess = port.bindScheduleAccess?.(queryDocument);
  if (offScheduleAccess)
    active.addEventListener('abort', offScheduleAccess, { once: true });
  const effectiveReadAuthority = () => directoryReadAuthority?.() ?? active;
  const workspaceControllers = new Map<string, AbortController>();
  const employeeControllers = new Map<
    string,
    {
      controller: AbortController;
      workspaceSignal: AbortSignal;
      signal: AbortSignal;
      version?: string;
    }
  >();
  const activeEmployeeScopes = new Map<string, WorkbenchQueryScope>();
  const activeWorkspaceScopes = new Map<string, WorkbenchQueryScope>();
  const documentAuthorityCache = new WeakMap<AbortSignal, AbortSignal>();
  const scopedAuthorityCache = new WeakMap<
    AbortSignal,
    WeakMap<AbortSignal, AbortSignal>
  >();
  const employeeScopeKey = (
    workspaceId: string,
    employeeInstanceId: string,
    moduleId: string,
  ) => JSON.stringify([workspaceId, employeeInstanceId, moduleId]);
  const workspaceScopeKey = (workspaceId: string, moduleId: string) =>
    JSON.stringify([workspaceId, moduleId]);

  function documentLifetimeAuthority(admitted: AbortSignal) {
    let combined = documentAuthorityCache.get(admitted);
    if (!combined) {
      combined =
        admitted === active ? active : AbortSignal.any([active, admitted]);
      documentAuthorityCache.set(admitted, combined);
    }
    return combined;
  }

  function combinedLifetimeAuthority(
    ownerSignal: AbortSignal,
    admitted: AbortSignal,
  ) {
    let byAdmitted = scopedAuthorityCache.get(ownerSignal);
    if (!byAdmitted) {
      byAdmitted = new WeakMap();
      scopedAuthorityCache.set(ownerSignal, byAdmitted);
    }
    let combined = byAdmitted.get(admitted);
    if (!combined) {
      combined = AbortSignal.any([active, ownerSignal, admitted]);
      byAdmitted.set(admitted, combined);
    }
    return combined;
  }

  function workspaceLifetimeSignal(workspaceId: string) {
    let controller = workspaceControllers.get(workspaceId);
    if (!controller || controller.signal.aborted) {
      controller = new AbortController();
      workspaceControllers.set(workspaceId, controller);
    }
    return controller.signal;
  }

  function employeeLifetimeSignal(
    workspaceId: string,
    employeeInstanceId: string,
  ) {
    const key = employeeControllerKey(workspaceId, employeeInstanceId);
    const wsSignal = workspaceLifetimeSignal(workspaceId);
    const workspace = port.getDirectory()?.workspace;
    const version =
      workspace &&
      employeeChoice(workspace, employeeInstanceId)?.currentVersion.id;
    let entry = employeeControllers.get(key);
    if (
      !entry ||
      entry.controller.signal.aborted ||
      entry.workspaceSignal !== wsSignal
    ) {
      const controller = new AbortController();
      entry = {
        controller,
        workspaceSignal: wsSignal,
        signal: AbortSignal.any([wsSignal, controller.signal]),
        version,
      };
      employeeControllers.set(key, entry);
    }
    return entry.signal;
  }

  function reconcileDirectoryQueryScopes() {
    const workspace = active.aborted
      ? undefined
      : port.getDirectory()?.workspace;
    const validWorkspace =
      workspace &&
      workspace.organizationId === port.principal.organizationId &&
      workspace.viewerId === port.principal.personId
        ? workspace
        : undefined;
    for (const [wsId, controller] of [...workspaceControllers]) {
      if (!validWorkspace || validWorkspace.workspaceId !== wsId) {
        workspaceControllers.delete(wsId);
        controller.abort();
      }
    }
    const liveEmployees = new Map(
      validWorkspace
        ? employeeChoices(validWorkspace).map(
            (employee) =>
              [employeeChoiceId(employee), employee.currentVersion.id] as const,
          )
        : [],
    );
    for (const [key, entry] of [...employeeControllers]) {
      const [wsId, empId] = JSON.parse(key) as [string, string];
      if (
        !validWorkspace ||
        validWorkspace.workspaceId !== wsId ||
        !liveEmployees.has(empId) ||
        entry.version !== liveEmployees.get(empId)
      ) {
        employeeControllers.delete(key);
        entry.controller.abort();
      }
    }
  }

  const queryHub: EmployeeWorkbenchQueryHub =
    Object.freeze<EmployeeWorkbenchQueryHub>({
      document: queryDocument,
      openDocumentScope(moduleId, moduleRevision = 0) {
        const admitted = effectiveReadAuthority();
        admitted.throwIfAborted();
        return queryDocument.openDocumentScope(
          { moduleId, moduleRevision },
          documentLifetimeAuthority(admitted),
        );
      },
      openOrgScope(moduleId, moduleRevision = 0) {
        const admitted = effectiveReadAuthority();
        admitted.throwIfAborted();
        return queryDocument.openDocumentScope(
          { moduleId: `org:${moduleId}`, moduleRevision },
          documentLifetimeAuthority(admitted),
        );
      },
      openWorkspaceScope(workspaceId, moduleId, moduleRevision = 0) {
        const admitted = effectiveReadAuthority();
        admitted.throwIfAborted();
        const scope = queryDocument.openWorkspaceScope(
          { workspaceId, moduleId, moduleRevision },
          combinedLifetimeAuthority(
            workspaceLifetimeSignal(workspaceId),
            admitted,
          ),
        );
        const key = workspaceScopeKey(workspaceId, moduleId);
        if (activeWorkspaceScopes.get(key) !== scope) {
          activeWorkspaceScopes.set(key, scope);
          scope.signal.addEventListener(
            'abort',
            () => {
              if (activeWorkspaceScopes.get(key) === scope)
                activeWorkspaceScopes.delete(key);
            },
            { once: true },
          );
        }
        return scope;
      },
      openEmployeeScope(
        workspaceId,
        employeeInstanceId,
        moduleId,
        moduleRevision = 0,
      ) {
        const admitted = effectiveReadAuthority();
        admitted.throwIfAborted();
        const scope = queryDocument.openEmployeeScope(
          { workspaceId, employeeInstanceId, moduleId, moduleRevision },
          combinedLifetimeAuthority(
            employeeLifetimeSignal(workspaceId, employeeInstanceId),
            admitted,
          ),
        );
        const key = employeeScopeKey(workspaceId, employeeInstanceId, moduleId);
        if (activeEmployeeScopes.get(key) !== scope) {
          activeEmployeeScopes.set(key, scope);
          scope.signal.addEventListener(
            'abort',
            () => {
              if (activeEmployeeScopes.get(key) === scope)
                activeEmployeeScopes.delete(key);
            },
            { once: true },
          );
        }
        return scope;
      },
      peekEmployeeScope(workspaceId, employeeInstanceId, moduleId) {
        const scope = activeEmployeeScopes.get(
          employeeScopeKey(workspaceId, employeeInstanceId, moduleId),
        );
        return scope && !scope.signal.aborted ? scope : undefined;
      },
    });

  // long-lived SWR caches stay fresh without full-page invalidation.
  function watchFileChanges(signal: AbortSignal) {
    if (typeof window === 'undefined') return;
    window.addEventListener(
      'allrice:workbench-files-changed',
      (event) => {
        if (signal.aborted) return;
        const detail = (
          event as CustomEvent<{ kind?: string; sourceScope?: unknown }>
        ).detail;
        const kind = detail?.kind;
        for (const [key, scope] of activeWorkspaceScopes) {
          const [, moduleId] = JSON.parse(key) as [string, string];
          if (
            moduleId === 'workbench-files' &&
            !(kind === 'favorite' && detail?.sourceScope === scope) &&
            !scope.signal.aborted
          ) {
            void scope
              .revalidateResource('deliverables', { refetchType: 'active' })
              .catch(() => {});
          } else if (
            moduleId === 'enterprise-materials' &&
            kind !== 'favorite' &&
            !scope.signal.aborted
          ) {
            void scope
              .revalidateResource('enterprise-materials', {
                refetchType: 'active',
              })
              .catch(() => {});
          }
        }
      },
      { signal },
    );
  }
  const readLifetime = createAccountReadLifetime(active);
  const queries: EmployeeAccountQueries | undefined = directoryReadAuthority
    ? {
        openScope(view, module, authority, featureAuthority) {
          if (getSelected() !== view)
            throw new DOMException('Session unavailable', 'AbortError');
          const admitted = directoryReadAuthority();
          admitted.throwIfAborted();
          featureAuthority?.throwIfAborted();
          // The root bounds all reads. A plugin's observed grant can
          // survive a return to chat, but retires on selection change.
          const rootAnchor = view.root.signal;
          const target = view.root.target;
          return queryDocument.openScope(
            {
              ...module,
              workspaceId: target.workspaceId,
              employeeInstanceId: target.employeeInstanceId,
              rootId: JSON.stringify([
                target.threadId,
                target.nativeWorkspaceId,
                target.nativeSessionId,
              ]),
            },
            readLifetime(rootAnchor, authority, admitted, featureAuthority),
          );
        },
      }
    : undefined;

  function dispose() {
    for (const controller of workspaceControllers.values()) controller.abort();
    workspaceControllers.clear();
    for (const entry of employeeControllers.values()) entry.controller.abort();
    employeeControllers.clear();
    activeEmployeeScopes.clear();
    activeWorkspaceScopes.clear();
  }
  return {
    queryDocument,
    queryHub,
    queries,
    effectiveReadAuthority,
    employeeLifetimeSignal,
    combinedLifetimeAuthority,
    watchFileChanges,
    reconcileDirectoryQueryScopes,
    dispose,
  };
}
