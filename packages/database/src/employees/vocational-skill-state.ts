import {
  OfficialSkillWriteSchema,
  OfficialSkillViewSchema,
  type OfficialSkillSource,
  type RequestContext,
} from '@allrice/contracts';
import { readContentPrincipal } from '../content-maintenance.ts';
import { getDatabase } from '../core/client.ts';
import { DataAccessError } from '../data.ts';
import {
  assertDEntryCutoverAdmission,
  readDEntryCutoverState,
} from '../d-entry-account-cutover.ts';
import {
  dEntryAuthorityChannel,
  dEntryOfficialSkillChange,
} from '../d-entry-authority-channel.ts';
import {
  readOfficialSkillSources,
  verifyOfficialSkillPackage,
} from '../platform-content/vocational-skill-sources.ts';
import { runtimePolicyDigest } from '../runtime-policy.ts';
import { employeeAccessTransaction } from './employee-access-cancellation.ts';
import {
  getEmployeeInstance,
  listEmployeeInstances,
} from './employee-instances.ts';
import {
  EmployeeContentError,
  type ContentSql,
  type ContentTx,
} from './employee-content-model.ts';
import { PersonalSkillError, owner } from './personal-skill-model.ts';
import { readPersonalSceneNames } from './personal-scene-names.ts';
import {
  active,
  current,
  readSelections,
  userKey,
  type Selection,
} from './vocational-skill-selection.ts';

function project(
  source: OfficialSkillSource,
  state: Selection,
  employees: ReadonlyMap<string, ReadonlySet<string>>,
) {
  return OfficialSkillViewSchema.parse({
    id: source.id,
    name: source.name,
    title: source.title,
    shortDescription: source.shortDescription,
    details: source.details,
    tier: source.tier,
    version: source.version,
    category: source.category,
    tags: source.tags,
    state:
      source.tier === 'builtin'
        ? 'builtin'
        : state.installed
          ? 'installed'
          : 'uninstalled',
    revision: state.revision,
    enabledEmployeeIds: [...employees].flatMap(([id, names]) =>
      !names.has(source.name) && active(source, state, id) ? [id] : [],
    ),
  });
}

/** Existing personal bindings retain their native names when a default
 * official package enters an account. Use the same decision on the shelf
 * and when serving the model's exact package. */
async function existingSkillNames(
  tx: ContentSql,
  context: RequestContext,
  instanceId: string,
) {
  const [ordinary, scenes] = await Promise.all([
    tx<{ name: string }[]>`
      select i.name from allrice_personal_skill_bindings b
      join allrice_personal_skill_installations i on i.id=b.installation_id
        and i.organization_id=b.organization_id and i.owner_id=b.owner_id
        and i.state='installed'
      where b.instance_id=${instanceId} and b.organization_id=${context.organizationId}
        and b.workspace_id=${context.workspaceId} and b.owner_id=${owner(context)} and b.enabled`,
    readPersonalSceneNames(tx, context, instanceId).catch((error: unknown) => {
      // An unavailable Workflow source has no native command to preserve.
      if (
        error instanceof EmployeeContentError &&
        error.code === 'source_changed'
      )
        return [];
      throw error;
    }),
  ]);
  return new Set([...ordinary, ...scenes].map(({ name }) => name));
}

async function employeeSkillNames(context: RequestContext, tx: ContentSql) {
  if (!context.workspaceId) throw new DataAccessError('authorization_denied');
  const employees = await listEmployeeInstances(
    context,
    context.workspaceId,
    tx,
  );
  return new Map(
    await Promise.all(
      employees.map(
        async ({ id }) =>
          [id, await existingSkillNames(tx, context, id)] as const,
      ),
    ),
  );
}

export async function getOfficialVocationalSkills(context: RequestContext) {
  const { skills } = await readOfficialSkillSources();
  return getDatabase().begin(
    'isolation level repeatable read read only',
    async (tx) => {
      if (!(await readContentPrincipal(context, tx)))
        throw new DataAccessError('authorization_denied');
      if ((await readDEntryCutoverState(tx)) !== 'new-open') return [];
      const states = await readSelections(tx, context);
      const employees = await employeeSkillNames(context, tx);
      return skills.map((source) =>
        project(source, current(source, states), employees),
      );
    },
  );
}

