import { installationAllows } from '@allrice/contracts/deployment';
/**
 * 4.2.5 Industry Pack storage & opt-out inheritance gatekeeper.
 *
 * Canonical lock order (D4.1 / D4.2, strictly top-down across all entry points):
 *   1. allrice_organizations (FOR NO KEY UPDATE in admin mutations; FOR SHARE in member writes via readContentPrincipal)
 *   2. allrice_workspaces / allrice_users / allrice_sessions / allrice_memberships / allrice_organization_people (FOR SHARE via readContentPrincipal)
 *   3. allrice_organization_industry_packs (FOR UPDATE in admin mutations; FOR SHARE in member opt-out writes)
 *   4. allrice_employee_instances (single-statement ORDER BY id; NO KEY UPDATE for employee pack writes)
 *   5. allrice_employee_module_bindings (single-statement ORDER BY instance_id FOR UPDATE)
 *
 * Transaction discipline (D3):
 *   - Zero external HTTP, zero filesystem I/O, zero secondary PG connections inside transactions.
 *   - Write transactions enforce local lock_timeout='500ms' and statement_timeout='2000ms'.
 *   - All list/update paths execute O(1) SQL statements independent of employee count (D1).
 *   - Idempotent inserts use targetless ON CONFLICT DO NOTHING with same-transaction read-back verification (D4.5).
 */
import type postgres from 'postgres';
import {
  AdminOrganizationIndustryPackSchema,
  AdminOrganizationIndustryPacksResponseSchema,
  AdminUpdateIndustryPackInputSchema,
  INDUSTRY_PACK_RELEASES,
  IndustryPackIdSchema,
  IndustryPackVolumeHealthSchema,
  MeIndustryPackEmployeeStateSchema,
  MeIndustryPacksResponseSchema,
  UpdateIndustryPackEmployeesInputSchema,
  UpdateIndustryPackEmployeesResponseSchema,
  UuidSchema,
  getIndustryPackRelease,
  type AdminOrganizationIndustryPack,
  type AdminOrganizationIndustryPacksResponse,
  type IndustryPackId,
  type IndustryPackMemoryTierMiB,
  type IndustryPackVolumeHealth,
  type MeIndustryPackEmployeeState,
  type MeIndustryPacksResponse,
  type RequestContext,
  type UpdateIndustryPackEmployeesResponse,
} from '@allrice/contracts';
import { getDatabase } from './core/client.ts';
import { readContentPrincipal } from './content-maintenance.ts';
import { DataAccessError } from './data.ts';
import {
  requireTenantAdministrationAuthority,
  requireTenantAdministrationTarget,
} from './tenant-administration.ts';

type Db = ReturnType<typeof getDatabase>;
type Sql = Db | postgres.TransactionSql;

export type SciencePackErrorCode =
  | 'pack_not_found'
  | 'pack_not_enabled'
  | 'revision_conflict'
  | 'employee_not_found'
  | 'invalid_pack_state';

export class SciencePackError extends Error {
  constructor(readonly code: SciencePackErrorCode) {
    super(code);
    this.name = 'SciencePackError';
  }
}

type OrgPackRow = {
  organization_id: string;
  pack_id: string;
  pack_version: string;
  release_digest: string;
  enabled: boolean;
  memory_tier_mib: number;
  revision: number;
  updated_by: string;
  reason: string;
  created_at: Date;
  updated_at: Date;
};

type EmployeeSummaryRow = {
  pack_id: string | null;
  total_employees: number;
  opted_out_employees: number;
};

const SUPPORTED_PACK_IDS = Object.keys(
  INDUSTRY_PACK_RELEASES,
) as IndustryPackId[];

async function requireLiveMemberPrincipal(
  context: RequestContext,
  workspaceId: string,
  sql: Sql,
  lockForWrite: boolean,
) {
  if (context.actor.type !== 'user' || !context.sessionId)
    throw new DataAccessError('authentication_required');
  if (
    context.workspaceId !== null &&
    context.workspaceId.toLowerCase() !== workspaceId.toLowerCase()
  )
    throw new DataAccessError('authorization_denied');
  const scoped = { ...context, workspaceId };
  const principal = await readContentPrincipal(scoped, sql, lockForWrite);
  if (!principal) {
    const [login] = await sql<{ id: string }[]>`
      select s.id
      from allrice_sessions s
      join allrice_users u on u.id = s.user_id and u.status = 'active'
      where s.id = ${context.sessionId}
        and s.user_id = ${context.actor.id}
        and s.revoked_at is null
        and s.expires_at > clock_timestamp()
      limit 1`;
    if (!login) throw new DataAccessError('authentication_required');
    throw new DataAccessError('authorization_denied');
  }
  return principal;
}

