import {
  EmployeeSkillCatalogSchema,
  PersonalSkillDefinitionSchema,
  UuidSchema,
  type ContentPrincipal,
  type EmployeeInstance,
  type RequestContext,
} from '@allrice/contracts';
import { getDatabase } from '../core/client.ts';
import {
  readContentPrincipal,
  withContentPrincipalReadSnapshot,
} from '../content-maintenance.ts';
import { DataAccessError } from '../data.ts';
import { runtimePolicyDigest } from '../runtime-policy.ts';
import {
  hiddenSystemSkillNames,
  platformSkillDisplayName,
} from '../platform-content/skill-display.ts';
import { getEmployeeInstance } from './employee-instances.ts';
import { readCurrentEmployeeBaseSkills } from './employee-current-skills.ts';
import type { ContentTx } from './employee-content-model.ts';
import {
  PersonalSkillError,
  readPersonalSkillInventory,
  validPackage,
} from './personal-skill-model.ts';
import { prepareOfficialVocationalSkillShelf } from './vocational-skill-state.ts';

async function readCatalogScope(
  context: RequestContext,
  instanceId: string,
  tx: ContentTx,
) {
  const principal = await readContentPrincipal(context, tx);
  if (!principal) throw new DataAccessError('authorization_denied');
  const instance = await getEmployeeInstance(context, instanceId, tx);
  return { principal, instance };
}

/** A current display projection, never a grant or a stored Run snapshot.
 * Read-only isolation keeps every row in one view without blocking writers. */
export async function getEmployeeSkillCatalog(
  context: RequestContext,
  instanceIdInput: string,
) {
  const instanceId = UuidSchema.parse(instanceIdInput);
  if (!context.sessionId || context.actor.type !== 'user')
    throw new DataAccessError('authentication_required');
  return getDatabase().begin(
    'isolation level repeatable read read only',
    async (tx) => {
      const { principal, instance } = await readCatalogScope(
        context,
        instanceId,
        tx,
      );
      const inventory = await readPersonalSkillInventory(context, tx, {
        currentInstanceId: instance.id,
        onlyCurrent: true,
      });
      return projectEmployeeCatalog(tx, instance, principal, inventory);
    },
  );
}

export async function getVocationalSkillPanelCatalog(
  context: RequestContext,
  instanceIdInput: string,
  registeredTools: ReadonlySet<string>,
  signal: AbortSignal,
) {
  const instanceId = UuidSchema.parse(instanceIdInput);
  if (!context.sessionId || context.actor.type !== 'user')
    throw new DataAccessError('authentication_required');
  const readOfficial = await prepareOfficialVocationalSkillShelf(
    registeredTools,
    signal,
  );
  return getDatabase().begin(
    'isolation level repeatable read read only',
    (tx) =>
      // Share the login-checked principal only in this snapshot. The HTTP
      // caller independently rechecks the current Cookie and login at delivery.
      withContentPrincipalReadSnapshot(tx, context, async () => {
        const { principal, instance } = await readCatalogScope(
          context,
          instanceId,
          tx,
        );
        const inventory = await readPersonalSkillInventory(context, tx, {
          currentInstanceId: instance.id,
        });
        const employee = await projectEmployeeCatalog(
          tx,
          instance,
          principal,
          inventory,
        );
        const official = await readOfficial(context, tx);
        signal.throwIfAborted();
        return {
          employee,
          library: inventory.map(({ skill }) => skill),
          official,
        };
      }),
  );
}

async function projectEmployeeCatalog(
  tx: ContentTx,
  instance: EmployeeInstance,
  principal: ContentPrincipal,
  inventory: Awaited<ReturnType<typeof readPersonalSkillInventory>>,
) {
  const base = await readCurrentEmployeeBaseSkills(tx, instance);
  const names = new Set(base.nativeSkills.map((skill) => skill.name));
  const personalSkills = [];
  for (const { skill, version } of inventory) {
    const binding = skill.bindings.find(
      (item) => item.instanceId === instance.id && item.enabled,
    );
    if (skill.state !== 'installed' || !binding) continue;
    if (names.has(skill.name)) throw new PersonalSkillError('name_conflict');
    names.add(skill.name);
    if (!version.owned) throw new PersonalSkillError('unavailable');
    const definition = PersonalSkillDefinitionSchema.parse(version.definition);
    if (
      definition.name !== skill.name ||
      runtimePolicyDigest(definition) !== skill.definitionChecksum
    )
      throw new PersonalSkillError('unavailable');
    validPackage(
      version.resourceManifest,
      skill.packageChecksum ?? null,
      skill.definitionChecksum,
    );
    personalSkills.push({
      kind: 'personal' as const,
      name: skill.name,
      displayName: authorString(definition.metadata?.displayName) ?? skill.name,
      description: definition.description,
      version: authorString(definition.metadata?.version),
      installationVersion: skill.version,
      installationId: skill.id,
      versionId: skill.versionId,
      revision: skill.revision,
      binding,
      source: skill.source,
      canUninstall: principal.writable,
      definitionChecksum: skill.definitionChecksum,
      ...(skill.packageChecksum
        ? {
            packageChecksum: skill.packageChecksum,
            resourceCount: skill.resourceCount,
          }
        : {}),
    });
  }
  return EmployeeSkillCatalogSchema.parse({
    instanceId: instance.id,
    canInstall: principal.writable,
    platformSkills: base.nativeSkills
      .filter((skill) => !hiddenSystemSkillNames.has(skill.name))
      .map((skill) => ({
        kind: 'platform' as const,
        id: skill.id,
        name: skill.name,
        displayName: platformSkillDisplayName(skill),
        description: skill.description,
        version: base.versions.get(skill.id) ?? null,
        checksum: skill.checksum,
        canUninstall: false as const,
      })),
    personalSkills: personalSkills.sort((left, right) =>
      left.name.localeCompare(right.name),
    ),
  });
}

function authorString(value: unknown) {
  return typeof value === 'string' && value.trim() ? value : null;
}
