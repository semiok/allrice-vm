import {
  EmployeeInstanceProfileSchema,
  EmployeeMarketCatalogSchema,
  EmployeeMarketHireInputSchema,
  EmployeeMarketHireReplySchema,
  EmployeeMarketReceiptSchema,
  MATERIALS_SCIENCE_PACK_ID,
  UuidSchema,
  vocationalManagedTools,
  type EmployeeMarketCatalog,
  type EmployeeMarketHireReply,
  type OfficialSkillSource,
  type RequestContext,
} from '@allrice/contracts';
import { installationAllows } from '@allrice/contracts/deployment';
import type { TransactionSql } from 'postgres';
import {
  contentPrincipalQuery,
  readContentPrincipal,
} from '../content-maintenance.ts';
import { getDatabase } from '../core/client.ts';
import { DataAccessError } from '../data.ts';
import {
  assertDEntryCutoverAdmission,
  dEntryCutoverSettingQuery,
  parseDEntryCutoverSetting,
  readDEntryCutoverState,
} from '../d-entry-account-cutover.ts';
import {
  dEntryAuthorityChannel,
  dEntryOfficialSkillChange,
} from '../d-entry-authority-channel.ts';
import {
  dEntryOrganizationReleaseQuery,
  readDEntryOrganizationRelease,
  resolveDEntryOrganizationRelease,
} from '../d-entry-release-policy.ts';
import {
  readSealedOfficialSkillSources,
  verifyOfficialSkillPackage,
} from '../platform-content/vocational-skill-sources.ts';
import { isOrganizationMaterialsSciencePackEnabled } from '../science-citation-gate.ts';
import { ensureWorkspaceManagedBrowserReady } from '../tenant-employee-access.ts';
import { prepareTenantCloudGrants } from './development-cloud-grants.ts';
import {
  EmployeeAccessBusyError,
  employeeAccessTransaction,
} from './employee-access-cancellation.ts';
import { activeDirectoryAssignments } from './employee-directory-sql.ts';
import {
  createPersonalEmployeeBatch,
  EmployeeInstanceError,
} from './employee-instances.ts';
import {
  employeeMarketRoleSkills,
  type EmployeeMarketRoleId,
} from './employee-market-role-skills.ts';
import {
  employeeMarketTeams,
  employeeMarketTemplateVersion,
  type MarketRole,
} from './employee-market-templates.ts';
import { updateEmployeeSidebarMembership } from './employee-sidebar-order.ts';
import {
  assertNativeWebEmployeeCapacity,
  prepareNativeWebSlots,
} from './native-web-capacity.ts';
import {
  current,
  readSelections,
  writeSelections,
} from './vocational-skill-selection.ts';

type Scope = RequestContext & { workspaceId: string };
type Selections = Awaited<ReturnType<typeof readSelections>>;
const marketReadMode = 'isolation level repeatable read read only';

function marketScope(context: RequestContext, workspaceId: string): Scope {
  if (
    !context.sessionId ||
    context.actor.type !== 'user' ||
    (context.workspaceId && context.workspaceId !== workspaceId)
  )
    throw new DataAccessError('authorization_denied');
  return { ...context, workspaceId };
}

async function requireMarketPrincipal(
  tx: TransactionSql,
  scope: Scope,
  lock: boolean | 'update_user' = false,
) {
  if (lock) await assertDEntryCutoverAdmission(tx, 'account');
  else if ((await readDEntryCutoverState(tx)) !== 'new-open')
    throw new DataAccessError('authorization_denied');
  const principal = await readContentPrincipal(scope, tx, lock);
  if (!principal) throw new DataAccessError('authorization_denied');
  const { released } = await readDEntryOrganizationRelease(
    { organizationId: scope.organizationId, personId: principal.userId },
    tx,
    lock !== false,
  );
  if (!released) throw new DataAccessError('authorization_denied');
  return principal;
}

async function requireMarketWriteAccess(
  tx: TransactionSql,
  scope: Scope,
  lock: boolean | 'update_user',
) {
  const principal = await requireMarketPrincipal(tx, scope, lock);
  if (!principal.writable) throw new DataAccessError('authorization_denied');
  return principal.userId;
}

