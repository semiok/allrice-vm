import {
  EmployeeModuleScopeSchema,
  PersonalSkillDefinitionSchema,
  PersonalSkillPinSchema,
  personalSkillLimits,
  RequestContextSchema,
  type PersonalSkillDefinition,
  type PersonalSkillPackage,
  type PersonalSkillPin,
  type RequestContext,
} from '@allrice/contracts';
import type { PendingQuery, Row, Sql, TransactionSql } from 'postgres';
import type { z } from 'zod';
import { DataAccessError } from '../data.ts';
import {
  personalSkillPinState,
  unavailable,
  validPackage,
} from '../employees/personal-skill-model.ts';
import { runtimePolicyDigest } from '../runtime-policy.ts';
import { skillBytesChecksum } from '../skill-bundles.ts';

export type PersonalSkillPackageRead = {
  pin: PersonalSkillPin;
  installationVersion: number;
  definition: PersonalSkillDefinition;
  bodyBytes: Uint8Array;
  bodyChecksum: string;
  /** Descriptors only: this read does not open the archive or its resources. */
  manifest: PersonalSkillPackage | null;
  employeeAuthored?: true;
};
type Host = {
  context: RequestContext;
  scope: z.infer<typeof EmployeeModuleScopeSchema>;
  /** Host-only closure bound to the same RC/target/scope. It must await the
   * owner's currentEmployeeBusiness call, including actual cancellation. */
  requireCurrent(signal: AbortSignal): Promise<void>;
};
/** Join actual SELECT/current promises. No driver transaction scope is started. */
async function joined<T>(
  signal: AbortSignal,
  work: (
    query: <Rows extends Row[]>(pending: PendingQuery<Rows>) => Promise<Rows>,
  ) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const failures: unknown[] = [];
  const query = async <Rows extends Row[]>(
    pending: PendingQuery<Rows>,
  ): Promise<Rows> => {
    const cancel = () => pending.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (signal.aborted) cancel();
      const result = await pending;
      signal.throwIfAborted();
      return result;
    } catch (error) {
      failures.push(error);
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  };
  try {
    const result = await work(query);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    if (!failures.includes(error)) failures.push(error);
    const errors = failures.filter(
      (item, index) =>
        failures.indexOf(item) === index &&
        (!signal.aborted || item !== signal.reason),
    );
    if (signal.aborted) errors.push(signal.reason);
    if (errors.length === 1) throw errors[0];
    throw new AggregateError(errors, 'personal_skill_package_read_failed', {
      cause: errors[0],
    });
  }
}

function assertPinState(
  row:
    | { definition_checksum: string; package_checksum: string | null }
    | undefined,
  pin: PersonalSkillPin,
) {
  if (
    !row ||
    row.definition_checksum !== pin.definitionChecksum ||
    (row.package_checksum ?? undefined) !== pin.packageChecksum
  )
    return unavailable();
}

type PackageVersionRow = {
  version: number;
  definition: unknown;
  definition_checksum: string;
  resource_manifest: unknown;
  package_checksum: string | null;
  source_kind: string;
};

function decodePackage(
  pin: PersonalSkillPin,
  row: PackageVersionRow,
): PersonalSkillPackageRead {
  assertPinState(row, pin);
  const definition = PersonalSkillDefinitionSchema.parse(row.definition);
  const bodyBytes = new TextEncoder().encode(definition.content);
  const bodyChecksum = skillBytesChecksum(bodyBytes);
  if (
    runtimePolicyDigest(definition) !== pin.definitionChecksum ||
    bodyChecksum !== definition.checksum
  )
    return unavailable();
  return {
    pin,
    installationVersion: row.version,
    definition,
    bodyBytes,
    bodyChecksum,
    manifest:
      validPackage(
        row.resource_manifest,
        row.package_checksum,
        row.definition_checksum,
      ) ?? null,
    ...(row.source_kind === 'employee_authored' && { employeeAuthored: true }),
  };
}

export type PersonalSkillCatalogVerification = Map<
  string,
  {
    rowRevision: string;
    definition: Omit<PersonalSkillDefinition, 'content'>;
    manifest: PersonalSkillPackage | null;
  }
>;

/** Select only current scoped bindings. Verify each immutable version once
 * before offering it, and re-verify the complete bytes on named body reads. */
