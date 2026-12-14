import type { TransactionSql } from 'postgres';

export function activeDirectoryAssignments(sql: TransactionSql) {
  return sql`
    join allrice_employee_assignments a on a.id=i.assignment_id
      and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
      and a.user_id=i.owner_id and a.active
    ${directoryAssignmentVersion(sql)}
    where i.archived_at is null and ${activeDirectoryDeployment(sql)}`;
}

export function directoryAssignmentVersion(sql: TransactionSql) {
  return sql`
    join allrice_employees e on e.id=a.employee_id
      and e.organization_id=a.organization_id and e.workspace_id=a.workspace_id
      and e.status='active'
    join allrice_employee_versions v on v.id=a.employee_version_id
      and v.employee_id=e.id and v.organization_id=a.organization_id
      and v.workspace_id=a.workspace_id`;
}

export function activeDirectoryDeployment(sql: TransactionSql) {
  return sql`not exists(select 1 from allrice_platform_employee_tenant_assignments d
        where d.organization_id=a.organization_id and d.workspace_id=a.workspace_id
          and d.tenant_employee_id=a.employee_id and not d.active)`;
}