async function verifyMarketDelivery(
  db: ReturnType<typeof getDatabase>,
  scope: Scope,
  includeSciencePack: boolean,
) {
  return db.begin('isolation level read committed read only', async (tx) => {
    await tx`set local lock_timeout='500ms'`;
    // One fresh statement checks every mutable grant used for delivery.
    const [authority] = await tx<
      {
        writable: boolean;
        value: string | null;
        eligible: boolean;
        cutover: unknown;
        materials_science_enabled: boolean;
      }[]
    >`
      with principal as (${contentPrincipalQuery(scope, tx)}),
        release as (${dEntryOrganizationReleaseQuery(tx, scope.organizationId, false)}),
        cutover as (${dEntryCutoverSettingQuery(tx)})
      select principal.writable,release.value,release.eligible,cutover.value as cutover,
        ${
          includeSciencePack
            ? tx`exists (
                select 1 from allrice_organization_industry_packs
                where organization_id=${scope.organizationId}
                  and pack_id=${MATERIALS_SCIENCE_PACK_ID} and enabled
              )`
            : tx`false`
        } as materials_science_enabled
      from principal cross join release cross join cutover
    `;
    if (
      !authority ||
      parseDEntryCutoverSetting(authority.cutover).state !== 'new-open' ||
      !resolveDEntryOrganizationRelease(authority, {
        organizationId: scope.organizationId,
        personId: scope.actor.id,
      }).released
    )
      throw new DataAccessError('authorization_denied');
    return authority;
  });
}

/** The current owner was checked and this request had no committed receipt. */
export class EmployeeMarketPackUnavailableError extends DataAccessError {
  constructor() {
    super('authorization_denied');
    this.name = 'EmployeeMarketPackUnavailableError';
  }
}

export class EmployeeMarketReceiptPendingError extends Error {
  constructor(
    readonly requestId: string,
    cause: unknown,
  ) {
    super('employee_market_receipt_pending', { cause });
    this.name = 'EmployeeMarketReceiptPendingError';
  }
}

async function readMarketReceipt(
  tx: TransactionSql,
  scope: Scope,
  personId: string,
  requestId: string,
) {
  const [past] = await tx<
    { kind: string; template_id: string; employees: unknown }[]
  >`
    select h.kind,h.template_id,jsonb_agg(jsonb_build_object(
      'id',h.employee_instance_id,'roleId',h.role_id,'name',r.profile->>'name'
    ) order by h.position) employees
    from allrice_employee_market_hires h
    join allrice_employee_instance_revisions r on r.instance_id=h.employee_instance_id and r.revision=1
    where h.organization_id=${scope.organizationId} and h.workspace_id=${scope.workspaceId}
      and h.owner_id=${personId} and h.request_id=${requestId}
    group by h.kind,h.template_id
  `;
  if (!past) return undefined;
  return {
    kind: past.kind,
    templateId: past.template_id,
    receipt: EmployeeMarketReceiptSchema.parse({
      status: 'hired',
      requestId,
      employees: past.employees,
    }),
  };
}

export async function readEmployeeMarketReceipt(
  context: RequestContext,
  workspaceIdInput: unknown,
  requestIdInput: unknown,
) {
  const scope = marketScope(context, UuidSchema.parse(workspaceIdInput));
  const requestId = UuidSchema.parse(requestIdInput);
  const db = getDatabase();
  const past = await db.begin(marketReadMode, async (tx) => {
    await tx`set local lock_timeout='500ms'`;
    const personId = await requireMarketWriteAccess(tx, scope, false);
    return readMarketReceipt(tx, scope, personId, requestId);
  });
  // Resolve delivery from a new snapshot even if the receipt lookup waited.
  if (!(await verifyMarketDelivery(db, scope, false)).writable)
    throw new DataAccessError('authorization_denied');
  if (!past) throw new DataAccessError('not_found');
  return past.receipt;
}

function skillProjection(source: OfficialSkillSource, states: Selections) {
  const state = current(source, states);
  return {
    id: source.id,
    title: source.title,
    needsReinstall: !state.installed && state.installationRevision > 0,
  };
}