function projectAdminPack(
  organizationId: string,
  packId: IndustryPackId,
  row: OrgPackRow | undefined,
  summary: { totalEmployees: number; optedOutEmployees: number },
  volumeHealth: IndustryPackVolumeHealth,
): AdminOrganizationIndustryPack {
  const release = getIndustryPackRelease(packId);
  const enabled = row?.enabled ?? false;
  const totalEmployees = summary.totalEmployees;
  const optedOutEmployees = enabled
    ? Math.min(summary.optedOutEmployees, totalEmployees)
    : 0;
  const enabledEmployees = enabled
    ? Math.max(0, totalEmployees - optedOutEmployees)
    : 0;
  return AdminOrganizationIndustryPackSchema.parse({
    organizationId,
    packId,
    displayName: release.displayName,
    shortName: release.shortName,
    description: release.description,
    contentVersion: row?.pack_version ?? release.contentVersion,
    releaseDigest: row?.release_digest ?? release.releaseDigest,
    enabled,
    memoryTierMiB: (row?.memory_tier_mib ??
      release.defaultMemoryTierMiB) as IndustryPackMemoryTierMiB,
    supportedMemoryTiersMiB: [...release.supportedMemoryTiersMiB],
    revision: row?.revision ?? 0,
    updatedBy: row?.updated_by ?? null,
    reason: row?.reason ?? null,
    updatedAt: row?.updated_at.toISOString() ?? null,
    volumeHealth,
    volumeCount: release.volumes.length,
    employeeSummary: {
      totalEmployees,
      enabledEmployees,
      optedOutEmployees,
    },
  });
}

async function readAdminPackSummaries(
  sql: Sql,
  organizationId: string,
): Promise<Map<string, { totalEmployees: number; optedOutEmployees: number }>> {
  const rows = await sql<EmployeeSummaryRow[]>`
    with active_instances as (
      select i.id
      from allrice_employee_instances i
      join allrice_workspaces w
        on w.id = i.workspace_id
        and w.organization_id = i.organization_id
        and w.archived_at is null
      join allrice_users u
        on u.id = i.owner_id
        and u.status = 'active'
      join allrice_employee_assignments a
        on a.id = i.assignment_id
        and a.active
        and a.organization_id = i.organization_id
        and a.workspace_id = i.workspace_id
        and a.user_id = i.owner_id
      join allrice_employees e
        on e.id = a.employee_id
        and e.status = 'active'
        and e.organization_id = a.organization_id
        and e.workspace_id = a.workspace_id
      where i.organization_id = ${organizationId}
        and i.archived_at is null
        and exists (
          select 1
          from allrice_memberships m
          where m.organization_id = i.organization_id
            and m.user_id = i.owner_id
            and m.active
            and m.role in ('admin', 'member')
            and (m.workspace_id is null or m.workspace_id = i.workspace_id)
        )
        and not exists (
          select 1
          from allrice_platform_employee_tenant_assignments d
          where d.organization_id = a.organization_id
            and d.workspace_id = a.workspace_id
            and d.tenant_employee_id = a.employee_id
            and not d.active
        )
    ),
    opted_out as (
      select b.module_id as pack_id, count(distinct b.instance_id)::int as opted_out_employees
      from allrice_employee_module_bindings b
      join active_instances ai on ai.id = b.instance_id
      where b.organization_id = ${organizationId}
        and b.module_id = any(${SUPPORTED_PACK_IDS}::text[])
        and b.revoked_at is not null
      group by b.module_id
    ),
    totals as (
      select count(*)::int as total_employees from active_instances
    )
    select
      p.pack_id,
      totals.total_employees,
      coalesce(o.opted_out_employees, 0)::int as opted_out_employees
    from unnest(${SUPPORTED_PACK_IDS}::text[]) as p(pack_id)
    cross join totals
    left join opted_out o on o.pack_id = p.pack_id
    order by p.pack_id`;
  const map = new Map<
    string,
    { totalEmployees: number; optedOutEmployees: number }
  >();
  for (const row of rows) {
    if (!row.pack_id) continue;
    map.set(row.pack_id, {
      totalEmployees: row.total_employees,
      optedOutEmployees: row.opted_out_employees,
    });
  }
  return map;
}

