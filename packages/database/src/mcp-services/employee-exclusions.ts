import type { RequestContext } from '@allrice/contracts';
import {
  McpServiceEmployeesResponseSchema,
  type McpServiceAppKey,
  type McpServiceEmployeesRequest,
} from '@allrice/contracts/mcp-services';
import type postgres from 'postgres';
import { activeAssignmentPredicate } from '../employees/employee-instance-policy.ts';
import {
  appFilter,
  mcpDatabase,
  mcpServiceScope,
  McpServiceError,
  withMcpServiceWrite,
  type McpOAuthAppBinding,
  type McpServiceAppScope,
} from './common.ts';
import { connectionStatus, type PublicConnection } from './connections.ts';
import { lockFeishuApp } from './organization-apps.ts';

type Sql = postgres.Sql | postgres.TransactionSql;
type EmployeeRow = {
  employee_id: string | null;
  display_name: string | null;
  enabled: boolean;
};

function eligibleEmployees(sql: Sql, scope: McpServiceAppScope) {
  return sql`from allrice_employee_instances i
    join allrice_employee_assignments a on a.id=i.assignment_id
    join allrice_employees e on e.id=a.employee_id
    where i.organization_id=${scope.organizationId} and i.workspace_id=${scope.workspaceId}
      and i.owner_id=${scope.personId} and i.archived_at is null
      and ${activeAssignmentPredicate(sql)}`;
}

function employeeProjection(
  sql: Sql,
  scope: McpServiceAppScope,
  change?: {
    ids: string[];
    enabled: boolean;
  },
) {
  const excluded = sql`not exists (
    select 1 from allrice_user_mcp_employee_exclusions ex
    where ex.organization_id=i.organization_id and ex.workspace_id=i.workspace_id
      and ex.person_id=i.owner_id and ex.app_key=${scope.appKey} and ex.employee_instance_id=i.id)`;
  const enabled = change
    ? sql`case when i.id=any(${change.ids}::uuid[]) then ${change.enabled} else ${excluded} end`
    : excluded;
  return sql`select i.id as employee_id,
    left(coalesce(nullif(btrim(i.profile->>'name'),''), e.name), 256) as display_name,
    ${enabled} as enabled ${eligibleEmployees(sql, scope)}`;
}

function projectMatrix(
  appKey: McpServiceAppKey,
  status: ReturnType<typeof connectionStatus>,
  rows: EmployeeRow[],
) {
  return McpServiceEmployeesResponseSchema.parse({
    appKey,
    status,
    employees: rows
      .filter((row) => row.employee_id !== null)
      .map((row) => ({
        employeeInstanceId: row.employee_id,
        displayName: row.display_name,
        enabled: status === 'active' && row.enabled,
      })),
  });
}

export async function readMcpServiceEmployees(
  context: RequestContext,
  appKey: McpServiceAppKey,
  feishu: McpOAuthAppBinding | null,
  sql = mcpDatabase(),
) {
  if (appKey === 'feishu' && !feishu)
    throw new McpServiceError('MCP_PROVIDER_NOT_CONFIGURED');
  const scope = { ...mcpServiceScope(context), appKey };
  const rows = await sql<(PublicConnection & EmployeeRow)[]>`
    select c.status, c.external_account_label, c.oauth_app_id, c.oauth_app_revision,
      c.refresh_unconfirmed, c.refresh_lease_until, employees.*
    from (values (1)) as subject(anchor)
    left join allrice_user_mcp_connections c on c.organization_id=${scope.organizationId}
      and c.workspace_id=${scope.workspaceId} and c.person_id=${scope.personId}
      and c.app_key=${appKey}
    left join lateral (${employeeProjection(sql, scope)}) employees on true
    order by employees.display_name, employees.employee_id`;
  return projectMatrix(
    appKey,
    connectionStatus(rows[0]?.status ? rows[0] : null, appKey, feishu),
    rows,
  );
}

export async function setMcpServiceEmployees(
  context: RequestContext,
  appKey: McpServiceAppKey,
  input: McpServiceEmployeesRequest,
  feishu: McpOAuthAppBinding | null,
  sql = mcpDatabase(),
) {
  if (appKey === 'feishu' && !feishu)
    throw new McpServiceError('MCP_PROVIDER_NOT_CONFIGURED');
  return withMcpServiceWrite(context, sql, async (tx, subject) => {
    const scope = { ...subject, appKey };
    const selected =
      input.scope === 'selected'
        ? [...new Set(input.employeeInstanceIds)]
        : null;
    // Aggregate forces all sorted assignment locks before any instance locks.
    const targets = await tx<{ id: string }[]>`
      with assignments as materialized (
        select a.id from allrice_employee_assignments a
        where a.organization_id=${scope.organizationId} and a.workspace_id=${scope.workspaceId}
          and a.user_id=${scope.personId} and a.active
          and (${selected === null} or a.id in (
            select assignment_id from allrice_employee_instances
            where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
              and owner_id=${scope.personId} and id=any(${selected ?? []}::uuid[])))
        order by a.id for share
      )
      select i.id ${eligibleEmployees(tx, scope)}
        and i.assignment_id=any(array(select id from assignments))
        and (${selected === null} or i.id=any(${selected ?? []}::uuid[]))
      order by i.id for share of i`;
    if (appKey === 'feishu')
      await lockFeishuApp(tx, scope.organizationId, feishu);
    const [connection] = await tx<PublicConnection[]>`
      select status, external_account_label, oauth_app_id, oauth_app_revision,
        refresh_unconfirmed, refresh_lease_until
      from allrice_user_mcp_connections where ${appFilter(tx, scope)} for update`;
    if (connectionStatus(connection ?? null, appKey, feishu) !== 'active')
      throw new McpServiceError('MCP_CONNECTION_REQUIRED');
    if (selected && targets.length !== selected.length)
      throw new McpServiceError('MCP_EMPLOYEE_NOT_FOUND');
    const change = { ids: targets.map(({ id }) => id), enabled: input.enabled };
    const write = input.enabled
      ? tx`delete from allrice_user_mcp_employee_exclusions
        where ${appFilter(tx, scope)} and employee_instance_id=any(${change.ids}::uuid[])
          and employee_instance_id in (
            select employee_instance_id from allrice_user_mcp_employee_exclusions
            where ${appFilter(tx, scope)} and employee_instance_id=any(${change.ids}::uuid[])
            order by employee_instance_id for update)`
      : tx`insert into allrice_user_mcp_employee_exclusions
          (organization_id, workspace_id, person_id, app_key, employee_instance_id)
        select ${scope.organizationId}, ${scope.workspaceId}, ${scope.personId}, ${appKey}, id
        from unnest(${change.ids}::uuid[]) as selected(id)
        order by id on conflict do nothing`;
    // A data-modifying CTE shares the SELECT snapshot. Project the settled
    // change for its exact targets and read all other employees normally.
    const rows = await tx<EmployeeRow[]>`
      with change as (${write})
      ${employeeProjection(tx, scope, change)}
      order by display_name, employee_id`;
    return projectMatrix(appKey, 'active', rows);
  });
}
