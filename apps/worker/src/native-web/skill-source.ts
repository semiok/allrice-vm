import { sameDEntryIdentity, type RequestContext } from '@allrice/contracts';
import {
  loadPlatformContentCatalog,
  readCurrentPersonalSkillCatalog,
  type PersonalSkillCatalogVerification,
  getDatabase,
  readActiveOfficialToolSkills,
  readOfficialSkillBody,
  requireDEntryNativeIdentity,
  skillBytesChecksum,
  subscribeDEntrySkillChanges,
  withQueuedDatabaseRead,
  withDatabaseShortRead,
} from '@allrice/database';
import {
  type DEntryScopeIssue,
  type PrincipalSkillRead,
  type PrincipalSkillResult,
  type PrincipalSkillSummary,
} from '@allrice/d-entry-principal/types';
import { PersonVmError, type PersonVmBinding } from '@allrice/person-vm';
import { readMaterialsSciencePackSkills } from '../science/industry-pack-skills.js';
import type { BusinessTransaction } from '../person-vm/production-dentry-business.js';
import {
  readSkillDispatchFence,
  readSkillDispatchSnapshot,
  SkillAuthorityError,
} from './skill-dispatch-fence.js';

const unavailable = { kind: 'unavailable' } as const;
type Skill = PrincipalSkillSummary & {
  content?: string | (() => Promise<string>);
};

