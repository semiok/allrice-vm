import type { TransactionSql } from 'postgres';
import { getDatabase } from './core/client.ts';
import { DataAccessError } from './data.ts';
import { dEntryReleasePolicyKey } from './d-entry-release-policy.ts';
import { readEmployeeMaterialsSciencePackState } from './science-citation-gate.ts';
import { skillBytesChecksum } from './skill-bundles.ts';

type EmployeeScope = {
  organizationId: string;
  workspaceId: string;
  personId: string;
  employeeInstanceId: string;
  threadId?: string | null;
};

export class SkillAuthorityError extends Error {
  constructor(
    readonly reason:
      | 'lock_busy'
      | 'catalog_changed'
      | 'feed_lost'
      | 'scope_lost'
      | 'revision_changed',
  ) {
    super('Principal skill authority unavailable');
  }
}

/** Bind a verified catalog to the scoped database facts it observed. The
 * installed repository sources are already pinned by the Host release. The
 * first-write caller locks the mutable facts until it queues the request. */
export async function readSkillDispatchSnapshot(
  scope: EmployeeScope,
  signal: AbortSignal,
  sql: ReturnType<typeof getDatabase> | TransactionSql = getDatabase(),
  lock?: { materialPack?: true },
  loginId?: string,
) {
  const {
    organizationId,
    workspaceId,
    personId,
    employeeInstanceId,
    threadId,
  } = scope;
  signal.throwIfAborted();
  if (lock) {
    // Cover inserts and changes to selections owned by the organization.
    // First write already holds admission locks, so never wait for this gate.
    const [gate] = await sql<{ acquired: boolean }[]>`
      select pg_try_advisory_xact_lock_shared(hashtextextended(${`employee-content:${organizationId}`},0)) acquired`;
    if (!gate?.acquired) throw new SkillAuthorityError('lock_busy');
    if (lock.materialPack) {
      const pack = await readEmployeeMaterialsSciencePackState(
        { ...scope, ownerId: personId },
        sql,
        'nowait',
        signal,
      );
      if (!pack.enabled) throw new SkillAuthorityError('revision_changed');
    }
  }
  const query = sql<
    { facts: unknown; login_current: boolean; pack_enabled: boolean }[]
  >`
    with settings as materialized (
      select s.scope_type as kind,s.xmin::text revision,s.value
      from allrice_settings s
      where (s.scope_type='user' and s.scope_id=${personId} and s.key=${`vocational-skill-v1:${organizationId}`})
        or (s.scope_type='system' and s.key='d_entry_account_cutover')
      order by s.scope_type,s.key ${lock ? sql`for share of s nowait` : sql``}
    ), official as (
      select jsonb_object_agg(skill.id,jsonb_build_array(
        skill.state->'installationRevision',skill.state->'installed',
        skill.state->'defaultEnabled',skill.state->'employees'->${employeeInstanceId}::text
      )) facts
      from settings s cross join lateral jsonb_each(
        case when s.kind='user' then s.value else '{}'::jsonb end
      ) as skill(id,state)
      where s.kind='user' and (
        skill.state->'installationRevision' is distinct from '0'::jsonb
        or (skill.state->'employees') ? ${employeeInstanceId}
      )
    ), pack as materialized (
      select p.pack_id,p.xmin::text revision,p.enabled from allrice_organization_industry_packs p
      where p.organization_id=${organizationId} and p.pack_id='allrice.materials-science'
      ${lock && !lock.materialPack ? sql`for share of p nowait` : sql``}
    ), modules as materialized (
      select b.module_id,b.xmin::text revision,b.revoked_at from allrice_employee_module_bindings b
      where b.organization_id=${organizationId} and b.workspace_id=${workspaceId} and b.owner_id=${personId}
        and b.instance_id=${employeeInstanceId} and b.module_id='allrice.materials-science'
      ${lock && !lock.materialPack ? sql`for share of b nowait` : sql``}
    ), personal as materialized (
      select b.id,b.xmin::text binding_revision,i.xmin::text installation_revision,v.xmin::text version_revision
      from allrice_personal_skill_bindings b
      join allrice_personal_skill_installations i on i.id=b.installation_id
        and i.organization_id=b.organization_id and i.owner_id=b.owner_id
      join allrice_personal_skill_versions v on v.id=i.current_version_id and v.installation_id=i.id
        and v.organization_id=i.organization_id and v.owner_id=i.owner_id
      where b.organization_id=${organizationId} and b.workspace_id=${workspaceId}
        and b.owner_id=${personId} and b.instance_id=${employeeInstanceId}
      order by b.id ${lock ? sql`for share of b,i,v nowait` : sql``}
    ), platform as materialized (
      select b.id,b.xmin::text binding_revision,s.xmin::text skill_revision,p.id source_id,p.xmin::text source_revision
      from allrice_employee_instances i
      join allrice_employee_assignments a on a.id=i.assignment_id and a.organization_id=i.organization_id
        and a.workspace_id=i.workspace_id and a.user_id=i.owner_id
      join allrice_employee_dsh_skill_bindings b on b.employee_id=a.employee_id
        and b.organization_id=i.organization_id and b.workspace_id=i.workspace_id
      join allrice_dsh_skills s on s.id=b.skill_id and s.organization_id=b.organization_id and s.workspace_id=b.workspace_id
      join allrice_platform_dsh_skills p on p.name=s.name and p.checksum=s.checksum
      where i.id=${employeeInstanceId} and i.organization_id=${organizationId}
        and i.workspace_id=${workspaceId} and i.owner_id=${personId}
      order by b.id,p.id ${lock ? sql`for share of b,s,p nowait` : sql``}
    )
    select jsonb_build_array(
      (select revision from settings where kind='system'),
      (select facts from official),
      (select jsonb_agg(jsonb_build_object('pack_id',pack_id,'revision',revision) order by pack_id) from pack),
      (select jsonb_agg(jsonb_build_object('module_id',module_id,'revision',revision) order by module_id) from modules),
      (select jsonb_agg(personal order by id) from personal),
      (select jsonb_agg(platform order by id,source_id) from platform),
      (select s.xmin::text from allrice_settings s
        where s.scope_type='system' and s.scope_id is null and s.key=${dEntryReleasePolicyKey}),
      (select jsonb_build_array(i.revision,a.employee_version_id)
        from allrice_employee_instances i
        join allrice_employee_assignments a on a.id=i.assignment_id
          and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
          and a.user_id=i.owner_id and a.active
        join allrice_employees e on e.id=a.employee_id and e.status='active'
          and e.organization_id=a.organization_id and e.workspace_id=a.workspace_id
        where i.id=${employeeInstanceId} and i.organization_id=${organizationId}
          and i.workspace_id=${workspaceId} and i.owner_id=${personId} and i.archived_at is null
          and not exists (
            select 1 from allrice_platform_employee_tenant_assignments d
            where d.organization_id=a.organization_id and d.workspace_id=a.workspace_id
              and d.tenant_employee_id=a.employee_id and not d.active
          ))
    ) facts,
    exists(select 1 from pack where enabled)
      and not exists(select 1 from modules where revoked_at is not null) pack_enabled,
    ${
      loginId
        ? sql`exists (
        select 1 from allrice_sessions l
        join allrice_users u on u.id=l.user_id and u.status='active'
        join allrice_organizations o on o.id=${organizationId} and o.archived_at is null
          and o.slug<>'allrice-platform'
        join allrice_workspaces w on w.id=${workspaceId}
          and w.organization_id=o.id and w.archived_at is null
        join allrice_memberships m on m.user_id=u.id and m.organization_id=o.id
          and m.active and m.role in ('admin','member')
          and (m.workspace_id is null or m.workspace_id=w.id)
        where l.id=${loginId} and l.user_id=${personId} and l.revoked_at is null
          and l.expires_at>clock_timestamp()
      ) ${
        threadId
          ? sql`and exists (
        select 1 from allrice_chat_sessions c
        where c.id=${threadId} and c.organization_id=${organizationId}
          and c.workspace_id=${workspaceId} and c.owner_id=${personId}
          and coalesce(c.employee_instance_id,c.employee_assignment_id)=${employeeInstanceId}
          and c.archived_at is null and c.execution_generation='4.0'
      )`
          : sql``
      }`
        : sql`true`
    } login_current`;
  const cancel = () => query.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (signal.aborted) cancel();
    const [row] = await query;
    signal.throwIfAborted();
    if (!row) throw new DataAccessError('authorization_denied');
    if (!row.login_current) throw new SkillAuthorityError('scope_lost');
    return {
      fence: skillBytesChecksum(
        JSON.stringify([
          organizationId,
          workspaceId,
          personId,
          employeeInstanceId,
          row.facts,
        ]),
      ),
      packEnabled: row.pack_enabled,
    };
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export async function readSkillDispatchFence(
  ...input: Parameters<typeof readSkillDispatchSnapshot>
) {
  return (await readSkillDispatchSnapshot(...input)).fence;
}

export async function matchesSkillDispatchFence(
  scope: EmployeeScope,
  expected: string,
  signal: AbortSignal,
  tx: TransactionSql,
) {
  const materialPack = expected.endsWith(':pack');
  try {
    const actual = await readSkillDispatchFence(
      scope,
      signal,
      tx,
      materialPack ? { materialPack: true } : {},
    );
    return expected === (materialPack ? `${actual}:pack` : actual);
  } catch (error) {
    if (
      error instanceof SkillAuthorityError &&
      error.reason === 'revision_changed'
    )
      return false;
    throw error;
  }
}