/** Platform admin read of all industry packs configured for a tenant organization (O(1) SQL). */
export async function listAdminOrganizationIndustryPacks(
  context: RequestContext,
  organizationInput: string,
  options?: {
    volumeHealthByPack?: Readonly<
      Partial<Record<IndustryPackId, IndustryPackVolumeHealth>>
    >;
  },
  database: Db = getDatabase(),
): Promise<AdminOrganizationIndustryPacksResponse> {
  const organizationId = UuidSchema.parse(organizationInput).toLowerCase();
  const { packRows, summaries } = await database.begin(
    'isolation level repeatable read read only',
    async (tx) => {
      await requireTenantAdministrationAuthority(context, tx);
      await requireTenantAdministrationTarget(tx, organizationId, null);
      if (!installationAllows('materialsScience'))
        return { packRows: [], summaries: new Map() };
      const packRows = await tx<OrgPackRow[]>`
        select
          organization_id,
          pack_id,
          pack_version,
          release_digest,
          enabled,
          memory_tier_mib,
          revision,
          updated_by,
          reason,
          created_at,
          updated_at
        from allrice_organization_industry_packs
        where organization_id = ${organizationId}
        order by pack_id`;
      const summaries = await readAdminPackSummaries(tx, organizationId);
      return { packRows, summaries };
    },
  );
  const byPack = new Map(packRows.map((row) => [row.pack_id, row]));
  return AdminOrganizationIndustryPacksResponseSchema.parse({
    organizationId,
    packs: (installationAllows('materialsScience')
      ? SUPPORTED_PACK_IDS
      : []
    ).map((packId) => {
      const health = IndustryPackVolumeHealthSchema.parse(
        options?.volumeHealthByPack?.[packId] ?? 'pending_host_probe',
      );
      return projectAdminPack(
        organizationId,
        packId,
        byPack.get(packId),
        summaries.get(packId) ?? { totalEmployees: 0, optedOutEmployees: 0 },
        health,
      );
    }),
  });
}

/** Platform admin atomic toggle / memory tier update for a tenant organization's industry pack. */
export async function readOrganizationIndustryLaunch(
  database: Db | postgres.TransactionSql,
  organizationId: string,
  packId: IndustryPackId,
  lockOrganization = false,
) {
  if (lockOrganization) {
    // Use the same row as the mutation, including when no pack row exists.
    const [organization] = await database`select id from allrice_organizations
      where id=${UuidSchema.parse(organizationId)} and archived_at is null for share nowait`;
    if (!organization) throw new DataAccessError('not_found');
  }
  const [row] = await database<
    Pick<
      OrgPackRow,
      | 'enabled'
      | 'revision'
      | 'pack_version'
      | 'release_digest'
      | 'memory_tier_mib'
    >[]
  >`
    select enabled,revision,pack_version,release_digest,memory_tier_mib
    from allrice_organization_industry_packs
    where organization_id=${UuidSchema.parse(organizationId)} and pack_id=${packId}
  `;
  return row ?? null;
}

