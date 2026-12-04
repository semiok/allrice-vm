import type postgres from 'postgres';
import {
  EmployeeModuleBindingSchema,
  type EmployeeModuleBinding,
  type EmployeeModuleRelease,
} from '@allrice/contracts';

export type EmployeeModuleScope = {
  organizationId: string;
  workspaceId: string;
  ownerId: string;
  instanceId: string;
};
export class EmployeeModuleError extends Error {
  constructor(readonly code: 'module_unavailable' | 'module_version_conflict') {
    super(code);
  }
}
export function sameEmployeeModuleRelease(
  a: EmployeeModuleRelease,
  b: EmployeeModuleRelease,
) {
  return (
    a.moduleId === b.moduleId &&
    a.contractVersion === b.contractVersion &&
    a.contentVersion === b.contentVersion &&
    a.digest === b.digest
  );
}
/** Caller supplies the current authenticated, locked instance scope. */
export async function readEmployeeModuleBinding(
  tx: postgres.Sql | postgres.TransactionSql,
  scope: EmployeeModuleScope,
  moduleId: string,
  lock = true,
): Promise<EmployeeModuleBinding | null> {
  const [row] = await tx`select * from allrice_employee_module_bindings
    where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
      and owner_id=${scope.ownerId} and instance_id=${scope.instanceId}
      and module_id=${moduleId} ${lock ? tx`for share` : tx``}`;
  return row
    ? EmployeeModuleBindingSchema.parse({
        ...scope,
        release: {
          moduleId: row.module_id,
          contractVersion: row.contract_version,
          contentVersion: row.content_version,
          digest: row.digest,
        },
        revision: row.revision,
        enabledAt: row.enabled_at.toISOString(),
        revokedAt: row.revoked_at?.toISOString() ?? null,
      })
    : null;
}
/** The same gate is usable with a frozen exact release/revision. It never
 * upgrades a Run by looking up the latest version under a display name. */
export async function requireEmployeeModuleBinding(
  tx: postgres.Sql | postgres.TransactionSql,
  scope: EmployeeModuleScope,
  release: EmployeeModuleRelease,
  expectedBindingRevision?: number,
  lock = true,
) {
  const binding = await readEmployeeModuleBinding(
    tx,
    scope,
    release.moduleId,
    lock,
  );
  if (
    !binding ||
    binding.revokedAt ||
    Date.parse(binding.enabledAt) > Date.now()
  )
    throw new EmployeeModuleError('module_unavailable');
  if (
    !sameEmployeeModuleRelease(binding.release, release) ||
    (expectedBindingRevision !== undefined &&
      binding.revision !== expectedBindingRevision)
  )
    throw new EmployeeModuleError('module_version_conflict');
  return binding;
}
/** Add does not reactivate or upgrade an existing binding. */
export async function addEmployeeModuleBinding(
  tx: postgres.TransactionSql,
  scope: EmployeeModuleScope,
  release: EmployeeModuleRelease,
  revision = 1,
) {
  await tx`insert into allrice_employee_module_bindings
    (organization_id,workspace_id,owner_id,instance_id,module_id,contract_version,content_version,digest,revision)
    values(${scope.organizationId},${scope.workspaceId},${scope.ownerId},${scope.instanceId},
      ${release.moduleId},${release.contractVersion},${release.contentVersion},${release.digest},${revision})
    on conflict (organization_id,workspace_id,owner_id,instance_id,module_id) do nothing`;
  return requireEmployeeModuleBinding(tx, scope, release);
}

/** Both directions use the exact binding revision and the existing authority feed. */
export async function setEmployeeModuleBindingEnabled(
  tx: postgres.TransactionSql,
  scope: EmployeeModuleScope,
  release: EmployeeModuleRelease,
  expectedRevision: number,
  enabled: boolean,
) {
  const [changed] = await tx`update allrice_employee_module_bindings
    set revision=revision+1,
      enabled_at=${enabled ? tx`clock_timestamp()` : tx`enabled_at`},
      revoked_at=${enabled ? tx`null` : tx`clock_timestamp()`}
    where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
      and owner_id=${scope.ownerId} and instance_id=${scope.instanceId}
      and module_id=${release.moduleId} and contract_version=${release.contractVersion}
      and content_version=${release.contentVersion} and digest=${release.digest}
      and revision=${expectedRevision} and (revoked_at is not null)=${enabled}
    returning revision,enabled_at,revoked_at`;
  if (!changed) throw new EmployeeModuleError('module_version_conflict');
  return EmployeeModuleBindingSchema.parse({
    ...scope,
    release,
    revision: changed.revision,
    enabledAt: changed.enabled_at.toISOString(),
    revokedAt: changed.revoked_at?.toISOString() ?? null,
  });
}
