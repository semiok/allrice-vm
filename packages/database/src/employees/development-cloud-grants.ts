import { createHash } from 'node:crypto';
import {
  BrowserProfileSchema,
  CloudExecutionProfileSchema,
  isNativeWorkflowMetadataSupported,
  WorkflowSkillFrontmatterSchema,
  type DEntryIdentity,
  type OfficialSkillSource,
} from '@allrice/contracts';
import type postgres from 'postgres';
import {
  dEntryCutoverSettingQuery,
  parseDEntryCutoverSetting,
  readDEntryCutoverState,
} from '../d-entry-account-cutover.ts';
import {
  active,
  current,
  parseSelections,
  type Selection,
} from './vocational-skill-selection.ts';

type Tx = postgres.TransactionSql;
export type CloudGrantKind = 'compute' | 'browser';
type BrowserSkillScope = {
  organizationId: string | postgres.Fragment;
  workspaceId: string | postgres.Fragment;
  ownerId?: string | postgres.Fragment;
  employeeInstanceId?: string | postgres.Fragment;
};
type Scope = BrowserSkillScope & {
  organizationId: string;
  workspaceId: string;
  personIds?: readonly string[];
  employeeId?: string;
  employeeInstanceId?: string;
  kinds?: readonly CloudGrantKind[];
};
export type ManagedCloudGrantSkill = Pick<
  OfficialSkillSource,
  'id' | 'name' | 'tier' | 'requiredToolRefs'
>;

const browserSkillTools = new Set(['browser.workspace', 'browser.run']);

/** Static in-memory projection of official vocational skills requiring managed
 * browser tools (verified against skills/vocational/managed-catalog.json by
 * unit tests). Keeping this in memory guarantees zero file I/O while holding
 * database locks, even on cold-start processes. */
export const managedVocationalBrowserSkills = [
  {
    id: 'f23bc35e-2c1b-4aca-89e3-f6ca8e2b37e8',
    name: 'browser-research',
    tier: 'preinstalled',
    requiredToolRefs: ['browser.workspace', 'browser.run'],
  },
] as const satisfies readonly ManagedCloudGrantSkill[];

/** Normalized leaf advisory lock key shared by automatic cloud grant
 * preparation and explicit admin install/revoke writers. */
export function cloudGrantPrepareLockKey(
  organizationId: string,
  workspaceId: string,
  kind: CloudGrantKind,
) {
  return `cloud-grant-prepare:${organizationId.toLowerCase()}:${workspaceId.toLowerCase()}:${kind}`;
}