export async function setOrganizationIndustryPack(
  context: RequestContext,
  organizationInput: string,
  rawInput: unknown,
  options?: {
    volumeHealth?: IndustryPackVolumeHealth;
  },
  database: Db = getDatabase(),
): Promise<{ pack: AdminOrganizationIndustryPack; changed: boolean }> {
  const organizationId = UuidSchema.parse(organizationInput).toLowerCase();
  const input = AdminUpdateIndustryPackInputSchema.parse(rawInput);
  const release = getIndustryPackRelease(input.packId);
  const volumeHealth = IndustryPackVolumeHealthSchema.parse(
    options?.volumeHealth ?? 'pending_host_probe',
  );

  return database.begin(async (tx) => {
    await tx`set local lock_timeout = '500ms'`;
    await tx`set local statement_timeout = '2000ms'`;
    await requireTenantAdministrationAuthority(context, tx);
    if (!installationAllows('materialsScience'))
      throw new DataAccessError('authorization_denied');

    // Lock 1: allrice_organizations (excludes allrice-platform control plane).
    const [organization] = await tx<{ id: string }[]>`
      select id
      from allrice_organizations
      where id = ${organizationId}
        and archived_at is null
        and slug <> 'allrice-platform'
      for no key update`;
    if (!organization) throw new DataAccessError('not_found');

    // Lock 2: allrice_organization_industry_packs.
    const [existing] = await tx<OrgPackRow[]>`
      select
        organization_id,
        pack_id,
        pack_version,
        release_digest,
        enabled,
        memory_tier_mib,
        revision,
        updated_by,
        reason,
        created_at,
        updated_at
      from allrice_organization_industry_packs
      where organization_id = ${organizationId}
        and pack_id = ${input.packId}
      for update`;

    const nextMemoryTier = (input.memoryTierMiB ??
      existing?.memory_tier_mib ??
      release.defaultMemoryTierMiB) as IndustryPackMemoryTierMiB;
    let saved: OrgPackRow;
    let changed = true;

    if (!existing) {
      if (input.expectedRevision !== 0)
        throw new SciencePackError('revision_conflict');
      // Targetless ON CONFLICT DO NOTHING + same-transaction read-back (D4.5).
      const [inserted] = await tx<OrgPackRow[]>`
        insert into allrice_organization_industry_packs (
          organization_id,
          pack_id,
          pack_version,
          release_digest,
          enabled,
          memory_tier_mib,
          revision,
          updated_by,
          reason
        )
        values (
          ${organizationId},
          ${input.packId},
          ${release.contentVersion},
          ${release.releaseDigest},
          ${input.enabled},
          ${nextMemoryTier},
          1,
          ${context.actor.id},
          ${input.reason}
        )
        on conflict do nothing
        returning
          organization_id,
          pack_id,
          pack_version,
          release_digest,
          enabled,
          memory_tier_mib,
          revision,
          updated_by,
          reason,
          created_at,
          updated_at`;
      if (!inserted) {
        // Concurrent insert won revision 1: verify in same tx and report optimistic conflict.
        const [raced] = await tx<{ organization_id: string }[]>`
          select organization_id
          from allrice_organization_industry_packs
          where organization_id = ${organizationId}
            and pack_id = ${input.packId}`;
        if (!raced) throw new SciencePackError('invalid_pack_state');
        throw new SciencePackError('revision_conflict');
      }
      saved = inserted;
    } else {
      if (existing.revision !== input.expectedRevision)
        throw new SciencePackError('revision_conflict');
      if (
        existing.enabled === input.enabled &&
        existing.memory_tier_mib === nextMemoryTier &&
        existing.pack_version === release.contentVersion &&
        existing.release_digest === release.releaseDigest
      ) {
        saved = existing;
        changed = false;
      } else {
        const [updated] = await tx<OrgPackRow[]>`
          update allrice_organization_industry_packs
          set
            pack_version = ${release.contentVersion},
            release_digest = ${release.releaseDigest},
            enabled = ${input.enabled},
            memory_tier_mib = ${nextMemoryTier},
            revision = revision + 1,
            updated_by = ${context.actor.id},
            reason = ${input.reason},
            updated_at = clock_timestamp()
          where organization_id = ${organizationId}
            and pack_id = ${input.packId}
            and revision = ${input.expectedRevision}
          returning
            organization_id,
            pack_id,
            pack_version,
            release_digest,
            enabled,
            memory_tier_mib,
            revision,
            updated_by,
            reason,
            created_at,
            updated_at`;
        if (!updated) throw new SciencePackError('revision_conflict');
        saved = updated;
      }
    }

    if (changed) {
      await tx`
        insert into allrice_audit_events (
          organization_id,
          workspace_id,
          actor_id,
          action,
          resource_type,
          resource_id,
          decision,
          reason,
          request_id,
          metadata
        )
        values (
          ${organizationId},
          null,
          ${context.actor.id},
          'tenant.industry_pack.updated',
          'organization_industry_pack',
          ${organizationId},
          'recorded',
          ${input.reason},
          ${context.requestId},
          ${tx.json({
            actorOrganizationId: context.organizationId,
            packId: input.packId,
            before: existing
              ? {
                  enabled: existing.enabled,
                  memoryTierMiB: existing.memory_tier_mib,
                  revision: existing.revision,
                  packVersion: existing.pack_version,
                  releaseDigest: existing.release_digest,
                }
              : null,
            after: {
              enabled: saved.enabled,
              memoryTierMiB: saved.memory_tier_mib,
              revision: saved.revision,
              packVersion: saved.pack_version,
              releaseDigest: saved.release_digest,
            },
          })}
        )`;
    }

    const summaries = await readAdminPackSummaries(tx, organizationId);
    return {
      pack: projectAdminPack(
        organizationId,
        input.packId,
        saved,
        summaries.get(input.packId) ?? {
          totalEmployees: 0,
          optedOutEmployees: 0,
        },
        volumeHealth,
      ),
      changed,
    };
  });
}

