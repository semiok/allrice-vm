import {
  EmployeeSidebarOrderInputSchema,
  EmployeeSidebarOrderSchema,
  type EmployeeSidebarOrder,
  type RequestContext,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { readContentPrincipal } from '../content-maintenance.ts';
import { getDatabase } from '../core/client.ts';
import { DataAccessError } from '../data.ts';
import { activeDirectoryAssignments } from './employee-directory-sql.ts';

type Scope = { organizationId: string; workspaceId: string; personId: string };
const key = (scope: Scope) =>
  `employee-sidebar-order-v1:${scope.organizationId.toLowerCase()}:${scope.workspaceId.toLowerCase()}`;

export function employeeSidebarOrderJoin(tx: TransactionSql, scope: Scope) {
  return tx`left join allrice_settings employee_order
    on employee_order.scope_type='user' and employee_order.scope_id=${scope.personId}
      and employee_order.key=${key(scope)}
  left join lateral (
    select (employee_order.value->>'revision')::int revision, (
      select ord.position from jsonb_array_elements_text(employee_order.value->'employeeInstanceIds')
        with ordinality ord(id,position) where lower(ord.id)=i.id::text
      order by ord.position limit 1
    ) position
  ) pref on true`;
}

async function readSavedOrder(tx: TransactionSql, scope: Scope) {
  const [row] = await tx<{ value: unknown }[]>`
    select value from allrice_settings where
      scope_type='user' and scope_id=${scope.personId} and key=${key(scope)}
  `;
  const parsed = EmployeeSidebarOrderSchema.safeParse(row?.value);
  return parsed.success
    ? parsed.data
    : { revision: 0, employeeInstanceIds: [] };
}

// Every writer holds the same user identity lock before touching this key.
async function writeOrder(
  tx: TransactionSql,
  scope: Scope,
  current: EmployeeSidebarOrder,
  employeeInstanceIds: string[],
) {
  const order = { revision: current.revision + 1, employeeInstanceIds };
  await tx`
    insert into allrice_settings (scope_type,scope_id,key,value,updated_by)
      values ('user',${scope.personId},${key(scope)},${tx.json(order)},${scope.personId})
    on conflict (scope_type,scope_id,key) do update
      set value=excluded.value,updated_by=excluded.updated_by,updated_at=clock_timestamp()
  `;
  return order;
}

/** Call after the employee write, inside the transaction holding the user lock. */
export async function updateEmployeeSidebarMembership(
  tx: TransactionSql,
  scope: Scope,
  ids: readonly string[],
  operation: 'prepend' | 'remove',
) {
  const current = await readSavedOrder(tx, scope);
  const instanceIds = ids.map((id) => id.toLowerCase());
  const removing = new Set(instanceIds);
  const remaining = [
    ...new Set(current.employeeInstanceIds.map((id) => id.toLowerCase())),
  ].filter((id) => !removing.has(id));
  return writeOrder(
    tx,
    scope,
    current,
    operation === 'prepend' ? [...instanceIds, ...remaining] : remaining,
  );
}

export async function reorderEmployeeSidebar(
  context: RequestContext,
  input: unknown,
) {
  if (!context.sessionId) throw new DataAccessError('authentication_required');
  const value = EmployeeSidebarOrderInputSchema.parse(input);
  const workspaceId = value.workspaceId.toLowerCase();
  if (context.workspaceId && context.workspaceId.toLowerCase() !== workspaceId)
    throw new DataAccessError('authorization_denied');
  const scopedContext = { ...context, workspaceId };
  const instanceIds = value.employeeInstanceIds.map((id) => id.toLowerCase());
  const database = getDatabase();
  const result = await database.begin(async (tx) => {
    await tx`set local lock_timeout='500ms'`;
    const principal = await readContentPrincipal(
      scopedContext,
      tx,
      'update_user',
    );
    if (!principal?.writable) throw new DataAccessError('authorization_denied');
    const scope = {
      organizationId: context.organizationId,
      workspaceId,
      personId: principal.userId,
    };
    const stored = await readSavedOrder(tx, scope);
    const roster = await tx<{ id: string }[]>`
      select i.id from allrice_employee_instances i
      ${employeeSidebarOrderJoin(tx, scope)}
      ${activeDirectoryAssignments(tx)}
        and i.organization_id=${scope.organizationId} and i.workspace_id=${scope.workspaceId}
        and i.owner_id=${scope.personId}
      order by pref.position nulls last,i.kind desc,i.created_at,i.id
    `;
    const activeIds = roster.map(({ id }) => id);
    const submitted = new Set(instanceIds);
    const order = { revision: stored.revision, employeeInstanceIds: activeIds };
    const conflict =
      value.expectedRevision !== stored.revision ||
      instanceIds.length !== activeIds.length ||
      !activeIds.every((id) => submitted.has(id));
    const updated =
      !conflict && activeIds.some((id, index) => instanceIds[index] !== id)
        ? await writeOrder(tx, scope, order, instanceIds)
        : order;
    if (!(await readContentPrincipal(scopedContext, tx))?.writable)
      throw new DataAccessError('authorization_denied');
    return { conflict, order: updated };
  });
  if (!(await readContentPrincipal(scopedContext, database))?.writable)
    throw new DataAccessError('authorization_denied');
  return result;
}
