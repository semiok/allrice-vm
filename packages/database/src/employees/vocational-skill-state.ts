import {
  OfficialSkillWriteSchema,
  OfficialSkillViewSchema,
  vocationalManagedTools,
  type OfficialSkillSource,
  type RequestContext,
} from '@allrice/contracts';
import type { z } from 'zod';
import {
  readContentPrincipal,
  readContentWorkspaceMemberships,
  type ContentIdentity,
} from '../content-maintenance.ts';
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
  readSealedOfficialSkillSources,
  verifyOfficialSkillPackage,
} from '../platform-content/vocational-skill-sources.ts';
import { runtimePolicyDigest } from '../runtime-policy-digest.ts';
import {
  readDEntryToolClaimWitnesses,
  dEntryToolOperationClaim,
  requiredVocationalToolRefsDeclared,
} from '../d-entry-tool-operation-claim.ts';
import { cancelDEntryToolOperationsForSkill } from '../runtime-ledger/ledger.ts';
import { prepareTenantCloudGrants } from './development-cloud-grants.ts';
import { employeeAccessTransaction } from './employee-access-cancellation.ts';
import {
  getEmployeeInstance,
  listEmployeeInstances,
  readCurrentEmployeeBindingTargets,
} from './employee-instances.ts';
import { type ContentSql, type ContentTx } from './employee-content-model.ts';
import { PersonalSkillError, owner } from './personal-skill-model.ts';
import { readEnabledPersonalSkillNames } from './personal-scene-names.ts';
import {
  active,
  current,
  readSelections,
  userKey,
  type Selection,
} from './vocational-skill-selection.ts';

export function readActiveOfficialToolSkills(
  context: ContentIdentity & Pick<RequestContext, 'requestId'>,
  instanceId: string,
  signal: AbortSignal,
  tx: ContentTx,
  target?: { name?: string; identityVerified: true },
) {
  return readActiveOfficialSkillState(
    context,
    instanceId,
    signal,
    tx,
    readSealedOfficialSkillSources(vocationalManagedTools),
    target,
  );
}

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
async function invocableSkillNames(
  tx: ContentSql,
  context: ContentIdentity & Pick<RequestContext, 'requestId'>,
  instanceId: string,
) {
  const personal = await readEnabledPersonalSkillNames(
    tx,
    context,
    instanceId,
    true,
  );
  return new Set(personal.map(({ name }) => name));
}

export async function getOfficialVocationalSkills(
  context: RequestContext,
  registeredTools?: ReadonlySet<string>,
) {
  const read = await prepareOfficialVocationalSkillShelf(registeredTools);
  return getDatabase().begin(
    'isolation level repeatable read read only',
    async (tx) => {
      if (!(await readContentPrincipal(context, tx)))
        throw new DataAccessError('authorization_denied');
      return read(context, tx);
    },
  );
}

/** Catalog files are opened before the shared SQL snapshot. The names query
 * selects potential collisions with ordinary personal skills. */
export async function prepareOfficialVocationalSkillShelf(
  registeredTools?: ReadonlySet<string>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const { skills } = await readOfficialSkillSources(signal, registeredTools);
  return async (context: RequestContext, tx: ContentSql) => {
    if ((await readDEntryCutoverState(tx)) !== 'new-open') return [];
    const states = await readSelections(tx, context);
    const occupied = await employeeSkillNames(
      context,
      tx,
      skills.map(({ name }) => name),
    );
    return skills.map((source) =>
      project(source, current(source, states), occupied),
    );
  };
}

async function employeeSkillNames(
  context: RequestContext,
  tx: ContentSql,
  names: string[],
) {
  if (!context.workspaceId) throw new DataAccessError('authorization_denied');
  const employees = await listEmployeeInstances(
    context,
    context.workspaceId,
    tx,
  );
  return occupiedPersonalSkillNames(tx, context, employees, names);
}

async function occupiedPersonalSkillNames(
  tx: ContentSql,
  context: ContentIdentity,
  employees: readonly { id: string; workspaceId: string }[],
  names: readonly string[],
) {
  const occupied = new Map(
    employees.map(({ id }) => [id, new Set<string>()] as const),
  );
  const ids = [...occupied.keys()];
  if (ids.length && names.length) {
    const ordinary = await tx<{ instance_id: string; name: string }[]>`
        select b.instance_id,i.name from allrice_personal_skill_bindings b
        join allrice_employee_instances employee on employee.id=b.instance_id
          and employee.organization_id=b.organization_id and employee.workspace_id=b.workspace_id
          and employee.owner_id=b.owner_id
        join allrice_personal_skill_installations i on i.id=b.installation_id
          and i.organization_id=b.organization_id and i.owner_id=b.owner_id and i.state='installed'
        join allrice_personal_skill_versions v on v.id=i.current_version_id
          and v.installation_id=i.id and v.organization_id=i.organization_id and v.owner_id=i.owner_id
        where b.instance_id=any(${ids}::uuid[]) and b.organization_id=${context.organizationId}
          and b.owner_id=${context.actor.id} and b.enabled
          and i.name=any(${[...names]}::text[])
          and coalesce(jsonb_array_length(v.resource_manifest->'resources'),0)=0
          and (v.definition#>>'{invocation,userInvocable}'='true'
            or v.definition#>>'{invocation,modelInvocable}'='true')`;
    for (const { instance_id, name } of ordinary)
      occupied.get(instance_id)!.add(name);
  }
  return occupied;
}