// These caches contain only release assets. Employee authorization is always
// read from PostgreSQL and never stored with the verified bytes.
let platformCatalog: ReturnType<typeof loadPlatformContentCatalog> | undefined;
const officialBodies = new Map<string, Promise<string>>();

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
  const verifiedPersonal: PersonalSkillCatalogVerification = new Map();
  function readPlatformRows(tx: BusinessTransaction, name?: string) {
    return tx<
      {
        binding_id: string;
        platform_id: string;
        source_version: string;
        source_ref: string;
        bundle_checksum: string | null;
        updated_at: string;
        name: string;
        description: string;
        checksum: string;
        user_invocable: boolean;
        model_invocable: boolean;
      }[]
    >`
      select b.id binding_id,p.id platform_id,p.version source_version,p.source_ref,
             p.bundle->>'checksum' bundle_checksum,
             s.updated_at::text updated_at,s.name,s.description,
             s.checksum,s.user_invocable,s.model_invocable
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
        and s.checksum='sha256:' || encode(sha256(convert_to(s.content,'UTF8')),'hex')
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
        ${name === undefined ? tx`` : tx`and s.name=${name}`}
      order by s.name,s.id limit 65`;
  }

  async function projectPlatform(
    rows: Awaited<ReturnType<typeof readPlatformRows>>,
    signal: AbortSignal,
    name?: string,
  ): Promise<Skill[]> {
    if (rows.length > 64) throw denied();
    if (!rows.length) return [];
    platformCatalog ??= loadPlatformContentCatalog().catch((error) => {
      platformCatalog = undefined;
      throw error;
    });
    const { skills } = await platformCatalog;
    signal.throwIfAborted();
    const sources = new Map(skills.map((source) => [source.id, source]));
    return rows.flatMap((row) => {
      const source = sources.get(row.platform_id);
      if (
        !source?.enabled ||
        source.name !== row.name ||
        source.sourceRef !== row.source_ref ||
        source.version !== row.source_version ||
        source.checksum !== row.checksum ||
        (source.bundle?.checksum ?? null) !== row.bundle_checksum ||
        source.requiredToolRefs.length ||
        source.bundle?.resources.length ||
        source.userInvocable !== row.user_invocable ||
        source.modelInvocable !== row.model_invocable
      )
        return [];
      // Keep the existing platform locators for retained native history. The
      // body here is from the checksum-addressed release, not a DB payload.
      const { checksum, user_invocable, model_invocable, ...metadata } = row;
      return [
        {
          name: row.name,
          description: source.description,
          revision: skillBytesChecksum(
            JSON.stringify({
              ...metadata,
              content: source.content,
              checksum,
              user_invocable,
              model_invocable,
            }),
          ),
          userInvocable: user_invocable,
          modelInvocable: model_invocable,
          ...(name !== undefined && { content: source.content }),
        },
      ];
    });
  }

  const read = async (
    read: PrincipalSkillRead,
    signal: AbortSignal,
  ): Promise<PrincipalSkillResult> => {
    const name = read.kind === 'body' ? read.name : undefined;
    if (account && name !== undefined)
      await vm.assertCurrentBinding(context, binding, signal, {
        shortRead: true,
      });
    else await vm.assertCurrentBinding(context, binding, signal);
    signal.throwIfAborted();
    const audits: (() => Promise<void>)[] = [];
    const snapshot = await withDatabaseShortRead(
      signal,
      async (tx, signal) => {
        signal.throwIfAborted();
        const current = await requireDEntryNativeIdentity(context, selection, {
          tx,
          deferDenialAudit: (record) => audits.push(record),
        });
        if (!sameDEntryIdentity(current, identity))
          throw new SkillAuthorityError('scope_lost');
        const { fence, packEnabled } = await readSkillDispatchSnapshot(
          identity,
          signal,
          tx,
        );
        const official = account
          ? await readActiveOfficialToolSkills(
              context,
              identity.employeeInstanceId,
              signal,
              tx,
              { name, identityVerified: true },
            )
          : undefined;
        const platform = await readPlatformRows(tx, name);
        const personal = await readCurrentPersonalSkillCatalog(
          tx,
          identity,
          signal,
          name,
          verifiedPersonal,
        );
        signal.throwIfAborted();
        return { fence, packEnabled, official, platform, personal };
      },
      getDatabase(),
      { repeatableRead: true },
    ).finally(async () => {
      for (const record of audits) await record();
    });

    const industry =
      account && snapshot.packEnabled
        ? await readMaterialsSciencePackSkills(signal)
        : [];
    const industryNames = new Set(industry.map(({ name }) => name));
    const { official } = snapshot;
    const skills: Skill[] = (
      await projectPlatform(snapshot.platform, signal, name)
    ).filter(
      (entry) =>
        !official?.managedNames.has(entry.name) &&
        !industryNames.has(entry.name),
    );
    for (const entry of industry)
      if (name === undefined || entry.name === name)
        skills.push({ ...entry, materialPack: true });
    for (const { source, revision } of official?.skills ?? []) {
      if (industryNames.has(source.name)) continue;
      skills.push({
        name: source.name,
        description: source.shortDescription,
        userInvocable: true,
        modelInvocable: true,
        revision,
        ...(name !== undefined && {
          content: () => {
            const key = JSON.stringify(source);
            let body = officialBodies.get(key);
            if (!body) {
              body = readOfficialSkillBody(source, official!.read).catch(
                (error) => {
                  officialBodies.delete(key);
                  throw error;
                },
              );
              officialBodies.set(key, body);
            }
            return body;
          },
        }),
      });
    }
    for (const {
      pin,
      definition,
      manifest,
      employeeAuthored,
      content,
    } of snapshot.personal) {
      if (
        industryNames.has(definition.name) ||
        (manifest?.resources.length && !(account && employeeAuthored)) ||
        (!definition.invocation.userInvocable &&
          !definition.invocation.modelInvocable)
      )
        continue;
      skills.push({
        name: definition.name,
        description: definition.description,
        revision: skillBytesChecksum(JSON.stringify(pin)),
        ...definition.invocation,
        content,
      });
    }
    const counts = new Map<string, number>();
    for (const entry of skills)
      counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
    const entries = skills.filter(({ name }) => counts.get(name) === 1);
    const exact =
      read.kind === 'body'
        ? entries.find(
            (entry) => entry.name === name && entry.revision === read.revision,
          )
        : undefined;
    const content =
      typeof exact?.content === 'function'
        ? await exact.content()
        : exact?.content;
    // Asset reads can outlive a VM lease. Refresh that lease before comparing
    // the final SQL revision so a change during the refresh cannot disclose.
    await vm.assertCurrentBinding(context, binding, signal);
    const current = await withQueuedDatabaseRead(signal, () =>
      readSkillDispatchFence(
        identity,
        signal,
        getDatabase(),
        undefined,
        context.sessionId,
      ),
    );
    signal.throwIfAborted();
    if (current !== snapshot.fence)
      throw new SkillAuthorityError('revision_changed');
    if (read.kind === 'body')
      return content === undefined ? unavailable : { kind: 'body', content };
    return {
      kind: 'catalog',
      ...(read.history && { fence: snapshot.fence }),
      entries: entries.map(
        ({
          name,
          description,
          revision,
          userInvocable,
          modelInvocable,
          whenToUse,
          materialPack,
        }) => ({
          name,
          description,
          revision,
          userInvocable,
          modelInvocable,
          ...(whenToUse && { whenToUse }),
          ...(materialPack && { materialPack }),
        }),
      ),
    };
  };

  return {
    read,
    watch(
      signal: AbortSignal,
      changed: () => void,
      lost: (error: unknown) => void,
      setup?: AbortSignal,
    ) {
      return subscribeDEntrySkillChanges(
        identity,
        context.sessionId!,
        signal,
        changed,
        lost,
        setup,
      );
    },
  };
}