type MemberEmployeeBindingRow = {
  instance_id: string;
  module_id: string | null;
  revision: number | null;
  revoked_at: Date | null;
};

async function readWorkspaceEmployeePackStates(
  sql: Sql,
  scope: { organizationId: string; workspaceId: string; ownerId: string },
  packIds: readonly IndustryPackId[],
): Promise<Map<IndustryPackId, MeIndustryPackEmployeeState[]>> {
  const rows = await sql<MemberEmployeeBindingRow[]>`
    select
      i.id as instance_id,
      b.module_id,
      b.revision,
      b.revoked_at
    from allrice_employee_instances i
    join allrice_employee_assignments a
      on a.id = i.assignment_id
      and a.active
      and a.organization_id = i.organization_id
      and a.workspace_id = i.workspace_id
      and a.user_id = i.owner_id
    join allrice_employees e
      on e.id = a.employee_id
      and e.status = 'active'
      and e.organization_id = a.organization_id
      and e.workspace_id = a.workspace_id
    left join allrice_employee_module_bindings b
      on b.instance_id = i.id
      and b.organization_id = i.organization_id
      and b.workspace_id = i.workspace_id
      and b.owner_id = i.owner_id
      and b.module_id = any(${[...packIds]}::text[])
    where i.organization_id = ${scope.organizationId}
      and i.workspace_id = ${scope.workspaceId}
      and i.owner_id = ${scope.ownerId}
      and i.archived_at is null
      and not exists (
        select 1
        from allrice_platform_employee_tenant_assignments d
        where d.organization_id = a.organization_id
          and d.workspace_id = a.workspace_id
          and d.tenant_employee_id = a.employee_id
          and not d.active
      )
    order by i.id, b.module_id`;

  const instanceOrder: string[] = [];
  const seenInstances = new Set<string>();
  const bindingsByPack = new Map<
    string,
    Map<string, { revision: number; revokedAt: string | null }>
  >();

  for (const row of rows) {
    if (!seenInstances.has(row.instance_id)) {
      seenInstances.add(row.instance_id);
      instanceOrder.push(row.instance_id);
    }
    if (row.module_id && row.revision !== null) {
      let packMap = bindingsByPack.get(row.module_id);
      if (!packMap) {
        packMap = new Map();
        bindingsByPack.set(row.module_id, packMap);
      }
      packMap.set(row.instance_id, {
        revision: row.revision,
        revokedAt: row.revoked_at?.toISOString() ?? null,
      });
    }
  }

  const result = new Map<IndustryPackId, MeIndustryPackEmployeeState[]>();
  for (const packId of packIds) {
    const packMap = bindingsByPack.get(packId);
    // Opt-out inheritance: no row or revoked_at IS NULL => enabled by default.
    result.set(
      packId,
      instanceOrder.map((instanceId) => {
        const binding = packMap?.get(instanceId);
        const optedOut = binding !== undefined && binding.revokedAt !== null;
        return MeIndustryPackEmployeeStateSchema.parse({
          instanceId,
          enabled: !optedOut,
          optedOut,
          bindingRevision: binding?.revision ?? null,
          revokedAt: binding?.revokedAt ?? null,
        });
      }),
    );
  }
  return result;
}

/**
 * Member read of enabled industry packs + opt-out per-employee state in the workspace.
 * Strictly O(1) SQL queries regardless of employee count (0 / 1 / 8 / 50).
 */
