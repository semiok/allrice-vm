import {
  OfficialSkillWriteSchema,
  OfficialSkillViewSchema,
  type OfficialSkillSource,
  type RequestContext,
} from '@allrice/contracts';
import { z } from 'zod';
import { readContentPrincipal } from '../content-maintenance.ts';
import { getDatabase } from '../core/client.ts';
import { DataAccessError } from '../data.ts';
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
import type { ContentSql, ContentTx } from './employee-content-model.ts';
import { PersonalSkillError, owner } from './personal-skill-model.ts';

const selection = z.strictObject({
  revision: z.int().positive(),
  installed: z.boolean(),
  defaultEnabled: z.boolean(),
  installationRevision: z.int().nonnegative(),
  employees: z.record(
    z.uuid(),
    z.strictObject({
      enabled: z.boolean(),
      revision: z.int().positive(),
    }),
  ),
});
const stored = z.record(z.uuid(), selection);
type Stored = z.infer<typeof stored>;
type Selection = z.infer<typeof selection>;
const userKey = (context: RequestContext) =>
  'vocational-skill-v1:' + context.organizationId;

async function readSelections(tx: ContentSql, context: RequestContext) {
  const [row] = await tx<{ value: unknown }[]>`
    select value from allrice_settings where scope_type='user'
      and scope_id=${owner(context)} and key=${userKey(context)}`;
  return row ? stored.parse(row.value) : {};
}

function current(source: OfficialSkillSource, states: Stored) {
  return (
    states[source.id] ?? {
      revision: 0,
      installed: source.tier === 'preinstalled',
      defaultEnabled: source.tier === 'preinstalled',
      installationRevision: 0,
      employees: {},
    }
  );
}

function active(
  source: OfficialSkillSource,
  state: Selection,
  instanceId: string,
) {
  return (
    source.tier === 'builtin' ||
    (state.installed &&
      (state.employees[instanceId]?.enabled ?? state.defaultEnabled))
  );
}

function project(
  source: OfficialSkillSource,
  state: Selection,
  employeeIds: string[],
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
    enabledEmployeeIds: employeeIds.filter((id) => active(source, state, id)),
  });
}

async function employeeIds(context: RequestContext, tx: ContentSql) {
  if (!context.workspaceId) throw new DataAccessError('authorization_denied');
  return (await listEmployeeInstances(context, context.workspaceId, tx)).map(
    ({ id }) => id,
  );
}

export async function getOfficialVocationalSkills(context: RequestContext) {
  const { skills } = await readOfficialSkillSources();
  return getDatabase().begin(
    'isolation level repeatable read read only',
    async (tx) => {
      if (!(await readContentPrincipal(context, tx)))
        throw new DataAccessError('authorization_denied');
      const states = await readSelections(tx, context);
      const employees = await employeeIds(context, tx);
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
  const states = await readSelections(getDatabase(), context);
  signal.throwIfAborted();
  return {
    read,
    managedNames: new Set(skills.map(({ name }) => name)),
    // Whole-account installation changes and this employee's toggles fence
    // old body locators independently of writes to a sibling employee.
    skills: skills.flatMap((source) => {
      const state = current(source, states);
      if (!active(source, state, instanceId)) return [];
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
    const result = project(source, next, await employeeIds(context, tx));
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
