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
  verifyOfficialSkillPackage,
} from '../platform-content/vocational-skill-sources.ts';
import {
  runtimePolicyDigest,
  RuntimePolicyError,
} from '../runtime-policy-digest.ts';
import {
  assertDEntryToolClaimWitness,
  dEntryToolOperationClaim,
  requiredVocationalToolRefsDeclared,
} from '../d-entry-tool-operation-claim.ts';
import { cancelDEntryToolOperationsForSkill } from '../runtime-ledger/ledger.ts';
import { prepareTenantCloudGrants } from './development-cloud-grants.ts';
import { employeeAccessTransaction } from './employee-access-cancellation.ts';
import {
  EmployeeInstanceError,
  getEmployeeInstance,
  listEmployeeInstances,
} from './employee-instances.ts';
import { type ContentSql, type ContentTx } from './employee-content-model.ts';
import { PersonalSkillError, owner } from './personal-skill-model.ts';
import {
  readEnabledPersonalSkillNames,
  readPersonalSceneNames,
} from './personal-scene-names.ts';
import { readDEntryWorkflowSkills } from './d-entry-workflow-skills.ts';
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
async function invocableSkillNames(
  tx: ContentSql,
  context: ContentIdentity & Pick<RequestContext, 'requestId'>,
  instanceId: string,
  signal: AbortSignal,
) {
  const [ordinary, scenes] = await Promise.allSettled([
    readEnabledPersonalSkillNames(tx, context, instanceId, true),
    readDEntryWorkflowSkills(context, instanceId, signal, undefined, tx),
  ]);
  if (ordinary.status === 'rejected') throw ordinary.reason;
  if (scenes.status === 'rejected') throw scenes.reason;
  return new Set([
    ...ordinary.value.map(({ name }) => name),
    ...scenes.value.flatMap(({ name, userInvocable, modelInvocable }) =>
      userInvocable || modelInvocable ? [name] : [],
    ),
  ]);
}

async function employeeSkillNames(context: RequestContext, tx: ContentSql) {
  const signal = new AbortController().signal;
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
          [id, await invocableSkillNames(tx, context, id, signal)] as const,
      ),
    ),
  );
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
 * selects potential collisions. It never grants access to a workflow. */