export async function listMeIndustryPacks(
  context: RequestContext,
  workspaceInput: string,
  options?: {
    volumeHealthByPack?: Readonly<
      Partial<Record<IndustryPackId, IndustryPackVolumeHealth>>
    >;
  },
  database: Db = getDatabase(),
): Promise<MeIndustryPacksResponse> {
  const workspaceId = UuidSchema.parse(workspaceInput).toLowerCase();
  const organizationId = UuidSchema.parse(context.organizationId).toLowerCase();
  const viewerId = UuidSchema.parse(context.actor.id).toLowerCase();

  const { principal, enabledPacks, employeeStates } = await database.begin(
    'isolation level repeatable read read only',
    async (tx) => {
      const principal = await requireLiveMemberPrincipal(
        context,
        workspaceId,
        tx,
        false,
      );
      const enabledPacks = installationAllows('materialsScience')
        ? await tx<OrgPackRow[]>`
        select
          organization_id,
          pack_id,
          pack_version,
          release_digest,
          enabled,
          memory_tier_mib,
          revision,
          updated_by,
          reason,
          created_at,
          updated_at
        from allrice_organization_industry_packs
        where organization_id = ${organizationId}
          and enabled = true
        order by pack_id`
        : [];

      if (!enabledPacks.length) {
        return {
          principal,
          enabledPacks,
          employeeStates: new Map<
            IndustryPackId,
            MeIndustryPackEmployeeState[]
          >(),
        };
      }

      const packIds = enabledPacks.map((row) =>
        IndustryPackIdSchema.parse(row.pack_id),
      );
      const employeeStates = await readWorkspaceEmployeePackStates(
        tx,
        { organizationId, workspaceId, ownerId: viewerId },
        packIds,
      );
      return { principal, enabledPacks, employeeStates };
    },
  );

  return MeIndustryPacksResponseSchema.parse({
    organizationId,
    workspaceId,
    viewerId,
    packs: enabledPacks.map((row) => {
      const packId = IndustryPackIdSchema.parse(row.pack_id);
      const release = getIndustryPackRelease(packId);
      const volumeHealth = IndustryPackVolumeHealthSchema.parse(
        options?.volumeHealthByPack?.[packId] ?? 'pending_host_probe',
      );
      return {
        packId,
        displayName: release.displayName,
        shortName: release.shortName,
        description: release.description,
        contentVersion: row.pack_version,
        contractVersion: release.contractVersion,
        releaseDigest: row.release_digest,
        memoryTierMiB: row.memory_tier_mib as IndustryPackMemoryTierMiB,
        revision: row.revision,
        volumeHealth,
        volumes: [...release.volumes],
        catalog: release.catalog,
        employees: employeeStates.get(packId) ?? [],
        canManage: principal.writable,
      };
    }),
  });
}

/**
 * Member batch whole-pack enable/opt-out for owned employee instances in a workspace.
 * Strictly O(1) SQL statements, single-statement sorted row locking, targetless
 * ON CONFLICT DO NOTHING + same-transaction read-back verification.
 */
