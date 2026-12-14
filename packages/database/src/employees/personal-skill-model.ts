import {
  PersonalSkillPackageSchema,
  PersonalSkillItemSchema,
  type PersonalSkillPackage,
  type PersonalSkillPin,
} from '@allrice/contracts';
import {
  readContentPrincipal,
  type ContentIdentity,
} from '../content-maintenance.ts';
import { runtimePolicyDigest } from '../runtime-policy.ts';
import { activeAssignmentPredicate } from './employee-instances.ts';
import type { ContentSql } from './employee-content-model.ts';

export class PersonalSkillError extends Error {
  constructor(
    readonly code:
      | 'intent_required'
      | 'source_invalid'
      | 'name_conflict'
      | 'limit'
      | 'conflict'
      | 'unavailable',
  ) {
    super(`personal_skill_${code}`);
  }
}
export const unavailable = (): never => {
  throw new PersonalSkillError('unavailable');
};
export const owner = (context: ContentIdentity) =>
  context.actor.type === 'user' ? context.actor.id : unavailable();

export function packageVersionChecksum(
  definitionChecksum: string,
  manifest: PersonalSkillPackage,
) {
  return runtimePolicyDigest({
    definitionChecksum,
    sourcePath: manifest.sourcePath,
    resources: manifest.resources,
  });
}
export function validPackage(
  raw: unknown,
  checksum: string | null,
  definitionChecksum: string,
) {
  if (raw === null && checksum === null) return undefined;
  const manifest = PersonalSkillPackageSchema.parse(raw);
  const { checksum: manifestChecksum, ...payload } = manifest;
  if (
    runtimePolicyDigest(payload) !== manifestChecksum ||
    packageVersionChecksum(definitionChecksum, manifest) !== checksum
  )
    return unavailable();
  return manifest;
}

/** Owner-only compact check. Return the actual pending query so a caller that
 * owns cancellation can cancel and join it inside its existing transaction. */
export function personalSkillPinState(
  context: ContentIdentity,
  pin: PersonalSkillPin,
  sql: ContentSql,
) {
  return sql<
    { definition_checksum: string; package_checksum: string | null }[]
  >`select v.definition_checksum,v.package_checksum from allrice_personal_skill_bindings b
      join allrice_personal_skill_installations i on i.id=b.installation_id and i.state='installed'
      join allrice_personal_skill_versions v on v.installation_id=i.id and v.id=${pin.versionId}
      where b.id=${pin.bindingId} and b.instance_id=${pin.instanceId} and b.installation_id=${pin.installationId}
        and b.organization_id=${context.organizationId} and b.workspace_id=${context.workspaceId} and b.owner_id=${owner(context)}
        and b.enabled and b.epoch=${pin.bindingEpoch}`;
}

export async function personalSkillItems(
  context: ContentIdentity,
  sql: ContentSql,
  id?: string,
) {
  return (await readPersonalSkillInventory(context, sql, { id })).map(
    ({ skill }) => skill,
  );
}

/** The panel already needs the library version for each installed skill. Share
 * the selected version with the verified employee projection in this snapshot. */
export async function readPersonalSkillInventory(
  context: ContentIdentity,
  sql: ContentSql,
  options: { id?: string; currentInstanceId?: string; onlyCurrent?: true } = {},
) {
  const { id, currentInstanceId, onlyCurrent } = options;
  const rows = await sql`
    select i.*,v.version,v.source,v.definition,v.definition_checksum,v.resource_manifest,v.package_checksum,v.card,
      (v.installation_id=i.id and v.organization_id=i.organization_id and v.owner_id=i.owner_id) as version_owned
    from allrice_personal_skill_installations i
    join allrice_personal_skill_versions v on v.id=i.current_version_id
    where i.organization_id=${context.organizationId} and i.owner_id=${owner(context)}
      and (${id ?? null}::uuid is null or i.id=${id ?? null}) order by i.created_at desc limit 128`;
  const bindings = rows.length
    ? await sql`select b.*,e.name as employee_name,instance.profile from allrice_personal_skill_bindings b
    join allrice_employee_instances instance on instance.id=b.instance_id
      and instance.organization_id=b.organization_id and instance.workspace_id=b.workspace_id
      and instance.owner_id=b.owner_id and instance.archived_at is null
    join allrice_employee_assignments a on a.id=instance.assignment_id
      and a.organization_id=b.organization_id and a.workspace_id=b.workspace_id and a.user_id=b.owner_id
    join allrice_employees e on e.id=a.employee_id and e.organization_id=a.organization_id and e.workspace_id=a.workspace_id
    where b.installation_id in ${sql(rows.map((r) => r.id))} and b.organization_id=${context.organizationId}
      and b.owner_id=${owner(context)} and b.workspace_id=${context.workspaceId} and ${activeAssignmentPredicate(sql)}
      ${onlyCurrent ? sql`and b.instance_id=${currentInstanceId!}` : sql``}
    order by b.id`
    : [];
  // All candidate bindings share this owner and workspace. A posting caller
  // may already have proved its current instance within the same scope.
  const workspaceReadable =
    bindings.some((binding) => binding.instance_id !== currentInstanceId) &&
    !!(await readContentPrincipal(context, sql));
  const byInstallation = new Map<string, (typeof bindings)[number][]>();
  for (const binding of bindings) {
    if (!workspaceReadable && binding.instance_id !== currentInstanceId)
      continue;
    const existing = byInstallation.get(binding.installation_id);
    if (existing) existing.push(binding);
    else byInstallation.set(binding.installation_id, [binding]);
  }
  const results = [];
  for (const row of rows) {
    const visible = (byInstallation.get(row.id) ?? []).map((binding) => ({
      id: binding.id,
      instanceId: binding.instance_id,
      workspaceId: binding.workspace_id,
      enabled: binding.enabled,
      epoch: binding.epoch,
      label: binding.profile?.name ?? binding.employee_name,
    }));
    // The library belongs to the person, independently of a revoked binding.
    results.push({
      skill: PersonalSkillItemSchema.parse({
        id: row.id,
        name: row.name,
        description: row.definition.description,
        ...((row.card ?? row.definition.card)
          ? { card: row.card ?? row.definition.card }
          : {}),
        revision: row.revision,
        state: row.state,
        versionId: row.current_version_id,
        version: row.version,
        source: row.source,
        definitionChecksum: row.definition_checksum,
        ...(row.package_checksum
          ? {
              packageChecksum: row.package_checksum,
              resourceCount: row.resource_manifest.resources.length,
            }
          : {}),
        compatibility: 'instruction_format_checked',
        businessVerification: 'not_verified',
        bindings: visible,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
      }),
      version: {
        owned: row.version_owned === true,
        definition: row.definition as unknown,
        resourceManifest: row.resource_manifest as unknown,
      },
    });
  }
  return results;
}
