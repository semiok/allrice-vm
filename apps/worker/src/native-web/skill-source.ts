import {
  sameDEntryIdentity,
  vocationalManagedTools,
  type RequestContext,
} from '@allrice/contracts';
import {
  createBuiltinSkillSourcesPort,
  createPostgresPersonalSkillPackageSource,
  getDatabase,
  readDEntryWorkflowSkills,
  readActiveOfficialSkills,
  readEmployeeMaterialsSciencePackState,
  readOfficialSkillBody,
  requireCurrentWorkspaceWriteAuthority,
  requireDEntryNativeIdentity,
  skillBytesChecksum,
  subscribeDEntrySkillChanges,
  withQueuedDatabaseRead,
} from '@allrice/database';
import {
  PRINCIPAL_SKILL_FRAME_MAX_BYTES,
  type DEntryScopeIssue,
  type PrincipalSkillRead,
  type PrincipalSkillResult,
  type PrincipalSkillSummary,
} from '@allrice/d-entry-principal/types';
import { PersonVmError, type PersonVmBinding } from '@allrice/person-vm';
import { readMaterialsSciencePackSkills } from '../science/industry-pack-skills.js';

const unavailable = { kind: 'unavailable' } as const;
type Skill = PrincipalSkillSummary & {
  content: string | (() => Promise<string>);
};

export interface NativeWebVmAuthority {
  assertCurrentBinding(
    context: RequestContext,
    binding: PersonVmBinding,
    signal: AbortSignal,
    options?: { shortRead: true },
  ): Promise<void>;
}