export async function setMeIndustryPackEmployees(
  context: RequestContext,
  packIdInput: string,
  rawInput: unknown,
  database: Db = getDatabase(),
): Promise<UpdateIndustryPackEmployeesResponse> {
  const packParsed = IndustryPackIdSchema.safeParse(packIdInput);
  if (!packParsed.success) throw new SciencePackError('pack_not_found');
  const packId = packParsed.data;
  const input = UpdateIndustryPackEmployeesInputSchema.parse(rawInput);
  const workspaceId = input.workspaceId;
  const organizationId = UuidSchema.parse(context.organizationId).toLowerCase();
  const ownerId = UuidSchema.parse(context.actor.id).toLowerCase();
  const sortedEmployeeIds = [...new Set(input.employeeIds)].sort();

  return database.begin(async (tx) => {
    await tx`set local lock_timeout = '500ms'`;
    await tx`set local statement_timeout = '2000ms'`;

    // Locks 1..2: org / workspace / user / session / membership (FOR SHARE via readContentPrincipal).
    const principal = await requireLiveMemberPrincipal(
      context,
      workspaceId,
      tx,
      true,
    );
    if (!principal.writable) throw new DataAccessError('authorization_denied');
    if (!installationAllows('materialsScience'))
      throw new SciencePackError('pack_not_enabled');

    // Lock 3: organization industry pack row (FOR SHARE).
    const [orgPack] = await tx<
      Pick<
        OrgPackRow,
        'pack_id' | 'pack_version' | 'release_digest' | 'enabled' | 'revision'
      >[]
    >`
      select pack_id, pack_version, release_digest, enabled, revision
      from allrice_organization_industry_packs
      where organization_id = ${organizationId}
        and pack_id = ${packId}
      for share`;
    if (!orgPack || !orgPack.enabled)
      throw new SciencePackError('pack_not_enabled');
    if (
      input.expectedRevision !== undefined &&
      orgPack.revision !== input.expectedRevision
    )
      throw new SciencePackError('revision_conflict');

    // Lock 4: the employee row exists even before the first opt-out binding.
    // Conflict with share-locked readers of the inherited pack state.
    const ownedInstances = await tx<{ id: string }[]>`
      select i.id
      from unnest(${sortedEmployeeIds}::uuid[]) with ordinality as req(id, ord)
      join allrice_employee_instances i on i.id = req.id
      join allrice_employee_assignments a
        on a.id = i.assignment_id
        and a.active
        and a.organization_id = i.organization_id
        and a.workspace_id = i.workspace_id
        and a.user_id = i.owner_id
      join allrice_employees e
        on e.id = a.employee_id
        and e.status = 'active'
        and e.organization_id = a.organization_id
        and e.workspace_id = a.workspace_id
      where i.organization_id = ${organizationId}
        and i.workspace_id = ${workspaceId}
        and i.owner_id = ${ownerId}
        and i.archived_at is null
        and not exists (
          select 1
          from allrice_platform_employee_tenant_assignments d
          where d.organization_id = a.organization_id
            and d.workspace_id = a.workspace_id
            and d.tenant_employee_id = a.employee_id
            and not d.active
        )
      order by i.id
      for no key update of i`;
    if (ownedInstances.length !== sortedEmployeeIds.length)
      throw new SciencePackError('employee_not_found');

    // Lock 5 + atomic state write (D4.1 / D4.5):
    // When opting out (!input.enabled), materialize any missing rows first via sorted
    // targetless ON CONFLICT DO NOTHING so Lock 5 (ORDER BY instance_id FOR UPDATE)
    // acquires real row locks on every target employee, serializing concurrent opt-out
    // and restore transactions cleanly even from the 0-row initial state.
    if (!input.enabled) {
      await tx`
        with now_ts as (select clock_timestamp() as ts)
        insert into allrice_employee_module_bindings (
          organization_id,
          workspace_id,
          owner_id,
          instance_id,
          module_id,
          contract_version,
          content_version,
          digest,
          revision,
          enabled_at,
          revoked_at
        )
        select
          ${organizationId},
          ${workspaceId},
          ${ownerId},
          req.id,
          ${packId},
          1,
          ${orgPack.pack_version},
          ${orgPack.release_digest},
          1,
          now_ts.ts,
          now_ts.ts
        from unnest(${sortedEmployeeIds}::uuid[]) as req(id)
        cross join now_ts
        order by req.id
        on conflict do nothing`;

      await tx<{ instance_id: string }[]>`
        select instance_id
        from allrice_employee_module_bindings
        where organization_id = ${organizationId}
          and workspace_id = ${workspaceId}
          and owner_id = ${ownerId}
          and instance_id = any(${sortedEmployeeIds}::uuid[])
          and module_id = ${packId}
        order by instance_id
        for update`;

      await tx`
        update allrice_employee_module_bindings
        set
          content_version = ${orgPack.pack_version},
          digest = ${orgPack.release_digest},
          revision = revision + 1,
          revoked_at = greatest(clock_timestamp(), enabled_at)
        where organization_id = ${organizationId}
          and workspace_id = ${workspaceId}
          and owner_id = ${ownerId}
          and instance_id = any(${sortedEmployeeIds}::uuid[])
          and module_id = ${packId}
          and revoked_at is null`;
    } else {
      await tx<{ instance_id: string }[]>`
        select instance_id
        from allrice_employee_module_bindings
        where organization_id = ${organizationId}
          and workspace_id = ${workspaceId}
          and owner_id = ${ownerId}
          and instance_id = any(${sortedEmployeeIds}::uuid[])
          and module_id = ${packId}
        order by instance_id
        for update`;

      await tx`
        update allrice_employee_module_bindings
        set
          content_version = ${orgPack.pack_version},
          digest = ${orgPack.release_digest},
          revision = revision + 1,
          enabled_at = clock_timestamp(),
          revoked_at = null
        where organization_id = ${organizationId}
          and workspace_id = ${workspaceId}
          and owner_id = ${ownerId}
          and instance_id = any(${sortedEmployeeIds}::uuid[])
          and module_id = ${packId}
          and revoked_at is not null`;
    }

    // Same-transaction read-back verification (D4.5): confirm ownership, module, and post-write invariant.
    // For enabled=true from a 0-row starting state, a concurrent opt-out may have materialized
    // and committed a revoked row right after Lock 5; if detected, lock and clear those newly
    // materialized rows in canonical sorted order before final read-back verification.
    let verifiedRows = await tx<
      {
        organization_id: string;
        workspace_id: string;
        owner_id: string;
        instance_id: string;
        module_id: string;
        revoked_at: Date | null;
      }[]
    >`
      select organization_id, workspace_id, owner_id, instance_id, module_id, revoked_at
      from allrice_employee_module_bindings
      where organization_id = ${organizationId}
        and workspace_id = ${workspaceId}
        and owner_id = ${ownerId}
        and instance_id = any(${sortedEmployeeIds}::uuid[])
        and module_id = ${packId}
      order by instance_id`;

    if (input.enabled) {
      const newlyRevokedIds = verifiedRows
        .filter((row) => row.revoked_at !== null)
        .map((row) => row.instance_id)
        .sort();
      if (newlyRevokedIds.length > 0) {
        await tx<{ instance_id: string }[]>`
          select instance_id
          from allrice_employee_module_bindings
          where organization_id = ${organizationId}
            and workspace_id = ${workspaceId}
            and owner_id = ${ownerId}
            and instance_id = any(${newlyRevokedIds}::uuid[])
            and module_id = ${packId}
          order by instance_id
          for update`;
        await tx`
          update allrice_employee_module_bindings
          set
            content_version = ${orgPack.pack_version},
            digest = ${orgPack.release_digest},
            revision = revision + 1,
            enabled_at = clock_timestamp(),
            revoked_at = null
          where organization_id = ${organizationId}
            and workspace_id = ${workspaceId}
            and owner_id = ${ownerId}
            and instance_id = any(${newlyRevokedIds}::uuid[])
            and module_id = ${packId}
            and revoked_at is not null`;
        verifiedRows = await tx<
          {
            organization_id: string;
            workspace_id: string;
            owner_id: string;
            instance_id: string;
            module_id: string;
            revoked_at: Date | null;
          }[]
        >`
          select organization_id, workspace_id, owner_id, instance_id, module_id, revoked_at
          from allrice_employee_module_bindings
          where organization_id = ${organizationId}
            and workspace_id = ${workspaceId}
            and owner_id = ${ownerId}
            and instance_id = any(${sortedEmployeeIds}::uuid[])
            and module_id = ${packId}
          order by instance_id`;
      }
    }

    const verifiedById = new Map(
      verifiedRows.map((row) => [row.instance_id, row]),
    );
    for (const instanceId of sortedEmployeeIds) {
      const row = verifiedById.get(instanceId);
      if (row) {
        if (
          row.organization_id !== organizationId ||
          row.workspace_id !== workspaceId ||
          row.owner_id !== ownerId ||
          row.module_id !== packId
        )
          throw new SciencePackError('invalid_pack_state');
      }
      if (!input.enabled && (!row || row.revoked_at === null))
        throw new SciencePackError('invalid_pack_state');
      if (input.enabled && row && row.revoked_at !== null)
        throw new SciencePackError('invalid_pack_state');
    }

    const updatedStates = await readWorkspaceEmployeePackStates(
      tx,
      { organizationId, workspaceId, ownerId },
      [packId],
    );

    return UpdateIndustryPackEmployeesResponseSchema.parse({
      organizationId,
      workspaceId,
      viewerId: ownerId,
      packId,
      revision: orgPack.revision,
      employees: updatedStates.get(packId) ?? [],
    });
  });
}
