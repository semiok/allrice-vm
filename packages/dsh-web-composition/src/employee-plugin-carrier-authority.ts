import type { EmployeeModuleRelease } from '@allrice/contracts';

export interface EmployeePluginScope {
  readonly organizationId: string;
  readonly personId: string;
  readonly workspaceId: string;
  readonly employeeInstanceId: string;
  readonly threadId: string;
}

export interface EmployeePluginGrant {
  readonly release: EmployeeModuleRelease;
  readonly revision: number;
  readonly employee?: { readonly revision: number; readonly versionId: string };
}

export interface EmployeePluginSelection {
  readonly scope: EmployeePluginScope;
  /** Current server-issued resource scope. Aborts at the start of a handoff. */
  readonly signal: AbortSignal;
}

export interface EmployeePluginWriteTarget {
  readonly scope: EmployeePluginScope;
  readonly grant: EmployeePluginGrant;
  readonly signal: AbortSignal;
}

export class EmployeePluginUnavailableError extends Error {
  constructor() {
    super('The employee plugin is unavailable for the current conversation');
    this.name = 'EmployeePluginUnavailableError';
  }
}

export function sameEmployeePluginScope(
  left: EmployeePluginScope,
  right: EmployeePluginScope | null,
) {
  return (
    right !== null &&
    left.organizationId === right.organizationId &&
    left.personId === right.personId &&
    left.workspaceId === right.workspaceId &&
    left.employeeInstanceId === right.employeeInstanceId &&
    left.threadId === right.threadId
  );
}

export function sameEmployeePluginGrant(
  left: EmployeePluginGrant,
  right: EmployeePluginGrant | null,
) {
  return (
    right !== null &&
    left.revision === right.revision &&
    left.employee?.revision === right.employee?.revision &&
    left.employee?.versionId === right.employee?.versionId &&
    left.release.moduleId === right.release.moduleId &&
    left.release.contractVersion === right.release.contractVersion &&
    left.release.contentVersion === right.release.contentVersion &&
    left.release.digest === right.release.digest
  );
}