export function readCurrentPersonalSkillCatalog(
  tx: TransactionSql,
  scope: {
    organizationId: string;
    workspaceId: string;
    personId: string;
    employeeInstanceId: string;
  },
  signal: AbortSignal,
  name?: string,
  verified?: PersonalSkillCatalogVerification,
) {
  return joined(signal, async (query) => {
    const cached = new Map(verified);
    const known = [...cached].map(([id, entry]) => ({
      id,
      revision: entry.rowRevision,
    }));
    const rows = await query(tx<
      (PackageVersionRow & {
        binding_id: string;
        installation_id: string;
        epoch: number;
        version_id: string;
        row_revision: string;
        installation_name: string;
      })[]
    >`select b.id binding_id,b.installation_id,b.epoch,v.id version_id,v.version,
        v.xmin::text row_revision,i.name installation_name,
        case when ${name === undefined} and exists (
          select 1 from jsonb_to_recordset(${tx.json(known)}::jsonb) as verified(id uuid,revision text)
          where verified.id=v.id and verified.revision=v.xmin::text
        ) then null else v.definition end as definition,
        v.definition_checksum,v.resource_manifest,v.package_checksum,v.source->>'kind' source_kind
      from allrice_personal_skill_bindings b
      join allrice_personal_skill_installations i on i.id=b.installation_id and i.state='installed'
        and i.organization_id=b.organization_id and i.owner_id=b.owner_id
      join allrice_personal_skill_versions v on v.id=i.current_version_id and v.installation_id=i.id
        and v.organization_id=i.organization_id and v.owner_id=i.owner_id
      where b.organization_id=${scope.organizationId} and b.workspace_id=${scope.workspaceId}
        and b.owner_id=${scope.personId} and b.instance_id=${scope.employeeInstanceId} and b.enabled
        ${name === undefined ? tx`` : tx`and i.name=${name}`}
      order by b.id limit ${personalSkillLimits.enabledPerInstance + 1}`);
    if (rows.length > personalSkillLimits.enabledPerInstance)
      return unavailable();
    const observations: PersonalSkillCatalogVerification = new Map();
    const entries = rows.map((row) => {
      const pin = PersonalSkillPinSchema.parse({
        organizationId: scope.organizationId,
        ownerId: scope.personId,
        instanceId: scope.employeeInstanceId,
        installationId: row.installation_id,
        versionId: row.version_id,
        bindingId: row.binding_id,
        bindingEpoch: row.epoch,
        definitionChecksum: row.definition_checksum,
        ...(row.package_checksum !== null && {
          packageChecksum: row.package_checksum,
        }),
      });
      let observation = cached.get(row.version_id);
      let content: string | undefined;
      if (row.definition !== null) {
        const decoded = decodePackage(pin, row);
        const { content: body, ...definition } = decoded.definition;
        if (name !== undefined) content = body;
        observation = {
          definition,
          rowRevision: row.row_revision,
          manifest: decoded.manifest,
        };
      }
      if (
        !observation ||
        observation.rowRevision !== row.row_revision ||
        observation.definition.name !== row.installation_name
      )
        return unavailable();
      observations.set(row.version_id, observation);
      return {
        pin,
        definition: observation.definition,
        manifest: observation.manifest,
        employeeAuthored: row.source_kind === 'employee_authored',
        content,
      };
    });
    if (verified && name === undefined) {
      verified.clear();
      for (const [id, observation] of observations)
        verified.set(id, observation);
    }
    return entries;
  });
}

/** Concrete owner storage source, not a production identity/provider mount.
 * The host supplies current authority; parsing context/pins grants no rights.
 * Caller retains its SQL client. This factory opens no background resources. */
