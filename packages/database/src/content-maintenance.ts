import type postgres from 'postgres';
import {
  ContentMaintenanceLevelSchema,
  ContentOwnershipSchema,
  evaluateContentAccess,
  type ContentAccessDecision,
  type ContentOwnership,
  type ContentPrincipal,
  type RequestContext,
} from '@allrice/contracts';
import { getDatabase } from './core/client.ts';
import { DataAccessError } from './data.ts';

type Sql = ReturnType<typeof getDatabase> | postgres.TransactionSql;
export type ContentIdentity = Pick<
  RequestContext,
  'actor' | 'organizationId' | 'workspaceId'
> &
  Partial<Pick<RequestContext, 'sessionId'>>;

function activeContentMembership(
  sql: Sql,
  person: string | postgres.Fragment,
  organization: string | postgres.Fragment,
  workspace: string | null | postgres.Fragment,
  writable = false,
) {
  return sql`exists(select 1 from allrice_memberships m
    where m.organization_id=${organization} and m.user_id=${person} and m.active
      and (m.workspace_id is null or m.workspace_id=${workspace})
      ${writable ? sql`and m.role in ('admin','member')` : sql``})`;
}

/** Never cache this principal in a Session/Run or trust context.memberships.
 * A new read resolves current membership, department and maintenance level.
 * Writes call this inside their transaction, after any storage-quota gate and
 * before locking content. SHARE locks serialize with revocation/profile edits. */
export async function readContentPrincipal(
  context: ContentIdentity,
  sql: Sql = getDatabase(),
  lockForWrite: boolean | 'update_user' = false,
): Promise<ContentPrincipal | null> {
  if (context.actor.type !== 'user') return null;
  if (lockForWrite) {
    await sql`select id from allrice_organizations where id=${context.organizationId} for share`;
    if (context.workspaceId)
      await sql`select id from allrice_workspaces where id=${context.workspaceId} and organization_id=${context.organizationId} for share`;
    if (lockForWrite === 'update_user')
      // Serialize policy version allocation while allowing FK KEY SHARE from
      // publication. No user key is changed by admission.
      await sql`select id from allrice_users where id=${context.actor.id} for no key update`;
    else
      await sql`select id from allrice_users where id=${context.actor.id} for share`;
    if (context.sessionId)
      await sql`select id from allrice_sessions where id=${context.sessionId} and user_id=${context.actor.id} for share`;
    await sql`select id from allrice_memberships where organization_id=${context.organizationId} and user_id=${context.actor.id} and active and (workspace_id is null or workspace_id=${context.workspaceId}) order by id for share`;
    await sql`select user_id from allrice_organization_people where organization_id=${context.organizationId} and user_id=${context.actor.id} for share`;
  }
  const [row] = await sql<
    {
      department_id: string | null;
      maintenance_level: string;
      writable: boolean;
    }[]
  >`select d.id as department_id,coalesce(p.content_maintenance_level,'personal') as maintenance_level,
      ${activeContentMembership(sql, sql`u.id`, sql`o.id`, context.workspaceId, true)} as writable
    from allrice_users u join allrice_organizations o on o.id=${context.organizationId} and o.archived_at is null
    left join allrice_organization_people p on p.organization_id=o.id and p.user_id=u.id
    left join allrice_departments d on d.organization_id=o.id and d.id=p.department_id and d.archived_at is null
    where u.id=${context.actor.id} and u.status='active'
      and ${activeContentMembership(sql, sql`u.id`, sql`o.id`, context.workspaceId)}
      and (${context.workspaceId}::uuid is null or exists(select 1 from allrice_workspaces w where w.id=${context.workspaceId} and w.organization_id=o.id and w.archived_at is null))
      and (${context.sessionId ?? null}::uuid is null or exists(select 1 from allrice_sessions s where s.id=${context.sessionId ?? null} and s.user_id=u.id and s.revoked_at is null and s.expires_at>clock_timestamp()))`;
  return row
    ? {
        userId: context.actor.id,
        organizationId: context.organizationId,
        departmentId: row.department_id,
        maintenanceLevel: ContentMaintenanceLevelSchema.parse(
          row.maintenance_level,
        ),
        writable: row.writable,
      }
    : null;
}

