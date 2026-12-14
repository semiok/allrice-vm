import {
  EmployeeManifestSchema,
  type EmployeeInstance,
  type DshNativeSkillSnapshot,
} from '@allrice/contracts';
import type { ContentSql, ContentTx } from './employee-content-model.ts';
import { DataAccessError } from '../data.ts';
import {
  frozenPackageSkills,
  validateHistoricalFrozenSkill,
} from '../skill-bundles.ts';
import {
  freezeEmployeeBaseSkills,
  freezeEmployeeBaseSkillSets,
} from './employee-base-skills.ts';

/** A confirmation can select multiple owned employees. Resolve their release
 * packages, legacy bindings and shared platform catalog in bounded queries. */
export async function readCurrentEmployeeBaseSkillSets(
  tx: ContentTx,
  instances: readonly EmployeeInstance[],
) {
  if (!instances.length) return [];
  const versionIds = [
    ...new Set(instances.map(({ source }) => source.employeeVersionId)),
  ];
  const versions = new Map(
    (
      await tx`
    select id,organization_id,workspace_id,manifest,employee_id from allrice_employee_versions
    where id=any(${versionIds}::uuid[])`
    ).map((row) => [row.id as string, row]),
  );
  const targets = instances.map((instance) => {
    const row = versions.get(instance.source.employeeVersionId);
    if (
      !row ||
      row.organization_id !== instance.organizationId ||
      row.workspace_id !== instance.workspaceId
    )
      throw new DataAccessError('not_found');
    const manifest = EmployeeManifestSchema.parse(row.manifest);
    return {
      employeeId: row.employee_id as string,
      runtimePackage:
        manifest.schemaVersion === 2 ? manifest.runtimePackage : undefined,
    };
  });
  const legacyIds = [
    ...new Set(
      targets.flatMap(({ employeeId, runtimePackage }) =>
        runtimePackage ? [] : [employeeId],
      ),
    ),
  ];
  const legacy = new Map<string, DshNativeSkillSnapshot[]>();
  if (legacyIds.length) {
    const rows =
      await tx`select b.employee_id,s.* from allrice_employee_dsh_skill_bindings b
      join allrice_employees e on e.id=b.employee_id and e.organization_id=b.organization_id and e.workspace_id=b.workspace_id
      join allrice_dsh_skills s on s.id=b.skill_id and s.organization_id=b.organization_id and s.workspace_id=b.workspace_id
      where b.employee_id=any(${legacyIds}::uuid[]) and b.enabled and s.enabled
      order by b.employee_id,s.name,s.id`;
    for (const row of rows) {
      const skills = legacy.get(row.employee_id) ?? [];
      skills.push(legacySkill(row));
      legacy.set(row.employee_id, skills);
    }
  }
  return freezeEmployeeBaseSkillSets(
    tx,
    targets.map(({ employeeId, runtimePackage }) =>
      runtimePackage
        ? frozenPackageSkills(runtimePackage)
        : (legacy.get(employeeId) ?? []),
    ),
  );
}

function legacySkill(skill: Record<string, unknown>) {
  return validateHistoricalFrozenSkill({
    id: skill.id,
    name: skill.name,
    description: skill.description,
    content: skill.content,
    checksum: skill.checksum,
    invocation: {
      modelInvocable: skill.model_invocable,
      userInvocable: skill.user_invocable,
    },
    requiredToolRefs: skill.required_tool_refs,
    ...(skill.bundle ? { bundle: skill.bundle } : {}),
  });
}

/** Current instance publication + current platform catalog, with the same
 * legacy fallback as Run admission. Does not create or consult a Run, freeze
 * grants, or confer tool permissions. Caller first authorizes the instance. */
export async function readCurrentEmployeeBaseSkills(
  sql: ContentSql,
  instance: EmployeeInstance,
): Promise<Awaited<ReturnType<typeof readBaseInTransaction>>> {
  return 'begin' in sql
    ? sql.begin('isolation level repeatable read read only', (tx) =>
        readBaseInTransaction(tx, instance),
      )
    : readBaseInTransaction(sql, instance);
}

async function readBaseInTransaction(
  tx: ContentTx,
  instance: EmployeeInstance,
) {
  const [row] = await tx`
    select manifest,employee_id from allrice_employee_versions
    where id=${instance.source.employeeVersionId}
      and organization_id=${instance.organizationId}
      and workspace_id=${instance.workspaceId}`;
  if (!row) throw new DataAccessError('not_found');
  const manifest = EmployeeManifestSchema.parse(row.manifest);
  let original: DshNativeSkillSnapshot[];
  const versions = new Map<string, string>();
  if (manifest.schemaVersion === 2 && manifest.runtimePackage) {
    original = frozenPackageSkills(manifest.runtimePackage);
    for (const entry of manifest.runtimePackage.runtimeManifest.skillGovernance)
      versions.set(entry.id, entry.version);
  } else {
    const skills = await tx`
      select s.* from allrice_employee_dsh_skill_bindings b
      join allrice_dsh_skills s on s.id=b.skill_id
        and s.organization_id=b.organization_id and s.workspace_id=b.workspace_id
      where b.organization_id=${instance.organizationId}
        and b.workspace_id=${instance.workspaceId} and b.employee_id=${row.employee_id}
        and b.enabled and s.enabled order by s.name,s.id`;
    for (const skill of skills) versions.set(skill.id, skill.version);
    original = skills.map(legacySkill);
  }
  const current = await freezeEmployeeBaseSkills(original, tx);
  for (const entry of current.catalog?.skills ?? [])
    versions.set(entry.id, entry.version);
  return { ...current, versions };
}