export function createPostgresPersonalSkillPackageSource(db: Sql, host: Host) {
  const scope = EmployeeModuleScopeSchema.parse(host.scope);
  const originalContext = RequestContextSchema.parse(host.context);
  const requireCurrent = host.requireCurrent;
  const context = { ...originalContext, workspaceId: scope.workspaceId };
  return {
    /** First-statement selectors, not a transferable grant or a globally fresh
     * catalog. Exact reads still recheck authority and each binding. */
    async listPackagePins(signal: AbortSignal): Promise<PersonalSkillPin[]> {
      return joined(signal, async (query) => {
        if (context.actor.type !== 'user')
          throw new DataAccessError('authentication_required');
        if (
          originalContext.workspaceId !== null &&
          originalContext.workspaceId.toLowerCase() !== scope.workspaceId
        )
          throw new DataAccessError('authorization_denied');
        if (typeof requireCurrent !== 'function') return unavailable();
        await requireCurrent(signal);
        signal.throwIfAborted();
        const rows = await query(db<
          {
            binding_id: string;
            installation_id: string;
            epoch: number;
            version_id: string;
            definition_checksum: string;
            package_checksum: string | null;
          }[]
        >`select b.id binding_id,b.installation_id,b.epoch,v.id version_id,
            v.definition_checksum,v.package_checksum
          from allrice_personal_skill_bindings b
          join allrice_personal_skill_installations i on i.id=b.installation_id and i.state='installed'
            and i.organization_id=b.organization_id and i.owner_id=b.owner_id
          join allrice_personal_skill_versions v on v.id=i.current_version_id and v.installation_id=i.id
          where b.organization_id=${context.organizationId} and b.workspace_id=${context.workspaceId}
            and b.owner_id=${context.actor.id} and b.instance_id=${scope.instanceId} and b.enabled
            and v.organization_id=${context.organizationId} and v.owner_id=${context.actor.id}
          order by b.id`);
        const pins = rows.map((row) =>
          PersonalSkillPinSchema.parse({
            organizationId: context.organizationId,
            ownerId: context.actor.id,
            instanceId: scope.instanceId,
            installationId: row.installation_id,
            versionId: row.version_id,
            bindingId: row.binding_id,
            bindingEpoch: row.epoch,
            definitionChecksum: row.definition_checksum,
            ...(row.package_checksum === null
              ? {}
              : { packageChecksum: row.package_checksum }),
          }),
        );
        await requireCurrent(signal);
        signal.throwIfAborted();
        for (const pin of pins) {
          const [binding] = await query(
            personalSkillPinState(context, pin, db),
          );
          assertPinState(binding, pin);
        }
        return pins;
      });
    },
    async readPackage(
      input: unknown,
      signal: AbortSignal,
    ): Promise<PersonalSkillPackageRead> {
      return joined(signal, async (query) => {
        const pin = PersonalSkillPinSchema.parse(input);
        if (context.actor.type !== 'user')
          throw new DataAccessError('authentication_required');
        if (
          originalContext.workspaceId !== null &&
          originalContext.workspaceId.toLowerCase() !== scope.workspaceId
        )
          throw new DataAccessError('authorization_denied');
        if (
          pin.organizationId.toLowerCase() !==
            context.organizationId.toLowerCase() ||
          pin.ownerId.toLowerCase() !== context.actor.id.toLowerCase() ||
          pin.instanceId.toLowerCase() !== scope.instanceId ||
          typeof requireCurrent !== 'function'
        )
          return unavailable();
        await requireCurrent(signal);
        signal.throwIfAborted();
        // Binding eligibility and exact body share one statement snapshot.
        // Retain the compact guard predicates and the prior body owner scope.
        const [version] = await query(db<
          PackageVersionRow[]
        >`select v.version,v.definition,v.definition_checksum,v.resource_manifest,v.package_checksum,
            v.source->>'kind' source_kind
          from allrice_personal_skill_bindings b
          join allrice_personal_skill_installations i on i.id=b.installation_id and i.state='installed'
          join allrice_personal_skill_versions v on v.installation_id=i.id and v.id=${pin.versionId}
          where b.id=${pin.bindingId} and b.instance_id=${pin.instanceId} and b.installation_id=${pin.installationId}
            and b.organization_id=${context.organizationId} and b.workspace_id=${context.workspaceId} and b.owner_id=${context.actor.id}
            and b.enabled and b.epoch=${pin.bindingEpoch}
            and v.organization_id=${context.organizationId} and v.owner_id=${context.actor.id}
            and v.installation_id=${pin.installationId}`);
        if (!version) return unavailable();
        const prepared = decodePackage(pin, version);
        signal.throwIfAborted();
        await requireCurrent(signal);
        signal.throwIfAborted();
        // A separate statement sees revocation during current IO, without a
        // private begin()/rollback scope that can outlive its returned promise.
        const [binding] = await query(personalSkillPinState(context, pin, db));
        assertPinState(binding, pin);
        return prepared;
      });
    },
  };
}