function stableGrantId(key: string) {
  const h = createHash('sha256').update(key).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const browserSkills = managedVocationalBrowserSkills.filter(
  ({ requiredToolRefs }) =>
    requiredToolRefs.some((ref) => browserSkillTools.has(ref)),
);
const browserSkillNames = browserSkills.map(({ name }) => name);

type BrowserSkillEmployee = {
  owner_id: string;
  instance_id: string;
  employee_version_id: string;
  vocational_settings: unknown;
};

type VocationalBrowserSkillFacts = {
  cutover: unknown;
  employee: BrowserSkillEmployee | null;
  ordinary_names: string[];
  procedure_frontmatter: unknown[];
};

function browserSkillEmployees(
  tx: postgres.ISql,
  scope: BrowserSkillScope & Pick<Scope, 'personIds' | 'employeeId'>,
) {
  const { organizationId, workspaceId } = scope;
  return tx<BrowserSkillEmployee[]>`
    select i.owner_id,i.id as instance_id,a.employee_version_id,s.value as vocational_settings
    from allrice_employee_instances i
    join allrice_employee_assignments a on a.id=i.assignment_id
      and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
      and a.user_id=i.owner_id and a.active
    join allrice_employees e on e.id=a.employee_id
      and e.organization_id=a.organization_id and e.workspace_id=a.workspace_id
      and e.status='active'
    join allrice_organizations o on o.id=i.organization_id and o.archived_at is null
    join allrice_workspaces w on w.id=i.workspace_id and w.organization_id=o.id and w.archived_at is null
    join allrice_users u on u.id=i.owner_id and u.status='active'
    left join allrice_settings s on s.scope_type='user' and s.scope_id=i.owner_id
      and s.key=('vocational-skill-v1:' || i.organization_id::text)
    where i.organization_id=${organizationId} and i.workspace_id=${workspaceId}
      and i.archived_at is null
      and exists(select 1 from allrice_memberships m
        where m.organization_id=i.organization_id and m.user_id=i.owner_id
          and (m.workspace_id is null or m.workspace_id=i.workspace_id)
          and m.active and m.role in ('admin','member'))
      and not exists(select 1 from allrice_platform_employee_tenant_assignments d
        where d.organization_id=a.organization_id and d.workspace_id=a.workspace_id
          and d.tenant_employee_id=a.employee_id and not d.active)
      ${scope.ownerId ? tx`and i.owner_id=${scope.ownerId}` : tx``}
      ${scope.personIds ? tx`and i.owner_id=any(${tx.array([...scope.personIds])}::uuid[])` : tx``}
      ${scope.employeeId ? tx`and a.employee_id=${scope.employeeId}` : tx``}
      ${scope.employeeInstanceId ? tx`and i.id=${scope.employeeInstanceId}` : tx``}
    order by i.owner_id,i.id`;
}

function personalBrowserSkillShadows(
  tx: postgres.ISql,
  { organizationId, workspaceId }: BrowserSkillScope,
  candidateInstanceIds: string[] | postgres.Fragment,
) {
  const instances = Array.isArray(candidateInstanceIds)
    ? tx`${tx.array(candidateInstanceIds)}::uuid[]`
    : candidateInstanceIds;
  return tx<{ instance_id: string; name: string }[]>`
    select b.instance_id,i.name from allrice_personal_skill_bindings b
    join allrice_personal_skill_installations i on i.id=b.installation_id
      and i.organization_id=b.organization_id and i.owner_id=b.owner_id and i.state='installed'
    join allrice_personal_skill_versions v on v.id=i.current_version_id
      and v.installation_id=i.id and v.organization_id=i.organization_id and v.owner_id=i.owner_id
    where b.instance_id=any(${instances})
      and b.organization_id=${organizationId} and b.workspace_id=${workspaceId}
      and b.enabled and i.name=any(${tx.array(browserSkillNames)}::text[])
      and coalesce(jsonb_array_length(v.resource_manifest->'resources'),0)=0
      and (v.definition#>>'{invocation,userInvocable}'='true'
        or v.definition#>>'{invocation,modelInvocable}'='true')`;
}

function procedureBrowserSkillShadows(
  tx: postgres.ISql,
  { organizationId, workspaceId }: BrowserSkillScope,
  candidateInstanceIds: string[] | postgres.Fragment,
) {
  const instances = Array.isArray(candidateInstanceIds)
    ? tx`${tx.array(candidateInstanceIds)}::uuid[]`
    : candidateInstanceIds;
  return tx<{ instance_id: string; frontmatter: unknown }[]>`
    select s.instance_id,a.content->'skillPackage'->'frontmatter' as frontmatter
    from allrice_employee_content_sets s
    join allrice_employee_content_revisions r on r.id=s.active_revision_id and r.set_id=s.id
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(r.manifest->'scenes')='array' then r.manifest->'scenes' else '[]'::jsonb end
    ) scene
    cross join lateral (
      select
        case when ref->>'sourceKind'='procedure'
          and (ref->>'revisionId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then (ref->>'revisionId')::uuid end as revision_id,
        case when ref->>'sourceKind'='procedure'
          and (ref->>'contentId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then (ref->>'contentId')::uuid end as content_id,
        ref->>'digest' as digest
      from jsonb_array_elements(
        case when jsonb_typeof(scene->'references')='array' then scene->'references' else '[]'::jsonb end
      ) ref
      where ref->>'sourceKind'='procedure'
    ) proc
    join allrice_company_assets ca on ca.id=proc.content_id
      and ca.organization_id=s.organization_id
      and ca.kind='procedure'
      and ca.state='published'
      and (ca.content_scope<>'personal' or ca.owner_id=s.owner_id)
      and (ca.content_workspace_id is null or ca.content_workspace_id=s.workspace_id)
    join allrice_company_asset_revisions a on a.id=proc.revision_id
      and a.asset_id=ca.id and a.organization_id=ca.organization_id
      and a.digest=proc.digest
    where s.instance_id=any(${instances})
      and s.organization_id=${organizationId} and s.workspace_id=${workspaceId}
      and s.scope='personal'
      and coalesce(scene->>'nativeDisabled','false')<>'true'
      and case when jsonb_typeof(scene->'references')='array' then jsonb_array_length(scene->'references') else 0 end = 1
      and proc.revision_id is not null and proc.content_id is not null
      and exists(select 1 from allrice_company_asset_publications p
        where p.asset_id=ca.id and p.revision_id=a.id)
      and case when jsonb_typeof(a.content->'skillPackage'->'bundle'->'resources')='array'
        then jsonb_array_length(a.content->'skillPackage'->'bundle'->'resources') else -1 end = 0
      and (a.content#>>'{skillPackage,frontmatter,invocation,userInvocable}'='true'
        or a.content#>>'{skillPackage,frontmatter,invocation,modelInvocable}'='true')
      and a.content#>>'{skillPackage,frontmatter,name}'=any(${tx.array(browserSkillNames)}::text[])`;
}

function procedureSkillName(frontmatter: unknown) {
  const parsed = WorkflowSkillFrontmatterSchema.safeParse(frontmatter);
  if (
    parsed.success &&
    isNativeWorkflowMetadataSupported(parsed.data) &&
    (parsed.data.invocation.userInvocable ||
      parsed.data.invocation.modelInvocable)
  )
    return parsed.data.name;
  return null;
}

function activeBrowserSkillNames(
  states: Record<string, Selection>,
  instanceId: string,
) {
  return browserSkills
    .filter((skill) => active(skill, current(skill, states), instanceId))
    .map(({ name }) => name);
}

async function findVocationalBrowserUsers(tx: postgres.Sql | Tx, scope: Scope) {
  if (!browserSkills.length) return [];
  const rows = await browserSkillEmployees(tx, scope);
  if (!rows.length) return [];
  const selectionsByOwner = new Map<string, Record<string, Selection>>();
  const candidates: {
    ownerId: string;
    instanceId: string;
    skillNames: string[];
  }[] = [];
  for (const row of rows) {
    let states = selectionsByOwner.get(row.owner_id);
    if (!states) {
      states = parseSelections(row.vocational_settings);
      selectionsByOwner.set(row.owner_id, states);
    }
    const skillNames = activeBrowserSkillNames(states, row.instance_id);
    if (skillNames.length)
      candidates.push({
        ownerId: row.owner_id,
        instanceId: row.instance_id,
        skillNames,
      });
  }
  if (!candidates.length) return [];
  const candidateInstanceIds = candidates.map(({ instanceId }) => instanceId);
  const shadowed = new Map<string, Set<string>>();
  const addShadowed = (instanceId: string, name: string | null) => {
    if (!name) return;
    let names = shadowed.get(instanceId);
    if (!names) {
      names = new Set<string>();
      shadowed.set(instanceId, names);
    }
    names.add(name);
  };
  const ordinary = await personalBrowserSkillShadows(
    tx,
    scope,
    candidateInstanceIds,
  );
  for (const row of ordinary) addShadowed(row.instance_id, row.name);
  const procedures = await procedureBrowserSkillShadows(
    tx,
    scope,
    candidateInstanceIds,
  );
  for (const row of procedures)
    addShadowed(row.instance_id, procedureSkillName(row.frontmatter));
  const owners = new Set<string>();
  for (const candidate of candidates) {
    const occupied = shadowed.get(candidate.instanceId);
    if (candidate.skillNames.some((name) => !occupied?.has(name)))
      owners.add(candidate.ownerId);
  }
  return [...owners];
}

/** Correlated check for settling and delivering an already-open cloud browser.
 * Scope is supplied by the authenticated opening's immutable claim. */
export function activeDEntryBrowserOpeningSkill(
  sql: postgres.ISql,
  scope: BrowserSkillScope & {
    employeeInstanceId: postgres.Fragment;
    employeeVersionId: postgres.Fragment;
    pins: postgres.Fragment;
  },
) {
  const instances = sql`array[${scope.employeeInstanceId}]::uuid[]`;
  return sql`exists (
    select 1 from (${browserSkillEmployees(sql, scope)}) employee
    cross join jsonb_to_recordset(${sql.json(
      browserSkills.map(({ id, name, tier }) => ({
        id,
        name,
        preinstalled: tier === 'preinstalled',
      })),
    )}::jsonb) as skill(id text,name text,preinstalled boolean)
    left join lateral (
      select employee.vocational_settings->skill.id as selection
    ) setting on true
    where employee.employee_version_id=${scope.employeeVersionId}
      and coalesce((setting.selection->>'installed')::boolean,skill.preinstalled)
      and coalesce((setting.selection->'employees'->employee.instance_id::text->>'enabled')::boolean,
        (setting.selection->>'defaultEnabled')::boolean,skill.preinstalled)
      and ${scope.pins} @> jsonb_build_array(jsonb_build_object('id',skill.id))
      and not exists (
        select 1 from (${personalBrowserSkillShadows(sql, scope, instances)}) shadow where shadow.name=skill.name
      )
      and not exists (
        select 1 from (${procedureBrowserSkillShadows(sql, scope, instances)}) shadow
        where shadow.frontmatter->>'name'=skill.name
      )
  )`;
}

/** Keep the cutover, employee and shadowing facts in the caller's read snapshot. */
export function vocationalBrowserSkillFactsQuery(
  sql: postgres.Sql | Tx,
  identity: DEntryIdentity,
) {
  const scope = {
    organizationId: identity.organizationId,
    workspaceId: identity.workspaceId,
    personIds: [identity.personId],
    employeeInstanceId: identity.employeeInstanceId,
  };
  const instances = [identity.employeeInstanceId];
  return sql<VocationalBrowserSkillFacts[]>`
    select
      (select value from (${dEntryCutoverSettingQuery(sql)}) cutover limit 1) as cutover,
      (select row_to_json(employee) from (${browserSkillEmployees(sql, scope)}) employee) as employee,
      coalesce((select jsonb_agg(name) from (${personalBrowserSkillShadows(sql, scope, instances)}) shadow), '[]'::jsonb) as ordinary_names,
      coalesce((select jsonb_agg(frontmatter) from (${procedureBrowserSkillShadows(sql, scope, instances)}) shadow), '[]'::jsonb) as procedure_frontmatter`;
}

export function hasVocationalBrowserSkillFromFacts(
  facts?: VocationalBrowserSkillFacts | null,
) {
  if (
    !facts?.employee ||
    !facts.cutover ||
    parseDEntryCutoverSetting(facts.cutover).state !== 'new-open'
  )
    return false;
  const occupied = new Set([
    ...facts.ordinary_names,
    ...facts.procedure_frontmatter.map(procedureSkillName),
  ]);
  return activeBrowserSkillNames(
    parseSelections(facts.employee.vocational_settings),
    facts.employee.instance_id,
  ).some((name) => !occupied.has(name));
}

export async function hasVocationalBrowserSkill(
  sql: postgres.Sql | Tx,
  identity: DEntryIdentity,
) {
  const [facts] = await vocationalBrowserSkillFactsQuery(sql, identity);
  return hasVocationalBrowserSkillFromFacts(facts);
}

/** Existing cloud grants remain the execution authority. A revoked/paused grant
 * suppresses automatic preparation, including after restart or republishing. */
export async function prepareTenantCloudGrants(tx: Tx, scope: Scope) {
  const { organizationId, workspaceId } = scope;
  const orgKey = organizationId.toLowerCase();
  const wsKey = workspaceId.toLowerCase();
  const kinds = scope.kinds ?? (['compute', 'browser'] as const);
  if (!kinds.length) return;
  const targets = await tx<
    {
      id: string;
      capabilities: string[];
      metadata: { profile?: unknown; browserProfile?: unknown };
    }[]
  >`
    select id,capabilities,metadata from allrice_execution_targets
    where organization_id=${organizationId} and workspace_id=${workspaceId} and kind='cloud_sandbox'
      and state='online' and metadata->>'managedBy'='allrice' order by created_at desc,id`;
  if (!targets.length) return;
  let cutover: string | undefined;
  for (const kind of kinds) {
    const target = targets.find((t) =>
      t.capabilities.includes(
        kind === 'compute' ? 'process.execute' : 'browser.navigate',
      ),
    );
    const parsed =
      kind === 'compute'
        ? CloudExecutionProfileSchema.safeParse(target?.metadata.profile)
        : BrowserProfileSchema.safeParse(target?.metadata.browserProfile);
    if (!target || !parsed.success) continue;
    const publishedUsers = await tx<{ user_id: string }[]>`
      select distinct a.user_id from allrice_employee_assignments a
      join allrice_employee_versions v on v.id=a.employee_version_id
      join allrice_platform_employee_tenant_assignments d on d.tenant_employee_id=a.employee_id
        and d.organization_id=a.organization_id and d.workspace_id=a.workspace_id and d.active
      join allrice_memberships m on m.organization_id=a.organization_id and m.user_id=a.user_id
        and (m.workspace_id is null or m.workspace_id=a.workspace_id) and m.active and m.role in ('admin','member')
      join allrice_users u on u.id=a.user_id and u.status='active'
      where a.organization_id=${organizationId} and a.workspace_id=${workspaceId} and a.active
        ${scope.personIds ? tx`and a.user_id=any(${tx.array([...scope.personIds])}::uuid[])` : tx``}
        ${scope.employeeId ? tx`and a.employee_id=${scope.employeeId}` : tx``}
        and (v.manifest->'capabilityBindings'->'toolNames' ? ${kind === 'compute' ? 'cloud.process.execute' : 'browser.workspace'}
          or (${kind === 'compute'} and v.manifest->'capabilityBindings'->'toolNames' ? 'python.execute'))`;
    const sourceByUser = new Map<string, 'published' | 'vocational'>();
    for (const { user_id } of publishedUsers)
      sourceByUser.set(user_id, 'published');
    if (kind === 'browser') {
      cutover ??= await readDEntryCutoverState(tx);
      if (cutover === 'new-open') {
        for (const userId of await findVocationalBrowserUsers(tx, scope))
          if (!sourceByUser.has(userId)) sourceByUser.set(userId, 'vocational');
      }
    }
    const userIds = [...sourceByUser.keys()].sort();
    if (!userIds.length) continue;
    // Leaf advisory lock per workspace + kind serializes concurrent initial
    // issuance, legacy upgrades, and admin install/revoke without inverting
    // deployment/content/run/target locks.
    await tx`select pg_advisory_xact_lock(hashtextextended(${cloudGrantPrepareLockKey(organizationId, workspaceId, kind)},0))`;
    type ExistingGrantRow = {
      id: string;
      owner_id: string;
      enabled: boolean;
      revoked_at: Date | null;
      profile?: { network?: unknown } | null;
    };
    const existingRows: ExistingGrantRow[] =
      kind === 'compute'
        ? await tx<ExistingGrantRow[]>`
            select id,owner_id,enabled,revoked_at from allrice_cloud_execution_grants
            where organization_id=${organizationId} and workspace_id=${workspaceId}
              and owner_id=any(${tx.array(userIds)}::uuid[])
            order by owner_id,created_at,id for share`
        : await tx<ExistingGrantRow[]>`
            select id,owner_id,enabled,revoked_at,profile from allrice_browser_control_grants
            where organization_id=${organizationId} and workspace_id=${workspaceId}
              and owner_id=any(${tx.array(userIds)}::uuid[]) and transport='cloud'
            order by owner_id,created_at,id for share`;
    const existingByOwner = new Map<string, ExistingGrantRow[]>();
    for (const row of existingRows) {
      let list = existingByOwner.get(row.owner_id);
      if (!list) {
        list = [];
        existingByOwner.set(row.owner_id, list);
      }
      list.push(row);
    }
    const activeUsers: string[] = [];
    for (const userId of userIds) {
      const existing = existingByOwner.get(userId) ?? [];
      if (existing.some((g) => !g.enabled || g.revoked_at !== null)) continue;
      activeUsers.push(userId);
    }
    if (!activeUsers.length) continue;
    if (kind === 'browser') {
      const upgradeCandidates = activeUsers.filter((userId) =>
        (existingByOwner.get(userId) ?? []).some(
          (g) => g.profile?.network === 'public_https',
        ),
      );
      if (upgradeCandidates.length) {
        // Issue a successor for automatic legacy defaults. Keep the old grant
        // immutable so an in-flight task (including one still opening) keeps its binding.
        const legacyRows = await tx<{ id: string; owner_id: string }[]>`
          select g.id,g.owner_id from allrice_browser_control_grants g
          where g.organization_id=${organizationId} and g.workspace_id=${workspaceId}
            and g.owner_id=any(${tx.array(upgradeCandidates)}::uuid[])
            and g.target_id=${target.id} and g.transport='cloud' and g.enabled and g.revoked_at is null
            and g.profile->>'network'='public_https' and (g.profile->>'lifetimeMs')::integer in (300000,600000)
            and (g.profile->>'maximumFileBytes')::integer in (1000000,2000000,9000000)
            and g.profile->>'allowUploads'='true' and g.profile->>'allowDownloads'='true' and g.profile->>'allowHumanCredentials'='true'
            and g.profile<>${tx.json(parsed.data)}
            and exists(select 1 from allrice_audit_events a where a.resource_id=g.id and a.action='tenant.cloud.prepared')
            and not exists(select 1 from allrice_browser_control_grants successor where successor.organization_id=g.organization_id
              and successor.workspace_id=g.workspace_id and successor.owner_id=g.owner_id and successor.transport='cloud'
              and successor.created_at>g.created_at)
          order by g.owner_id,g.created_at desc,g.id for share of g`;
        const legacyByOwner = new Map<string, string>();
        for (const row of legacyRows)
          if (!legacyByOwner.has(row.owner_id))
            legacyByOwner.set(row.owner_id, row.id);
        if (legacyByOwner.size) {
          const successorOwners = [...legacyByOwner.keys()].sort();
          const successorIds = successorOwners.map((ownerId) =>
            stableGrantId(
              `auto-cloud-grant-successor:v1:browser:${orgKey}:${wsKey}:${ownerId.toLowerCase()}:${legacyByOwner.get(ownerId)!.toLowerCase()}`,
            ),
          );
          const insertedSuccessors = await tx<
            { id: string; owner_id: string }[]
          >`
            insert into allrice_browser_control_grants(id,organization_id,workspace_id,owner_id,target_id,version,profile,enabled)
            select row.id,${organizationId},${workspaceId},row.owner_id,${target.id},1,${tx.json(parsed.data)},true
            from unnest(${tx.array(successorIds)}::uuid[],${tx.array(successorOwners)}::uuid[]) as row(id,owner_id)
            on conflict do nothing
            returning id,owner_id`;
          if (insertedSuccessors.length) {
            const auditIds = insertedSuccessors.map(({ id }) => id);
            const auditMeta = insertedSuccessors.map(({ owner_id }) =>
              JSON.stringify({
                ownerId: owner_id,
                targetId: target.id,
                predecessorId: legacyByOwner.get(owner_id)!,
              }),
            );
            await tx`
              insert into allrice_audit_events(organization_id,workspace_id,action,resource_type,resource_id,decision,reason,metadata)
              select ${organizationId},${workspaceId},'tenant.cloud.prepared','browser_grant',row.id,'recorded','platform_browser_defaults',row.metadata::jsonb
              from unnest(${tx.array(auditIds)}::uuid[],${tx.array(auditMeta)}::text[]) as row(id,metadata)`;
          }
        }
      }
    }
    // Issue an initial automatic grant only when the user has zero existing
    // cloud grants of this kind, preserving explicit restricted origin grants
    // regardless of whether the user holds published or custom employees.
    const initialOwners = activeUsers.filter(
      (userId) => (existingByOwner.get(userId) ?? []).length === 0,
    );
    if (!initialOwners.length) continue;
    const grantIds = initialOwners.map((ownerId) =>
      stableGrantId(
        `auto-cloud-grant:v1:${kind}:${orgKey}:${wsKey}:${ownerId.toLowerCase()}`,
      ),
    );
    const inserted =
      kind === 'compute'
        ? await tx<{ id: string; owner_id: string }[]>`
            insert into allrice_cloud_execution_grants(id,organization_id,workspace_id,owner_id,target_id,version,profile,enabled)
            select row.id,${organizationId},${workspaceId},row.owner_id,${target.id},1,${tx.json(parsed.data)},true
            from unnest(${tx.array(grantIds)}::uuid[],${tx.array(initialOwners)}::uuid[]) as row(id,owner_id)
            on conflict do nothing
            returning id,owner_id`
        : await tx<{ id: string; owner_id: string }[]>`
            insert into allrice_browser_control_grants(id,organization_id,workspace_id,owner_id,target_id,version,profile,enabled)
            select row.id,${organizationId},${workspaceId},row.owner_id,${target.id},1,${tx.json(parsed.data)},true
            from unnest(${tx.array(grantIds)}::uuid[],${tx.array(initialOwners)}::uuid[]) as row(id,owner_id)
            on conflict do nothing
            returning id,owner_id`;
    if (inserted.length) {
      const auditIds = inserted.map(({ id }) => id);
      const auditReasons = inserted.map(({ owner_id }) =>
        sourceByUser.get(owner_id) === 'published'
          ? 'published_employee_membership'
          : 'vocational_employee_membership',
      );
      const auditMeta = inserted.map(({ owner_id }) =>
        JSON.stringify({ ownerId: owner_id, targetId: target.id }),
      );
      await tx`
        insert into allrice_audit_events(organization_id,workspace_id,action,resource_type,resource_id,decision,reason,metadata)
        select ${organizationId},${workspaceId},'tenant.cloud.prepared',${kind === 'compute' ? 'cloud_grant' : 'browser_grant'},row.id,'recorded',row.reason,row.metadata::jsonb
        from unnest(${tx.array(auditIds)}::uuid[],${tx.array(auditReasons)}::text[],${tx.array(auditMeta)}::text[]) as row(id,reason,metadata)`;
    }
  }
}