export function nativeWebSkillSource(
  original: RequestContext,
  issue: DEntryScopeIssue,
  binding: PersonVmBinding,
  vm: NativeWebVmAuthority,
  account?: true,
) {
  const { identity } = issue;
  const context = { ...original, workspaceId: identity.workspaceId };
  const denied = () => new PersonVmError('AUTHORIZATION_DENIED');
  if (
    issue.access === 'history' ||
    !context.sessionId ||
    context.actor.type !== 'user' ||
    context.actor.id !== identity.personId ||
    context.organizationId !== identity.organizationId ||
    binding.organizationId !== identity.organizationId ||
    binding.personId !== identity.personId ||
    (original.workspaceId !== null &&
      original.workspaceId !== identity.workspaceId)
  )
    return;

  const selection = {
    workspaceId: identity.workspaceId,
    employeeInstanceId: identity.employeeInstanceId,
    ...(identity.threadId && { threadId: identity.threadId }),
  };
  const requireCurrent = async (signal: AbortSignal, borrowReader = false) => {
    signal.throwIfAborted();
    await requireCurrentWorkspaceWriteAuthority(original, identity.workspaceId);
    if (
      !sameDEntryIdentity(
        await requireDEntryNativeIdentity(context, selection),
        identity,
      )
    )
      throw denied();
    if (account && borrowReader)
      await vm.assertCurrentBinding(context, binding, signal, {
        shortRead: true,
      });
    else await vm.assertCurrentBinding(context, binding, signal);
    signal.throwIfAborted();
  };
  async function platform(signal: AbortSignal, name?: string) {
    const read = getDatabase()<
      {
        binding_id: string;
        platform_id: string;
        source_version: string;
        source_ref: string;
        bundle_checksum: string | null;
        updated_at: string;
        name: string;
        description: string;
        content: string;
        checksum: string;
        user_invocable: boolean;
        model_invocable: boolean;
      }[]
    >`
      select b.id binding_id,p.id platform_id,p.version source_version,p.source_ref,
             p.bundle->>'checksum' bundle_checksum,
             s.updated_at::text updated_at,s.name,s.description,
             s.content,s.checksum,s.user_invocable,s.model_invocable
      from allrice_employee_instances i
      join allrice_employee_assignments a on a.id=i.assignment_id
         and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
      join allrice_employee_dsh_skill_bindings b on b.employee_id=a.employee_id
         and b.organization_id=i.organization_id and b.workspace_id=i.workspace_id
      join allrice_dsh_skills s on s.id=b.skill_id
         and s.organization_id=b.organization_id and s.workspace_id=b.workspace_id
      join allrice_employee_versions v on v.id=a.employee_version_id
         and v.organization_id=i.organization_id and v.workspace_id=i.workspace_id
      join allrice_platform_dsh_skills p on p.name=s.name and p.checksum=s.checksum
      where i.id=${identity.employeeInstanceId} and i.revision=${identity.employeeRevision}
        and i.organization_id=${identity.organizationId} and i.workspace_id=${identity.workspaceId}
        and i.owner_id=${identity.personId} and i.archived_at is null
        and a.employee_version_id=${identity.employeeVersionId} and a.active
        and b.enabled and s.enabled and p.enabled and p.review_status='reviewed'
        and s.required_tool_refs='[]'::jsonb and p.required_tool_refs='[]'::jsonb
        and coalesce(jsonb_array_length(s.bundle->'resources'), 0)=0
        and coalesce(jsonb_array_length(p.bundle->'resources'), 0)=0
        and p.model_invocable=s.model_invocable and p.user_invocable=s.user_invocable
        and exists (select 1 from jsonb_array_elements(nullif(v.manifest #> '{runtimePackage,runtimeManifest,skillGovernance}', 'null'::jsonb)) grant_row
          where grant_row->>'id'=p.id::text and grant_row->>'name'=s.name
            and grant_row->>'checksum'=p.checksum and grant_row->>'version'=p.version
            and grant_row->>'sourceRef'=p.source_ref)
        and exists (select 1 from jsonb_array_elements(nullif(v.manifest #> '{runtimePackage,skills}', 'null'::jsonb)) published
          where published->>'id'=p.id::text and published->>'checksum'=p.checksum
            and (published #>> '{invocation,userInvocable}')::boolean=s.user_invocable
            and (published #>> '{invocation,modelInvocable}')::boolean=s.model_invocable
            and published->'requiredToolRefs'='[]'::jsonb
            and published #>> '{bundle,checksum}' is not distinct from p.bundle->>'checksum'
            and coalesce(jsonb_array_length(published #> '{bundle,resources}'),0)=0)
        and (${name ?? null}::text is null or s.name=${name ?? null})
      order by s.name,s.id limit 65`;
    const cancel = () => read.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (signal.aborted) cancel();
      const rows = await read;
      signal.throwIfAborted();
      if (rows.length > 64) throw denied();
      if (!rows.length) return [];
      // A materialized row can outlive its reviewed repository source. Treat
      // the file catalog as an additional pin check, never a grant.
      const builtin = createBuiltinSkillSourcesPort();
      const { sources } = await builtin.listSources(signal);
      return rows.flatMap((row): Skill[] => {
        const source = sources.find(
          ({ selector }) => selector.id === row.platform_id,
        );
        if (
          !source?.sourceEnabled ||
          source.name !== row.name ||
          source.sourceRef !== row.source_ref ||
          source.selector.version !== row.source_version ||
          source.selector.contentChecksum !== row.checksum ||
          source.selector.bundleChecksum !== row.bundle_checksum ||
          source.declaredToolRefs.length ||
          source.resources.length ||
          source.userInvocable !== row.user_invocable ||
          source.modelInvocable !== row.model_invocable ||
          row.checksum !== skillBytesChecksum(row.content)
        )
          return [];
        return [
          {
            name: row.name,
            description: source.description,
            revision: skillBytesChecksum(JSON.stringify(row)),
            userInvocable: row.user_invocable,
            modelInvocable: row.model_invocable,
            content: row.content,
          },
        ];
      });
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }
  async function readAll(signal: AbortSignal, name?: string) {
    let industrySkills: readonly Skill[] = [];
    const industryNames = new Set<string>();
    if (account) {
      signal.throwIfAborted();
      const packState = await withQueuedDatabaseRead(signal, () =>
        readEmployeeMaterialsSciencePackState(
          {
            organizationId: identity.organizationId,
            workspaceId: identity.workspaceId,
            ownerId: identity.personId,
            employeeInstanceId: identity.employeeInstanceId,
          },
          undefined,
          false,
          signal,
        ),
      );
      signal.throwIfAborted();
      if (packState.enabled) {
        const verified = await readMaterialsSciencePackSkills(signal);
        for (const entry of verified) industryNames.add(entry.name);
        industrySkills = name
          ? verified.filter((entry) => entry.name === name)
          : verified;
      }
    }
    const selected = account
      ? await readActiveOfficialSkills(
          context,
          identity.employeeInstanceId,
          signal,
          undefined,
          vocationalManagedTools,
        )
      : undefined;
    const official =
      selected?.skills.filter(
        ({ source }) =>
          !industryNames.has(source.name) && (!name || source.name === name),
      ) ?? [];
    const found: Skill[] = (await platform(signal, name)).filter(
      (entry) =>
        !selected?.managedNames.has(entry.name) &&
        !industryNames.has(entry.name),
    );
    if (industrySkills.length > 0) {
      found.push(...industrySkills);
    }
    if (selected) {
      found.push(
        ...official.map(({ source, revision }) => ({
          name: source.name,
          description: source.shortDescription,
          userInvocable: true,
          modelInvocable: true,
          revision,
          content: () => readOfficialSkillBody(source, selected.read),
        })),
      );
    }
    const personal = createPostgresPersonalSkillPackageSource(getDatabase(), {
      context,
      scope: {
        workspaceId: identity.workspaceId,
        instanceId: identity.employeeInstanceId,
      },
      requireCurrent,
    });
    for (const pin of await personal.listPackagePins(signal)) {
      const { definition, manifest, employeeAuthored } =
        await personal.readPackage(pin, signal);
      if (
        industryNames.has(definition.name) ||
        (manifest?.resources.length && !(account && employeeAuthored)) ||
        (!definition.invocation.userInvocable &&
          !definition.invocation.modelInvocable) ||
        (name && name !== definition.name)
      )
        continue;
      found.push({
        name: definition.name,
        description: definition.description,
        revision: skillBytesChecksum(JSON.stringify(pin)),
        ...definition.invocation,
        content: definition.content,
      });
    }
    const workflows = await readDEntryWorkflowSkills(
      context,
      identity.employeeInstanceId,
      signal,
    );
    // Keep catalog and exact body readers on the same bounded selection. A
    // large optional Workflow must never hide an existing, unrelated Skill.
    const encodedSize = (entry: Skill) =>
      Buffer.byteLength(JSON.stringify({ ...entry, content: undefined })) + 1;
    let bytes =
      Buffer.byteLength('{"kind":"catalog","entries":[]}') +
      found.reduce((total, entry) => total + encodedSize(entry), 0);
    for (const workflow of workflows) {
      if (
        industryNames.has(workflow.name) ||
        (!workflow.userInvocable && !workflow.modelInvocable)
      )
        continue;
      bytes += encodedSize(workflow);
      if (bytes > PRINCIPAL_SKILL_FRAME_MAX_BYTES) break;
      found.push(workflow);
    }
    const counts = new Map<string, number>();
    for (const entry of found)
      counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
    return found.filter(({ name }) => counts.get(name) === 1);
  }
  const read = async (
    read: PrincipalSkillRead,
    signal: AbortSignal,
  ): Promise<PrincipalSkillResult> => {
    // rc.2 can cache an incomplete catalog as successful after a transient
    // read failure. Only the one-off body request borrows for its first proof.
    await requireCurrent(signal, read.kind === 'body');
    const name = read.kind === 'body' ? read.name : undefined;
    const first = await readAll(signal);
    await requireCurrent(signal);
    // Every read uses current rows again after the last asynchronous authority
    // verification, including policy, enabled state, and exact package pin.
    const current = await readAll(signal);
    await requireCurrent(signal);
    const stable = first.filter((entry) =>
      current.some(
        (next) => next.name === entry.name && next.revision === entry.revision,
      ),
    );
    if (read.kind === 'list')
      return {
        kind: 'catalog',
        entries: stable.map(
          ({
            name,
            description,
            whenToUse,
            revision,
            userInvocable,
            modelInvocable,
          }) => ({
            name,
            description,
            ...(whenToUse && { whenToUse }),
            revision,
            userInvocable,
            modelInvocable,
          }),
        ),
      };
    const exact = stable.find(
      (entry) => entry.name === name && entry.revision === read.revision,
    );
    if (!exact) return unavailable;
    const content =
      typeof exact.content === 'string' ? exact.content : await exact.content();
    await requireCurrent(signal);
    return { kind: 'body', content };
  };

  return {
    read,
    async watch(
      signal: AbortSignal,
      changed: () => void,
      lost: (error: unknown) => void,
    ) {
      // The scope owns one subscription for its lifetime. A transient
      // short-read rejection must not permanently fail that registration.
      await requireCurrent(signal);
      return subscribeDEntrySkillChanges(
        identity,
        context.sessionId!,
        signal,
        changed,
        lost,
      );
    },
  };
}