function skillsForMarket(roles: readonly MarketRole[]) {
  const { skills, read } = readSealedOfficialSkillSources(
    vocationalManagedTools,
  );
  const byName = new Map(skills.map((skill) => [skill.name, skill]));
  const byRole = new Map(
    roles.map((role) => [
      role.id,
      employeeMarketRoleSkills[role.id].map((name) => {
        const source = byName.get(name);
        if (!source) throw Error('employee_market_skill_unavailable');
        return source;
      }),
    ]),
  );
  return { byRole, read };
}

export async function readEmployeeMarket(
  context: RequestContext,
  workspaceIdInput: unknown,
): Promise<EmployeeMarketCatalog> {
  const scope = marketScope(context, UuidSchema.parse(workspaceIdInput));
  const db = getDatabase();
  const { byRole } = skillsForMarket(
    employeeMarketTeams.flatMap(({ roles }) => roles),
  );
  const catalog = await db.begin(marketReadMode, async (tx) => {
    await tx`set local lock_timeout='500ms'`;
    const principal = await requireMarketPrincipal(tx, scope);
    const materialsScienceEnabled =
      await isOrganizationMaterialsSciencePackEnabled(scope.organizationId, tx);
    const teams = employeeMarketTeams.filter(
      (team) => materialsScienceEnabled || !team.requiresMaterialsScience,
    );
    const roleIds = teams.flatMap(({ roles }) => roles.map(({ id }) => id));
    const states = await readSelections(tx, scope);
    const counts = await tx<
      { kind: 'team' | 'role'; id: string; hired: number }[]
    >`
      with active as (
        select h.request_id,h.kind,h.template_id,h.role_id
        from allrice_employee_market_hires h
        join allrice_employee_instances i on i.id=h.employee_instance_id
          and i.organization_id=h.organization_id and i.workspace_id=h.workspace_id and i.owner_id=h.owner_id
        ${activeDirectoryAssignments(tx)}
        and h.organization_id=${scope.organizationId}
        and h.workspace_id=${scope.workspaceId}
        and h.owner_id=${principal.userId}
        and h.role_id=any(${tx.array(roleIds)}::text[])
      ), full_teams as (
        select template_id,request_id from active where kind='team'
        group by template_id,request_id having count(*)=2 and count(distinct role_id)=2
      )
      select 'team' kind,template_id id,count(*)::int hired from full_teams group by template_id
      union all
      select 'role' kind,role_id id,count(*)::int hired from active group by role_id
    `;
    const hired = new Map(
      counts.map((row) => [row.kind + '/' + row.id, row.hired]),
    );
    return EmployeeMarketCatalogSchema.parse({
      materialsScienceEnabled,
      canHire: principal.writable,
      teams: teams.map((team) => ({
        ...team,
        hired: hired.get('team/' + team.id) ?? 0,
        roles: team.roles.map((role) => ({
          ...role,
          hired: hired.get('role/' + role.id) ?? 0,
          skills: byRole
            .get(role.id)!
            .map((skill) => skillProjection(skill, states)),
        })),
      })),
    });
  });
  const authority = await verifyMarketDelivery(
    db,
    scope,
    catalog.materialsScienceEnabled,
  );
  return {
    ...catalog,
    canHire: authority.writable,
    materialsScienceEnabled: authority.materials_science_enabled,
    teams: authority.materials_science_enabled
      ? catalog.teams
      : catalog.teams.filter((team) => !team.requiresMaterialsScience),
  };
}