/** The caller resolved this identity in the same read snapshot. Only the
 * workspace and its applicable memberships can differ for a retained origin. */
export async function readContentWorkspaceMemberships(
  tx: postgres.TransactionSql,
  principal: ContentPrincipal,
  workspaceIds: readonly string[],
) {
  if (!workspaceIds.length) return new Map<string, boolean>();
  const rows = await tx<{ id: string; writable: boolean }[]>`
    select w.id,${activeContentMembership(tx, principal.userId, tx`w.organization_id`, tx`w.id`, true)} as writable
    from allrice_workspaces w
    where w.id=any(${[...workspaceIds]}::uuid[]) and w.organization_id=${principal.organizationId}
      and w.archived_at is null
      and ${activeContentMembership(tx, principal.userId, tx`w.organization_id`, tx`w.id`)}
  `;
  return new Map(rows.map(({ id, writable }) => [id, writable]));
}

/** Evaluate ownership in the caller's read snapshot, including the current
 * department even when the viewer has company-wide maintenance rights. */
export async function readContentOwnershipAccess(
  tx: postgres.TransactionSql,
  principal: ContentPrincipal,
  ownerships: readonly ContentOwnership[],
) {
  const decisions = new Map(
    ownerships.map((ownership) => [
      ownership,
      evaluateContentAccess(principal, ownership),
    ]),
  );
  const departments = ownerships.flatMap((ownership) =>
    ownership.scope === 'department' && decisions.get(ownership)?.canRead
      ? [ownership.departmentId]
      : [],
  );
  if (departments.length) {
    const rows = await tx<{ id: string }[]>`select id from allrice_departments
      where organization_id=${principal.organizationId}
        and id=any(${departments}::uuid[]) and archived_at is null`;
    const active = new Set(rows.map(({ id }) => id));
    for (const ownership of ownerships) {
      if (
        ownership.scope === 'department' &&
        decisions.get(ownership)?.canRead &&
        !active.has(ownership.departmentId.toLowerCase())
      )
        decisions.set(ownership, {
          canRead: false,
          canMaintain: false,
          readReason: 'department_unavailable',
          maintenanceReason: 'department_unavailable',
        });
    }
  }
  return decisions;
}

/** Ownership comes from the authoritative content row, not a user's choice of
 * scope. For new content the caller checks the requested target before insert.
 * Platform writes keep using their separate, existing administration boundary. */
export async function getContentAccess(
  context: ContentIdentity,
  ownershipInput: ContentOwnership,
  sql: Sql = getDatabase(),
  lockForWrite = false,
): Promise<ContentAccessDecision> {
  const ownership = ContentOwnershipSchema.parse(ownershipInput);
  const principal = await readContentPrincipal(context, sql, lockForWrite);
  const decision = evaluateContentAccess(principal, ownership);
  if (!decision.canRead || ownership.scope !== 'department') return decision;
  const [department] = lockForWrite
    ? await sql`select id from allrice_departments where organization_id=${ownership.organizationId} and id=${ownership.departmentId} and archived_at is null for share`
    : await sql`select id from allrice_departments where organization_id=${ownership.organizationId} and id=${ownership.departmentId} and archived_at is null`;
  return department
    ? decision
    : {
        canRead: false,
        canMaintain: false,
        readReason: 'department_unavailable',
        maintenanceReason: 'department_unavailable',
      };
}

export async function requireContentMaintenance(
  context: ContentIdentity,
  ownership: ContentOwnership,
  tx: postgres.TransactionSql | postgres.Sql,
  lock = true,
) {
  const decision = await getContentAccess(context, ownership, tx, lock);
  if (!decision.canMaintain) throw new DataAccessError('authorization_denied');
  return decision;
}