export async function prepareOfficialVocationalSkillShelf(
  registeredTools?: ReadonlySet<string>,
  signal?: AbortSignal,
) {
  const { skills } = await readOfficialSkillSources(signal, registeredTools);
  return async (context: RequestContext, tx: ContentSql) => {
    if ((await readDEntryCutoverState(tx)) !== 'new-open') return [];
    if (!context.workspaceId) throw new DataAccessError('authorization_denied');
    const states = await readSelections(tx, context);
    const employees = await listEmployeeInstances(
      context,
      context.workspaceId,
      tx,
    );
    const occupied = new Map(
      employees.map(({ id }) => [id, new Set<string>()] as const),
    );
    const ids = [...occupied.keys()];
    const names = skills.map(({ name }) => name);
    if (ids.length && names.length) {
      const ordinary = await tx<{ instance_id: string; name: string }[]>`
        select b.instance_id,i.name from allrice_personal_skill_bindings b
        join allrice_personal_skill_installations i on i.id=b.installation_id
          and i.organization_id=b.organization_id and i.owner_id=b.owner_id and i.state='installed'
        join allrice_personal_skill_versions v on v.id=i.current_version_id
          and v.installation_id=i.id and v.organization_id=i.organization_id and v.owner_id=i.owner_id
        where b.instance_id=any(${ids}::uuid[]) and b.organization_id=${context.organizationId}
          and b.workspace_id=${context.workspaceId} and b.owner_id=${context.actor.id} and b.enabled
          and i.name=any(${names}::text[])
          and coalesce(jsonb_array_length(v.resource_manifest->'resources'),0)=0
          and (v.definition#>>'{invocation,userInvocable}'='true'
            or v.definition#>>'{invocation,modelInvocable}'='true')`;
      for (const { instance_id, name } of ordinary)
        occupied.get(instance_id)!.add(name);
      const candidates = await tx<{ instance_id: string }[]>`
        select distinct s.instance_id
        from allrice_employee_content_sets s
        join allrice_employee_content_revisions r on r.id=s.active_revision_id and r.set_id=s.id
        cross join lateral jsonb_array_elements(r.manifest->'scenes') scene
        cross join lateral jsonb_array_elements(scene->'references') ref
        join allrice_company_asset_revisions a on a.id=(ref->>'revisionId')::uuid
          and a.asset_id=(ref->>'contentId')::uuid and a.organization_id=s.organization_id
        where s.instance_id=any(${ids}::uuid[]) and s.organization_id=${context.organizationId}
          and s.workspace_id=${context.workspaceId} and s.owner_id=${context.actor.id}
          and s.scope='personal' and ref->>'sourceKind'='procedure'
          and a.content#>>'{skillPackage,frontmatter,name}'=any(${names}::text[])`;
      for (const { instance_id } of candidates) {
        const workflows = await readDEntryWorkflowSkills(
          context,
          instance_id,
          signal ?? new AbortController().signal,
          undefined,
          tx,
        );
        for (const workflow of workflows)
          if (workflow.userInvocable || workflow.modelInvocable)
            occupied.get(instance_id)!.add(workflow.name);
      }
    }
    return skills.map((source) =>
      project(source, current(source, states), occupied),
    );
  };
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
  const sources = await readOfficialSkillSources(signal, registeredTools);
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
  sources: Awaited<ReturnType<typeof readOfficialSkillSources>>,
) {
  const { skills, read } = sources;
  signal.throwIfAborted();
  const select = async (transaction: ContentTx) => {
    if ((await readDEntryCutoverState(transaction)) !== 'new-open') return null;
    const states = await readSelections(transaction, context);
    const occupied = await invocableSkillNames(
      transaction,
      context,
      instanceId,
      signal,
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

async function cancelRemovedOfficialOperations(
  tx: ContentTx,
  context: RequestContext,
  args: Pick<
    z.infer<typeof OfficialSkillWriteSchema>,
    'instanceId' | 'workspaceId' | 'installationId' | 'requestId'
  >,
) {
  const active = new Map<
    string,
    Awaited<ReturnType<typeof readActiveOfficialSkills>>['skills']
  >();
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
    async ({ workspaceId, instanceId, binding, claim }) => {
      const proof = dEntryToolOperationClaim.safeParse(claim);
      if (
        !proof.success ||
        binding.policy.source !== 'd-entry-a5' ||
        binding.policy.digest !== runtimePolicyDigest(proof.data)
      )
        return false;
      let tools: ReadonlySet<string>;
      try {
        tools = await assertDEntryToolClaimWitness(tx, binding, proof.data);
      } catch (error) {
        if (
          error instanceof RuntimePolicyError &&
          error.code === 'd_entry_tool_authority_unavailable'
        )
          return false;
        throw error;
      }
      const key = JSON.stringify([workspaceId, instanceId]);
      let candidates = active.get(key);
      if (!candidates) {
        try {
          ({ skills: candidates } = await readActiveOfficialSkills(
            { ...context, workspaceId },
            instanceId,
            AbortSignal.timeout(3_000),
            tx,
            vocationalManagedTools,
          ));
        } catch (error) {
          if (!(
            (error instanceof DataAccessError &&
              ['authorization_denied', 'not_found'].includes(error.code)) ||
            (error instanceof EmployeeInstanceError &&
              error.code === 'instance_archived')
          ))
            throw error;
          // A known retired employee has no alternative permit. It must not
          // prevent the account from uninstalling or fence the other recipients.
          candidates = [];
        }
      }
      active.set(key, candidates);
      return candidates.some(
        ({ source, revision }) =>
          source.requiredToolRefs.some((name) => name === proof.data.tool) &&
          requiredVocationalToolRefsDeclared(source.requiredToolRefs, tools) &&
          proof.data.skillPins.some(
            (pin) => pin.id === source.id && pin.revision === revision,
          ),
      );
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
  const { skills, read } = await readOfficialSkillSources(
    undefined,
    registeredTools,
  );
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
      const [personal, scenes] = await Promise.all([
        readEnabledPersonalSkillNames(tx, context, args.instanceId),
        readPersonalSceneNames(tx, context, args.instanceId),
      ]);
      if ([...personal, ...scenes].some(({ name }) => name === source.name))
        throw new PersonalSkillError('name_conflict');
    }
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
    const result = project(source, next, await employeeSkillNames(context, tx));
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