export async function readActiveOfficialSkills(
  context: RequestContext,
  instanceId: string,
  signal: AbortSignal,
) {
  const { skills, read } = await readOfficialSkillSources(signal);
  const db = getDatabase();
  const selection = await db.begin(
    'isolation level repeatable read read only',
    async (tx) => {
      if ((await readDEntryCutoverState(tx)) !== 'new-open') return null;
      const states = await readSelections(tx, context);
      const occupied = await existingSkillNames(tx, context, instanceId);
      return { states, occupied };
    },
  );
  signal.throwIfAborted();
  if (!selection) return { read, managedNames: new Set<string>(), skills: [] };
  const { states, occupied } = selection;
  return {
    read,
    managedNames: new Set(skills.map(({ name }) => name)),
    // Whole-account installation changes and this employee's toggles fence
    // old body locators independently of writes to a sibling employee.
    skills: skills.flatMap((source) => {
      const state = current(source, states);
      if (occupied.has(source.name) || !active(source, state, instanceId))
        return [];
      return [
        {
          source,
          revision: runtimePolicyDigest({
            source,
            installationRevision: state.installationRevision,
            employeeRevision: state.employees[instanceId]?.revision ?? 0,
            owner: owner(context),
            organizationId: context.organizationId,
            instanceId,
          }),
        },
      ];
    }),
  };
}

export async function manageOfficialVocationalSkill(
  context: RequestContext,
  input: unknown,
  requireAccess: (context: RequestContext, tx: ContentTx) => Promise<void>,
) {
  const args = OfficialSkillWriteSchema.parse(input);
  if (!context.sessionId || context.workspaceId !== args.workspaceId)
    throw new DataAccessError('authorization_denied');
  const { skills, read } = await readOfficialSkillSources();
  const source = skills.find(({ id }) => id === args.installationId);
  if (!source || source.tier === 'builtin')
    throw new PersonalSkillError('unavailable');
  return employeeAccessTransaction(getDatabase(), async (tx) => {
    await assertDEntryCutoverAdmission(tx, 'account');
    const personId = owner(context);
    if (!(await readContentPrincipal(context, tx, true))?.writable)
      throw new DataAccessError('authorization_denied');
    await tx`select pg_advisory_xact_lock(hashtextextended(${'employee-content:' + context.organizationId}, 0))`;
    await requireAccess(context, tx);
    if (args.instanceId) {
      const target = await getEmployeeInstance(context, args.instanceId, tx);
      await tx`select id from allrice_employee_assignments where id=${target.assignmentId} for share`;
      await tx`select id from allrice_employee_instances where id=${target.id} for share`;
      await getEmployeeInstance(context, args.instanceId, tx);
    }
    const [replay] = await tx<{ request_input: unknown; response: unknown }[]>`
      select request_input, response from allrice_personal_skill_receipts
      where organization_id=${context.organizationId} and owner_id=${personId}
        and request_id=${args.requestId}`;
    if (replay) {
      if (
        runtimePolicyDigest(replay.request_input) !== runtimePolicyDigest(args)
      )
        throw new PersonalSkillError('conflict');
      return OfficialSkillViewSchema.parse(replay.response);
    }
    const states = await readSelections(tx, context);
    const previous = current(source, states);
    if (
      previous.revision !== args.expectedRevision ||
      previous.installed === (args.operation === 'install')
    )
      throw new PersonalSkillError('conflict');
    if (
      args.operation === 'enable' &&
      args.instanceId &&
      (await existingSkillNames(tx, context, args.instanceId)).has(source.name)
    )
      throw new PersonalSkillError('name_conflict');
    if (args.operation === 'install' || args.operation === 'enable')
      await verifyOfficialSkillPackage(source, read);
    const revision = previous.revision + 1;
    const next = {
      revision,
      installationRevision: args.instanceId
        ? previous.installationRevision
        : revision,
      installed: args.operation !== 'uninstall',
      defaultEnabled: args.instanceId ? previous.defaultEnabled : false,
      employees: args.instanceId
        ? {
            ...previous.employees,
            [args.instanceId]: {
              enabled: args.operation === 'enable',
              revision,
            },
          }
        : {},
    };
    states[source.id] = next;
    await tx`
      insert into allrice_settings(scope_type,scope_id,key,value,updated_by)
      values ('user',${personId},${userKey(context)},${tx.json(states)},${personId})
      on conflict(scope_type,scope_id,key) do update
        set value=excluded.value,updated_by=excluded.updated_by,updated_at=clock_timestamp()`;
    const result = project(source, next, await employeeSkillNames(context, tx));
    await tx`
      insert into allrice_personal_skill_receipts(organization_id,owner_id,request_id,request_input,response)
      values(${context.organizationId},${personId},${args.requestId},${tx.json(args)},${tx.json(result)})`;
    await tx`select pg_notify(${dEntryAuthorityChannel}, jsonb_build_object(
      'schema',current_schema(), 'table',${dEntryOfficialSkillChange}::text,
      'id',${args.instanceId ?? null}::text,'organizationId',${context.organizationId}::text,
      'workspaceId',${args.instanceId ? args.workspaceId : null}::text,'personId',${personId}::text)::text)`;
    return result;
  });
}