export async function readActiveOfficialSkills(
  context: ContentIdentity & Pick<RequestContext, 'requestId'>,
  instanceId: string,
  signal: AbortSignal,
  tx?: ContentTx,
  registeredTools?: ReadonlySet<string>,
) {
  const read = await prepareActiveOfficialSkillRead(signal, registeredTools);
  return read(context, instanceId, signal, tx);
}

/** Read the sealed assets before a caller checks out a SQL-only connection. */
export async function prepareActiveOfficialSkillRead(
  signal: AbortSignal,
  registeredTools?: ReadonlySet<string>,
) {
  signal.throwIfAborted();
  const sources = readSealedOfficialSkillSources(registeredTools);
  return (
    context: ContentIdentity & Pick<RequestContext, 'requestId'>,
    instanceId: string,
    active: AbortSignal,
    tx?: ContentTx,
  ) => readActiveOfficialSkillState(context, instanceId, active, tx, sources);
}

async function readActiveOfficialSkillState(
  context: ContentIdentity & Pick<RequestContext, 'requestId'>,
  instanceId: string,
  signal: AbortSignal,
  tx: ContentTx | undefined,
  sources: ReturnType<typeof readSealedOfficialSkillSources>,
  target?: { name?: string; identityVerified: true },
) {
  const { skills, read } = sources;
  signal.throwIfAborted();
  const select = async (transaction: ContentTx) => {
    if ((await readDEntryCutoverState(transaction)) !== 'new-open') return null;
    if (!target?.identityVerified)
      await getEmployeeInstance(context, instanceId, transaction);
    const states = await readSelections(transaction, context);
    const occupied = await invocableSkillNames(
      transaction,
      context,
      instanceId,
    );
    return { states, occupied };
  };
  const selection = tx
    ? await select(tx)
    : await getDatabase().begin(
        'isolation level repeatable read read only',
        select,
      );
  signal.throwIfAborted();
  if (!selection) return { read, managedNames: new Set<string>(), skills: [] };
  const { states, occupied } = selection;
  return {
    read,
    managedNames: new Set(skills.map(({ name }) => name)),
    // Whole-account installation changes and this employee's toggles fence
    // old body locators independently of writes to a sibling employee.
    skills: findActiveOfficialSkills(
      context,
      instanceId,
      skills,
      states,
      occupied,
      target?.name,
    ),
  };
}

function findActiveOfficialSkills(
  context: ContentIdentity,
  instanceId: string,
  skills: readonly OfficialSkillSource[],
  states: Awaited<ReturnType<typeof readSelections>>,
  occupied: ReadonlySet<string>,
  name?: string,
) {
  return skills.flatMap((source) => {
    if (name && source.name !== name) return [];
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
  });
}