async function enableRecruitSkills(
  tx: TransactionSql,
  scope: Scope,
  states: Selections,
  byRole: ReadonlyMap<EmployeeMarketRoleId, readonly OfficialSkillSource[]>,
  hires: readonly { id: string; roleId: EmployeeMarketRoleId }[],
) {
  const employeesBySkill = new Map<OfficialSkillSource, string[]>();
  for (const hire of hires)
    for (const skill of byRole.get(hire.roleId)!) {
      const ids = employeesBySkill.get(skill) ?? [];
      ids.push(hire.id);
      employeesBySkill.set(skill, ids);
    }
  let changed = false;
  for (const [skill, ids] of employeesBySkill) {
    const saved = current(skill, states);
    if (skill.tier === 'builtin' || (saved.installed && saved.defaultEnabled))
      continue;
    changed = true;
    const revision = saved.revision + 1;
    states[skill.id] = {
      ...saved,
      installed: true,
      defaultEnabled: false,
      revision,
      installationRevision: saved.installed
        ? saved.installationRevision
        : revision,
      employees: {
        ...saved.employees,
        ...Object.fromEntries(
          ids.map((id) => [id, { enabled: true, revision }]),
        ),
      },
    };
  }
  if (!changed) return;
  await writeSelections(tx, scope, states);
  await tx`select pg_notify(${dEntryAuthorityChannel}, jsonb_build_object(
    'schema',current_schema(),'table',${dEntryOfficialSkillChange}::text,'id',null,
    'organizationId',${scope.organizationId}::text,'workspaceId',null,'personId',${scope.actor.id}::text,
    'officialSkillGrantOnly',true
  )::text)`;
}

