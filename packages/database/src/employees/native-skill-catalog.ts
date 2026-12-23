import {
  DraftSkillCandidateSchema,
  materialsSciencePackRelease,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import { getDatabase } from '../core/client.ts';
import { DataAccessError } from '../data.ts';
import { requireDEntryNativeIdentity } from '../d-entry.ts';
import { readSkillDispatchSnapshot } from '../d-entry-skill-fence.ts';
import { loadPlatformContentCatalog } from '../platform-content/catalog.ts';
import { readCurrentPersonalSkillCatalog } from '../capabilities/personal-skill-package-source.ts';
import { skillBytesChecksum } from '../skill-bundles.ts';
import { readActiveOfficialToolSkills } from './vocational-skill-state.ts';
import type { ContentTx } from './employee-content-model.ts';

type NativeSkillEntry = {
  name: string;
  description: string;
  revision: string;
  userInvocable: boolean;
  modelInvocable: boolean;
  content?: string | (() => Promise<string>);
};

// Cache released assets only. Each caller reads the current authorization rows.
let platformCatalog: ReturnType<typeof loadPlatformContentCatalog> | undefined;

export function readNativePlatformSkillRows(
  tx: ContentTx,
  identity: DEntryIdentity,
  name?: string,
) {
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

export async function projectNativePlatformSkills(
  rows: Awaited<ReturnType<typeof readNativePlatformSkillRows>>,
  signal: AbortSignal,
  name?: string,
): Promise<NativeSkillEntry[]> {
  if (rows.length > 64) throw new DataAccessError('authorization_denied');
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

export function nativePersonalSkillEntries(
  personal: Awaited<ReturnType<typeof readCurrentPersonalSkillCatalog>>,
  account: boolean,
): NativeSkillEntry[] {
  return personal.flatMap(
    ({ pin, definition, manifest, employeeAuthored, content }) =>
      (manifest?.resources.length && !(account && employeeAuthored)) ||
      (!definition.invocation.userInvocable &&
        !definition.invocation.modelInvocable)
        ? []
        : [
            {
              name: definition.name,
              description: definition.description,
              revision: skillBytesChecksum(JSON.stringify(pin)),
              ...definition.invocation,
              content,
            },
          ],
  );
}

export function mergeNativeSkillEntries<T extends NativeSkillEntry>(
  platform: readonly T[],
  personal: readonly T[],
  official: readonly T[],
  industry: readonly T[],
  officialNames: ReadonlySet<string> | undefined,
  industryNames: ReadonlySet<string>,
) {
  const skills = [
    ...platform.filter(
      ({ name }) => !officialNames?.has(name) && !industryNames.has(name),
    ),
    ...industry,
    ...official.filter(({ name }) => !industryNames.has(name)),
    ...personal.filter(({ name }) => !industryNames.has(name)),
  ];
  const counts = new Map<string, number>();
  for (const { name } of skills) counts.set(name, (counts.get(name) ?? 0) + 1);
  return skills.filter(({ name }) => counts.get(name) === 1);
}

/** Sessionless projection of versions that the current native account catalog
 * can expose. Industry skills requiring Guest package proof are omitted. */
export async function getDraftInvocableSkillCatalog(
  context: RequestContext,
  employeeInstanceId: string,
  signal: AbortSignal,
) {
  if (
    context.actor.type !== 'user' ||
    !context.sessionId ||
    !context.workspaceId
  )
    throw new DataAccessError('authentication_required');
  const audits: (() => Promise<void>)[] = [];
  const { platform, personal, official, packEnabled } = await getDatabase()
    .begin('isolation level repeatable read read only', async (tx) => {
      const identity = await requireDEntryNativeIdentity(
        context,
        { workspaceId: context.workspaceId, employeeInstanceId },
        { tx, deferDenialAudit: (record) => audits.push(record) },
      );
      signal.throwIfAborted();
      const { packEnabled } = await readSkillDispatchSnapshot(
        identity,
        signal,
        tx,
      );
      const official = await readActiveOfficialToolSkills(
        { ...context, ...identity },
        employeeInstanceId,
        signal,
        tx,
        { identityVerified: true },
      );
      const platform = await readNativePlatformSkillRows(tx, identity);
      const personal = await readCurrentPersonalSkillCatalog(
        tx,
        identity,
        signal,
      );
      return { platform, personal, official, packEnabled };
    })
    .finally(async () => {
      for (const audit of audits) await audit();
    });
  const industryNames = new Set(
    packEnabled
      ? materialsSciencePackRelease.catalog.skills.map(({ name }) => name)
      : [],
  );
  const entries = mergeNativeSkillEntries(
    await projectNativePlatformSkills(platform, signal),
    nativePersonalSkillEntries(personal, true),
    official.skills.map(({ source, revision }) => ({
      name: source.name,
      description: source.shortDescription,
      revision,
      userInvocable: true,
      modelInvocable: true,
    })),
    [],
    official.managedNames,
    industryNames,
  );
  signal.throwIfAborted();
  return entries.flatMap(
    ({ name, description, revision, userInvocable, modelInvocable }) => {
      if (!userInvocable) return [];
      const candidate = DraftSkillCandidateSchema.safeParse({
        name,
        description,
        revision,
        modelInvocable,
      });
      return candidate.success ? [candidate.data] : [];
    },
  );
}