async function cancelRemovedOfficialOperations(
  tx: ContentTx,
  context: RequestContext,
  args: Pick<
    z.infer<typeof OfficialSkillWriteSchema>,
    'instanceId' | 'workspaceId' | 'installationId' | 'requestId'
  >,
) {
  await cancelDEntryToolOperationsForSkill(
    tx,
    {
      organizationId: context.organizationId,
      personId: owner(context),
      ...(args.instanceId && {
        employee: {
          workspaceId: args.workspaceId,
          instanceId: args.instanceId,
        },
      }),
      skillId: args.installationId,
      requestId: args.requestId,
    },
    async (operations) => {
      const claims = operations.flatMap((candidate) => {
        const { claim, binding } = candidate;
        const proof = dEntryToolOperationClaim.safeParse(claim);
        return proof.success &&
          binding.policy.source === 'd-entry-a5' &&
          binding.policy.digest === runtimePolicyDigest(proof.data)
          ? [{ ...candidate, proof: proof.data }]
          : [];
      });
      const permitted = new Set<string>();
      if (!claims.length || (await readDEntryCutoverState(tx)) !== 'new-open')
        return permitted;
      const witnesses = await readDEntryToolClaimWitnesses(tx, claims);
      const principal = await readContentPrincipal(context, tx);
      if (!principal || !witnesses.size) return permitted;
      const workspaces = await readContentWorkspaceMemberships(tx, principal, [
        ...new Set(claims.map(({ workspaceId }) => workspaceId)),
      ]);
      const employees = await readCurrentEmployeeBindingTargets(
        context,
        claims.filter(({ workspaceId }) => workspaces.has(workspaceId)),
        tx,
        'partial',
      );
      const eligible = new Map(
        employees.map(({ id, workspaceId }) => [id, workspaceId]),
      );
      const { skills } = readSealedOfficialSkillSources(vocationalManagedTools);
      const occupied = await occupiedPersonalSkillNames(
        tx,
        context,
        employees,
        skills.map(({ name }) => name),
      );
      const states = await readSelections(tx, context);
      const available = new Map(
        employees.map(({ id }) => [
          id,
          findActiveOfficialSkills(
            context,
            id,
            skills,
            states,
            occupied.get(id)!,
          ),
        ]),
      );
      for (const [index, tools] of witnesses) {
        const { id, instanceId, workspaceId, proof } = claims[index]!;
        if (eligible.get(instanceId) !== workspaceId) continue;
        if (
          available
            .get(instanceId)
            ?.some(
              ({ source, revision }) =>
                source.requiredToolRefs.some((name) => name === proof.tool) &&
                requiredVocationalToolRefsDeclared(
                  source.requiredToolRefs,
                  tools,
                ) &&
                proof.skillPins.some(
                  (pin) => pin.id === source.id && pin.revision === revision,
                ),
            )
        )
          permitted.add(id);
      }
      return permitted;
    },
  );
}

export async function manageOfficialVocationalSkill(
  context: RequestContext,
  input: unknown,
  requireAccess: (context: RequestContext, tx: ContentTx) => Promise<void>,
  registeredTools?: ReadonlySet<string>,
  beforeCommit?: (tx: ContentTx) => Promise<void>,
) {
  const args = OfficialSkillWriteSchema.parse(input);
  if (!context.sessionId || context.workspaceId !== args.workspaceId)
    throw new DataAccessError('authorization_denied');
  const { skills, read } = readSealedOfficialSkillSources(registeredTools);
  const source = skills.find(({ id }) => id === args.installationId);
  if (!source || source.tier === 'builtin')
    throw new PersonalSkillError('unavailable');
  // A replay still returns its original receipt. A new install/enable
  // requires bytes verified outside the employee-content transaction.
  const verification =
    args.operation === 'install' || args.operation === 'enable'
      ? await Promise.allSettled([verifyOfficialSkillPackage(source, read)])
      : [];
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
      const result = OfficialSkillViewSchema.parse(replay.response);
      if (beforeCommit) await beforeCommit(tx);
      return result;
    }
    const states = await readSelections(tx, context);
    const previous = current(source, states);
    if (
      previous.revision !== args.expectedRevision ||
      previous.installed === (args.operation === 'install')
    )
      throw new PersonalSkillError('conflict');
    if (args.operation === 'enable' && args.instanceId) {
      const personal = await readEnabledPersonalSkillNames(
        tx,
        context,
        args.instanceId,
      );
      if (personal.some(({ name }) => name === source.name))
        throw new PersonalSkillError('name_conflict');
    }
    if (verification[0]?.status === 'rejected') throw verification[0].reason;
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
    if (args.operation === 'disable' || args.operation === 'uninstall')
      await cancelRemovedOfficialOperations(tx, context, args);
    if (
      args.operation === 'enable' &&
      source.requiredToolRefs.some(
        (ref) => ref === 'browser.workspace' || ref === 'browser.run',
      )
    )
      await prepareTenantCloudGrants(tx, {
        organizationId: context.organizationId,
        workspaceId: args.workspaceId,
        personIds: [personId],
        kinds: ['browser'],
      });
    const result = project(
      source,
      next,
      await employeeSkillNames(context, tx, [source.name]),
    );
    await tx`
      insert into allrice_personal_skill_receipts(organization_id,owner_id,request_id,request_input,response)
      values(${context.organizationId},${personId},${args.requestId},${tx.json(args)},${tx.json(result)})`;
    await tx`select pg_notify(${dEntryAuthorityChannel}, jsonb_build_object(
      'schema',current_schema(), 'table',${dEntryOfficialSkillChange}::text,
      'id',${args.instanceId ?? null}::text,'organizationId',${context.organizationId}::text,
      'workspaceId',${args.instanceId ? args.workspaceId : null}::text,'personId',${personId}::text)::text)`;
    if (beforeCommit) await beforeCommit(tx);
    return result;
  });
}