export async function hireFromEmployeeMarket(
  context: RequestContext,
  input: unknown,
): Promise<EmployeeMarketHireReply> {
  const value = EmployeeMarketHireInputSchema.parse(input);
  const scope = marketScope(context, value.workspaceId);
  const team = employeeMarketTeams.find((item) =>
    value.kind === 'team'
      ? item.id === value.templateId
      : item.roles.some(({ id }) => id === value.templateId),
  );
  if (!team) throw new DataAccessError('not_found');
  const roles =
    value.kind === 'team'
      ? team.roles
      : team.roles.filter(({ id }) => id === value.templateId);
  const { byRole, read } = skillsForMarket(roles);
  const skills = [...new Set([...byRole.values()].flat())];
  // File checks happen before the first lock. A replay can use its committed
  // receipt even if the currently shipped bytes subsequently became unreadable.
  const [defaultSlots, verification] = await Promise.all([
    prepareNativeWebSlots(scope),
    Promise.allSettled(
      skills.map((skill) => verifyOfficialSkillPackage(skill, read)),
    ),
  ]);
  const transaction = employeeAccessTransaction(getDatabase(), async (tx) => {
    await tx`set local lock_timeout='500ms'`;
    const personId = await requireMarketWriteAccess(tx, scope, 'update_user');

    const past = await readMarketReceipt(tx, scope, personId, value.requestId);
    if (past) {
      if (past.kind !== value.kind || past.templateId !== value.templateId)
        throw new EmployeeInstanceError('instance_conflict');
      return {
        created: false,
        reply: past.receipt,
      };
    }

    if (
      team.requiresMaterialsScience &&
      !installationAllows('materialsScience')
    )
      throw new EmployeeMarketPackUnavailableError();

    // A live attachment admission can already hold the shared content lock
    // while requesting user authority. Retry the whole hire without waiting
    // for that lock while we own the user row.
    const [content] = await tx<{ locked: boolean }[]>`
      select pg_try_advisory_xact_lock(hashtextextended(${'employee-content:' + scope.organizationId},0)) locked
    `;
    if (!content?.locked)
      throw Object.assign(new Error('Employee market content is busy'), {
        code: '55P03',
      });
    if (team.requiresMaterialsScience) {
      const [pack] = await tx<{ enabled: boolean }[]>`
        select enabled from allrice_organization_industry_packs
        where organization_id=${scope.organizationId} and pack_id=${MATERIALS_SCIENCE_PACK_ID}
        for share
      `;
      if (!pack?.enabled) throw new EmployeeMarketPackUnavailableError();
    }
    const states = await readSelections(tx, scope);
    const acknowledged = new Set(value.restoreSkillIds);
    const warnings = skills
      .map((skill) => skillProjection(skill, states))
      .filter((skill) => skill.needsReinstall && !acknowledged.has(skill.id));
    if (warnings.length)
      return {
        created: false,
        reply: {
          status: 'confirm_skills',
          skills: warnings,
        } as const,
      };
    for (const checked of verification)
      if (checked.status === 'rejected') throw checked.reason;
    await assertNativeWebEmployeeCapacity(
      scope,
      tx,
      roles.length,
      defaultSlots,
    );
    const ordinals = await tx<{ role_id: string; ordinal: number }[]>`
      select role_id,max(ordinal)::int ordinal from allrice_employee_market_hires
      where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
        and owner_id=${personId} and role_id=any(${tx.array(roles.map(({ id }) => id))}::text[])
      group by role_id
    `;
    const latest = new Map(
      ordinals.map(({ role_id, ordinal }) => [role_id, ordinal]),
    );
    const numbered = roles.map((role) => ({
      role,
      ordinal: (latest.get(role.id) ?? 0) + 1,
    }));
    const instances = await createPersonalEmployeeBatch(
      tx,
      scope,
      personId,
      numbered.map(({ role, ordinal }) =>
        EmployeeInstanceProfileSchema.parse({
          name: ordinal === 1 ? role.name : role.name + ' ' + ordinal,
          role: role.name,
          mission: role.mission,
          workStyle: role.workflow
            .map((step, index) => index + 1 + '. ' + step)
            .join('\n'),
          appearance: {
            avatarType: 'initials',
            avatarValue: Array.from(role.name)[0],
            accentColor: role.accentColor,
          },
        }),
      ),
    );
    const hires = numbered.map(({ role, ordinal }, index) => ({
      id: instances[index]!.id,
      roleId: role.id,
      role_id: role.id,
      ordinal,
      position: index + 1,
      name: instances[index]!.profile.name!,
    }));
    await enableRecruitSkills(tx, scope, states, byRole, hires);
    await updateEmployeeSidebarMembership(
      tx,
      { ...scope, personId },
      hires.map(({ id }) => id),
      'prepend',
    );
    await tx`insert into allrice_employee_market_hires
      (organization_id,workspace_id,owner_id,request_id,kind,template_id,template_version,role_id,ordinal,position,employee_instance_id)
      select ${scope.organizationId}::uuid,${scope.workspaceId}::uuid,${personId}::uuid,${value.requestId}::uuid,
        ${value.kind}::text,${value.templateId}::text,${employeeMarketTemplateVersion}::int,
        h.role_id,h.ordinal,h.position,h.id
      from jsonb_to_recordset(${tx.json(hires)}) h(id uuid,role_id text,ordinal int,position int)
      order by h.position
    `;
    await prepareTenantCloudGrants(tx, {
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      personIds: [personId],
      kinds: ['browser'],
    });
    // The locked login row cannot be revoked concurrently, but its expiry
    // can pass before the write commits.
    if (!(await readContentPrincipal(scope, tx))?.writable)
      throw new DataAccessError('authorization_denied');
    return {
      created: true,
      reply: EmployeeMarketHireReplySchema.parse({
        status: 'hired',
        requestId: value.requestId,
        employees: hires.map(({ id, roleId, name }) => ({ id, roleId, name })),
      }),
    };
  });
  const result = await transaction.catch((cause: unknown) => {
    // A rolled-back attempt can still be a replay of an earlier commit.
    if (cause instanceof EmployeeAccessBusyError)
      throw new EmployeeMarketReceiptPendingError(value.requestId, cause);
    throw cause;
  });
  if (result.created)
    await ensureWorkspaceManagedBrowserReady(scope, scope.actor.id).catch(
      (error: unknown) => {
        console.warn('Employee market browser preparation after commit', {
          requestId: value.requestId,
          error: error instanceof Error ? error.name : 'unknown',
        });
      },
    );
  if (result.reply.status === 'confirm_skills') {
    const authority = await verifyMarketDelivery(
      getDatabase(),
      scope,
      team.requiresMaterialsScience,
    );
    if (
      !authority.writable ||
      (team.requiresMaterialsScience && !authority.materials_science_enabled)
    )
      throw new DataAccessError('authorization_denied');
  } else {
    try {
      await employeeAccessTransaction(getDatabase(), async (tx) => {
        await tx`set local lock_timeout='500ms'`;
        await requireMarketWriteAccess(tx, scope, true);
      });
    } catch (cause) {
      if (cause instanceof DataAccessError) throw cause;
      throw new EmployeeMarketReceiptPendingError(value.requestId, cause);
    }
  }
  return result.reply;
}
