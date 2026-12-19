import { posix } from 'node:path';
import { z } from 'zod';
import type postgres from 'postgres';
import {
  allRiceToolManifest,
  DSH_INSTALLED_DISTRIBUTION,
  EmployeeDefinitionSchema,
  EmployeeExecutionSnapshotSchema,
  NATIVE_JOURNAL_CONTRACT,
  retiredMemoryToolNames,
  UuidSchema,
  type EmployeeDefinition,
  type EmployeeRuntimePackage,
} from '@allrice/contracts';
import { employeeManifestChecksum } from '../employees/employee-config.ts';
import {
  runtimePackageChecksum,
  verifiedRuntimePackageChecksum,
  employeePersonaManifestMaterial,
  readEmployeePersonaAdmissionPreparation,
} from '../platform-employees/runtime-package.ts';
import { frozenPackageSkills } from '../skill-bundles.ts';

export const newNativeGeneration = DSH_INSTALLED_DISTRIBUTION.generation;
export const employeeExecutionSourceFamily =
  'allrice_declarative_employee_v1' as const;
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const DshDistributionGenerationSchema = z
  .string()
  .max(240)
  .regex(/^dsh-\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?-[a-f0-9]{7}$/);

export function nativeSessionStorageNamespace(
  root: string,
  scope: {
    organizationId: string;
    workspaceId: string;
    ownerId: string;
    storageContextKey: string;
  },
) {
  return posix.resolve(
    root,
    scope.organizationId,
    scope.workspaceId,
    scope.ownerId,
    scope.storageContextKey,
    'sessions',
  );
}

const continuationReviewSchema = z.strictObject({
  birthGeneration: DshDistributionGenerationSchema,
  runtimeGeneration: DshDistributionGenerationSchema,
  profileId: z.enum(['restricted', 'technical', 'account']),
  birthJournalContract: z.number().int().positive(),
  journalContract: z.number().int().positive(),
  replayEvidence: digest,
});
type ContinuationReview = z.infer<typeof continuationReviewSchema>;
const installed =
  DSH_INSTALLED_DISTRIBUTION as typeof DSH_INSTALLED_DISTRIBUTION & {
    nativeSessionCompatibility?: unknown;
  };
// The distribution generator copies the entire installed record into the
// build. Cross-generation edges are added there after replay review. A release
// with no such evidence has only same-generation compatibility.
const reviewedContinuations = z
  .array(continuationReviewSchema)
  .parse(installed.nativeSessionCompatibility ?? []);

export function checkDshGenerationCompatibility(
  input: {
    birthGeneration: string | null | undefined;
    runtimeGeneration: string;
    profileId: ContinuationReview['profileId'];
    journalContract?: number;
    journalReadsFrom?: number;
  },
  reviews: readonly ContinuationReview[] = reviewedContinuations,
) {
  const { birthGeneration, runtimeGeneration, profileId } = input;
  if (!DshDistributionGenerationSchema.safeParse(birthGeneration).success)
    return 'missing_birth_generation';
  if (birthGeneration === runtimeGeneration) return 'compatible';
  const journalContract =
    input.journalContract ?? NATIVE_JOURNAL_CONTRACT.current;
  const journalReadsFrom =
    input.journalReadsFrom ?? NATIVE_JOURNAL_CONTRACT.readsFrom;
  return reviews.some(
    (review) =>
      review.birthGeneration === birthGeneration &&
      review.runtimeGeneration === runtimeGeneration &&
      review.profileId === profileId &&
      review.journalContract === journalContract &&
      review.birthJournalContract >= journalReadsFrom &&
      // Existing Worker startup raises 0218's high water before admitting any
      // writer. A cross-generation replay must prove a strictly newer fence.
      review.birthJournalContract < journalContract,
  )
    ? 'compatible'
    : 'unreviewed_generation_transition';
}

export function installedDshContinues(
  birthGeneration: string | null | undefined,
  profileId: ContinuationReview['profileId'],
) {
  return (
    checkDshGenerationCompatibility({
      birthGeneration,
      runtimeGeneration: newNativeGeneration,
      profileId,
    }) === 'compatible'
  );
}

export function installedDshCompatibleBirths(
  profileId: ContinuationReview['profileId'],
) {
  return [
    ...new Set([
      newNativeGeneration,
      ...reviewedContinuations
        .map(({ birthGeneration }) => birthGeneration)
        .filter((birthGeneration) =>
          installedDshContinues(birthGeneration, profileId),
        ),
    ]),
  ];
}

/** Carry forward the historical 0235 cases and use the installed review matrix
 * for the current generation. The caller still owns admission and grants. */
export function nativeSessionVersionCompatible(
  sql: postgres.ISql,
  origin: postgres.PendingQuery<postgres.Row[]>,
  manifest: postgres.PendingQuery<postgres.Row[]>,
) {
  const compatibleBirths = sql.array(
    installedDshCompatibleBirths('restricted'),
  );
  return sql`
    (allrice_native_session_version_compatible(${origin}, ${manifest}) or coalesce(
      (${origin})->>'schemaVersion' = '2'
      and (${origin})->>'contextKind' = 'chat'
      and (${origin})#>>'{sourcePolicy,family}' = ${employeeExecutionSourceFamily}
      and (${origin})->>'distributionGeneration' = any(${compatibleBirths}::text[])
      and (${manifest})->>'schemaVersion' = '2'
      and (${manifest})#>>'{runtimePolicy,harness}' = 'dsh'
      and (
        (${manifest})->'runtimePackage' = 'null'::jsonb or (
          (${manifest})#>>'{runtimePackage,schemaVersion}' in ('1','2','3')
          and (${manifest})#>>'{runtimePackage,runtimeManifest,distributionGeneration}' = ${newNativeGeneration}
        )
      ), false
    ))`;
}

import { nativeRootDigest } from './native-identity-digest.ts';
export { nativeRootDigest } from './native-identity-digest.ts';
export const CurrentEmployeeExecutionTupleSchema = z
  .object({
    artifactId: digest,
    generation: DshDistributionGenerationSchema,
    profileId: z.literal('restricted'),
  })
  .strict();
export type CurrentEmployeeExecutionTuple = z.infer<
  typeof CurrentEmployeeExecutionTupleSchema
>;
const sourceBase = z
  .object({
    employeeVersionId: UuidSchema,
    configChecksum: digest,
    manifestDigest: digest,
    manifestSchema: z.literal(2),
    // Original declared capabilities, skills and resource identities. Actual
    // per-Run grants remain in the separately signed execution snapshot.
    capabilitySnapshotDigest: digest,
  })
  .strict();
export const EmployeeExecutionSourceSchema = z
  .union([
    sourceBase
      .extend({
        packageSchema: z.null(),
        packageChecksum: z.null(),
        declaredGeneration: z.null(),
      })
      .strict(),
    sourceBase
      .extend({
        packageSchema: z.union([z.literal(1), z.literal(2), z.literal(3)]),
        packageChecksum: digest,
        declaredGeneration: DshDistributionGenerationSchema,
      })
      .strict(),
  ])
  .superRefine((source, context) => {
    if (
      source.packageSchema !== null &&
      source.configChecksum !== source.packageChecksum
    )
      context.addIssue({
        code: 'custom',
        message: 'CURRENT_EXECUTION_SOURCE_CHECKSUM_MISMATCH',
      });
  });
export type EmployeeExecutionSource = z.infer<
  typeof EmployeeExecutionSourceSchema
>;
const sourceVariant = z.enum([
  'definition_only',
  'current_published_package_v1',
  'current_published_package_v2',
  'current_published_package_v3',
]);
export type EmployeeExecutionSourceVariant = z.infer<typeof sourceVariant>;

function variantFor(
  source: EmployeeExecutionSource,
): EmployeeExecutionSourceVariant {
  if (source.packageSchema === null) return 'definition_only';
  switch (source.packageSchema) {
    case 1:
      return 'current_published_package_v1';
    case 2:
      return 'current_published_package_v2';
    case 3:
      return 'current_published_package_v3';
  }
}
function sourcePolicyDigest(
  variant: EmployeeExecutionSourceVariant,
  declaredGeneration: string | null,
  birthGeneration: string,
) {
  // Policy identity only; no Run, lease, mutable catalog or business checksum.
  return nativeRootDigest({
    family: employeeExecutionSourceFamily,
    variant,
    manifestSchema: 2,
    packageSchema:
      variant === 'definition_only'
        ? null
        : variant === 'current_published_package_v1'
          ? 1
          : variant === 'current_published_package_v2'
            ? 2
            : 3,
    declaredGeneration,
    executionGeneration: birthGeneration,
    profileId: 'restricted',
    validation: 'original-checksums-known-tools-reviewed-frozen-bundles-v1',
  });
}
const sourcePolicySchema = z
  .object({
    family: z.literal(employeeExecutionSourceFamily),
    variant: sourceVariant,
    digest,
  })
  .strict();
export const EmployeeExecutionSourcePolicySchema =
  sourcePolicySchema.superRefine((policy, context) => {
    if (
      policy.digest !==
      sourcePolicyDigest(
        policy.variant,
        policy.variant === 'definition_only' ? null : newNativeGeneration,
        newNativeGeneration,
      )
    )
      context.addIssue({
        code: 'custom',
        message: 'CURRENT_EXECUTION_SOURCE_POLICY_INVALID',
      });
  });
export type EmployeeExecutionSourcePolicy = z.infer<
  typeof EmployeeExecutionSourcePolicySchema
>;
function policyFor(
  source: EmployeeExecutionSource,
  birthGeneration: string,
): EmployeeExecutionSourcePolicy {
  const variant = variantFor(source);
  return {
    family: employeeExecutionSourceFamily,
    variant,
    digest: sourcePolicyDigest(
      variant,
      source.declaredGeneration,
      birthGeneration,
    ),
  };
}
function need(condition: unknown, code: string): asserts condition {
  if (!condition) throw Error(code);
}
function sorted(values: readonly string[]) {
  return [...values].sort();
}
const equal = (left: unknown, right: unknown) =>
  nativeRootDigest(left) === nativeRootDigest(right);
const knownTools = new Set(
  allRiceToolManifest.map((tool) => tool.canonicalName as string),
);
/** Original signed declarations survive tool retirement. Verify their original
 * bytes below; only these two known A2 names may be inert historical metadata.
 * Unknown names still fail. Run authority is checked separately, never aliased. */
function assertDeclaredTools(tools: readonly string[]) {
  need(
    new Set(tools).size === tools.length &&
      tools.every(
        (name) =>
          knownTools.has(name) ||
          retiredMemoryToolNames.some((retired) => retired === name),
      ),
    'CURRENT_EXECUTION_SOURCE_TOOL_INVALID',
  );
}

/** Validate an original declarative package, not a Run's actual authority.
 * Shared by tenant-chat and platform-test source schemas. Callers parse their
 * own immutable source schema first; no synthetic manifest or re-publication. */
export function validateCurrentDeclarativeRuntimePackage(input: {
  runtimePackage: EmployeeRuntimePackage;
  expectedChecksum: string;
  declaration: {
    provider: string;
    model: string;
    toolNames: readonly string[];
    deniedCapabilities: readonly string[];
  };
}): ReturnType<typeof frozenPackageSkills> {
  const pkg = input.runtimePackage;
  need(
    pkg.schemaVersion === 1 ||
      pkg.schemaVersion === 2 ||
      pkg.schemaVersion === 3,
    'CURRENT_EXECUTION_SOURCE_PACKAGE_SCHEMA_UNSUPPORTED',
  );
  need(
    checkDshGenerationCompatibility({
      birthGeneration: pkg.runtimeManifest.distributionGeneration,
      runtimeGeneration: newNativeGeneration,
      profileId: 'restricted',
    }) === 'compatible',
    'CURRENT_EXECUTION_SOURCE_GENERATION_UNSUPPORTED',
  );
  need(
    verifiedRuntimePackageChecksum(pkg) === pkg.checksum &&
      input.expectedChecksum === pkg.checksum,
    'CURRENT_EXECUTION_SOURCE_CHECKSUM_MISMATCH',
  );
  // These existing validators include bundle/resource checksums, paths,
  // runtime/image dependencies and exact immutable governance provenance.
  const skills = frozenPackageSkills(pkg);
  const published = pkg.runtimeManifest;
  assertDeclaredTools(published.toolNames);
  need(
    published.provider === input.declaration.provider &&
      published.model === input.declaration.model &&
      equal(sorted(published.toolNames), sorted(input.declaration.toolNames)) &&
      equal(
        sorted(published.deniedCapabilities),
        sorted(input.declaration.deniedCapabilities),
      ),
    'CURRENT_EXECUTION_SOURCE_DECLARATION_MISMATCH',
  );
  need(
    new Set(skills.map((skill) => skill.id)).size === skills.length &&
      new Set(skills.map((skill) => skill.name)).size === skills.length &&
      published.skillGovernance.length === skills.length &&
      new Set(published.skillGovernance.map((item) => item.id)).size ===
        skills.length,
    'CURRENT_EXECUTION_SOURCE_GOVERNANCE_INVALID',
  );
  for (const skill of skills) {
    assertDeclaredTools(skill.requiredToolRefs);
    need(
      published.skillGovernance.find((item) => item.id === skill.id)?.name ===
        skill.name,
      'CURRENT_EXECUTION_SOURCE_GOVERNANCE_INVALID',
    );
  }
  // Reuse the package checksum algorithm with the original generation. This
  // is the capability payload emitted by buildEmployeeRuntimePackage.
  need(
    pkg.capabilityFingerprint ===
      runtimePackageChecksum({
        distributionGeneration: published.distributionGeneration,
        provider: published.provider,
        model: published.model,
        tools: sorted(published.toolNames),
        skills: skills.map((skill) => ({
          name: skill.name,
          checksum: skill.checksum,
          requiredToolRefs: sorted(skill.requiredToolRefs),
          ...(skill.bundle ? { bundleChecksum: skill.bundle.checksum } : {}),
        })),
        deniedCapabilities: sorted(published.deniedCapabilities),
      }),
    'CURRENT_EXECUTION_SOURCE_CAPABILITY_FINGERPRINT_MISMATCH',
  );
  return skills;
}

export type EmployeeExecutionSourceInput = {
  employeeVersionId: string;
  configChecksum: string;
  /** Immutable version's original JSON. Never derive this from the latest assignment. */
  manifest: unknown;
};
export function validateEmployeeExecutionSource(
  input: EmployeeExecutionSourceInput,
  transaction?: postgres.TransactionSql,
  birthGeneration: string = newNativeGeneration,
): {
  source: EmployeeExecutionSource;
  sourcePolicy: EmployeeExecutionSourcePolicy;
} {
  const employeeVersionId = UuidSchema.parse(input.employeeVersionId);
  const configChecksum = digest.parse(input.configChecksum);
  const manifest = EmployeeDefinitionSchema.parse(input.manifest);
  need(
    manifest.runtimePolicy.harness === 'dsh' &&
      ['codex', 'dsh'].includes(manifest.provider.provider),
    'CURRENT_EXECUTION_SOURCE_HARNESS_INVALID',
  );
  assertDeclaredTools(manifest.capabilityBindings.toolNames);
  const pkg = manifest.runtimePackage;
  if (pkg !== null) {
    validateCurrentDeclarativeRuntimePackage({
      runtimePackage: pkg,
      expectedChecksum: configChecksum,
      declaration: {
        provider: manifest.runtimePolicy.provider,
        model: manifest.runtimePolicy.model,
        toolNames: manifest.capabilityBindings.toolNames,
        deniedCapabilities: manifest.securityPolicy.deniedCapabilities,
      },
    });
  } else {
    need(
      employeeManifestChecksum(manifest) === configChecksum,
      'CURRENT_EXECUTION_SOURCE_CHECKSUM_MISMATCH',
    );
  }
  // Source-complete schema 3 and new definition-only manifests must prove the
  // clean projection; historical 1/2/null without materials keep their contract.
  const preparation =
    transaction && readEmployeePersonaAdmissionPreparation(transaction);
  if (preparation) preparation.assertProjection(input);
  else employeePersonaManifestMaterial(manifest);
  const source = employeeExecutionSourceIdentity(
    { ...input, employeeVersionId, configChecksum },
    manifest,
  );
  return { source, sourcePolicy: policyFor(source, birthGeneration) };
}

/** Identity is catalog-independent. Birth records attest the source that was
 * validated at issuance; only a new Run may grant current executable tools. */
function employeeExecutionSourceIdentity(
  input: EmployeeExecutionSourceInput,
  manifest: EmployeeDefinition,
): EmployeeExecutionSource {
  const pkg = manifest.runtimePackage;
  return EmployeeExecutionSourceSchema.parse({
    employeeVersionId: input.employeeVersionId,
    configChecksum: input.configChecksum,
    manifestDigest: nativeRootDigest(input.manifest),
    manifestSchema: 2,
    packageSchema: pkg?.schemaVersion ?? null,
    packageChecksum: pkg?.checksum ?? null,
    declaredGeneration: pkg?.runtimeManifest.distributionGeneration ?? null,
    capabilitySnapshotDigest: nativeRootDigest({
      capabilities: manifest.capabilities,
      bindings: manifest.capabilityBindings,
      securityPolicy: manifest.securityPolicy,
      skills: pkg?.skills ?? [],
    }),
  });
}

const ownerScope = z
  .object({
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    ownerId: UuidSchema,
  })
  .strict();
export const CurrentEmployeeChatOriginSchema = z
  .object({
    schemaVersion: z.literal(2),
    contextKind: z.literal('chat'),
    contextId: UuidSchema,
    rootSeed: UuidSchema,
    distributionGeneration: DshDistributionGenerationSchema,
    profileId: z.literal('restricted'),
    artifactId: digest,
    scope: ownerScope,
    birthSource: EmployeeExecutionSourceSchema,
    sourcePolicy: sourcePolicySchema,
  })
  .strict()
  .superRefine((origin, context) => {
    if (
      origin.rootSeed !== origin.contextId ||
      !equal(
        origin.sourcePolicy,
        policyFor(origin.birthSource, origin.distributionGeneration),
      )
    )
      context.addIssue({
        code: 'custom',
        message: 'CURRENT_EMPLOYEE_ORIGIN_INVALID',
      });
  });
export type CurrentEmployeeChatOrigin = z.infer<
  typeof CurrentEmployeeChatOriginSchema
>;
/** New births record this release's seal as provenance (MET-221); Web and
 * Worker read the same deployment value. */
export function readApprovedCurrentEmployeeExecution(): CurrentEmployeeExecutionTuple {
  const artifactId = digest.parse(process.env.ALLRICE_DSH_NATIVE_ARTIFACT_ID);
  return {
    artifactId,
    generation: newNativeGeneration,
    profileId: 'restricted',
  };
}
export type CurrentEmployeeChatOriginInput = z.infer<typeof ownerScope> & {
  sessionId: string;
  source: EmployeeExecutionSourceInput;
};
/** Only on the first chat INSERT. It never upgrades an existing NULL/v1 row. */
export function newCurrentEmployeeChatOrigin(
  input: CurrentEmployeeChatOriginInput,
  transaction?: postgres.TransactionSql,
): CurrentEmployeeChatOrigin {
  const scope = ownerScope.parse({
    organizationId: input.organizationId,
    workspaceId: input.workspaceId,
    ownerId: input.ownerId,
  });
  const sessionId = UuidSchema.parse(input.sessionId);
  const { source, sourcePolicy } = validateEmployeeExecutionSource(
    input.source,
    transaction,
  );
  const execution = readApprovedCurrentEmployeeExecution();
  return CurrentEmployeeChatOriginSchema.parse({
    schemaVersion: 2,
    contextKind: 'chat',
    contextId: sessionId,
    rootSeed: sessionId,
    distributionGeneration: execution.generation,
    profileId: execution.profileId,
    artifactId: execution.artifactId,
    scope,
    birthSource: source,
    sourcePolicy,
  });
}
/** Validate immutable birth metadata, not the assignment's current version. */
export function assertCurrentEmployeeChatOrigin(
  value: unknown,
  input: CurrentEmployeeChatOriginInput,
): CurrentEmployeeChatOrigin {
  const origin = CurrentEmployeeChatOriginSchema.parse(value);
  const manifest = EmployeeDefinitionSchema.parse(input.source.manifest);
  const source = employeeExecutionSourceIdentity(input.source, manifest);
  // Recheck the exact immutable bytes and original checksum, never today's
  // executable catalog. Retired tools/Skills here are provenance, not grants.
  need(
    (manifest.runtimePackage
      ? verifiedRuntimePackageChecksum(manifest.runtimePackage)
      : employeeManifestChecksum(manifest)) === source.configChecksum,
    'CURRENT_EXECUTION_SOURCE_CHECKSUM_MISMATCH',
  );
  need(
    origin.contextId === UuidSchema.parse(input.sessionId) &&
      equal(
        origin.scope,
        ownerScope.parse({
          organizationId: input.organizationId,
          workspaceId: input.workspaceId,
          ownerId: input.ownerId,
        }),
      ) &&
      equal(origin.birthSource, source) &&
      equal(
        origin.sourcePolicy,
        policyFor(source, origin.distributionGeneration),
      ),
    'CURRENT_EMPLOYEE_ORIGIN_SOURCE_MISMATCH',
  );
  return origin;
}

const runScope = ownerScope
  .extend({ sessionId: UuidSchema, runId: UuidSchema })
  .strict();
export type EmployeeRunExecutionScope = z.infer<typeof runScope>;
export const EmployeeRunExecutionBindingSchema = z
  .object({
    schemaVersion: z.literal(1),
    kind: z.literal('current_employee_execution'),
    scope: runScope,
    originDigest: digest,
    source: EmployeeExecutionSourceSchema,
    execution: CurrentEmployeeExecutionTupleSchema,
    sourcePolicy: sourcePolicySchema,
    executionSnapshotDigest: digest,
    digest,
  })
  .strict()
  .superRefine((binding, context) => {
    const { digest: expected, ...payload } = binding;
    if (
      nativeRootDigest(payload) !== expected ||
      !equal(
        binding.sourcePolicy,
        policyFor(binding.source, binding.execution.generation),
      )
    )
      context.addIssue({
        code: 'custom',
        message: 'CURRENT_EMPLOYEE_EXECUTION_BINDING_INVALID',
      });
  });
export type EmployeeRunExecutionBinding = z.infer<
  typeof EmployeeRunExecutionBindingSchema
>;
export type EmployeeRunExecutionBindingInput = {
  origin: unknown;
  scope: EmployeeRunExecutionScope;
  source: EmployeeExecutionSourceInput;
  executionSnapshot: unknown;
};
/** Freeze once inside admission, alongside the unchanged execution_snapshot. */
export function freezeEmployeeRunExecutionBinding(
  input: EmployeeRunExecutionBindingInput,
  transaction?: postgres.TransactionSql,
): EmployeeRunExecutionBinding {
  const scope = runScope.parse(input.scope);
  const origin = CurrentEmployeeChatOriginSchema.parse(input.origin);
  need(
    origin.contextKind === 'chat' &&
      origin.profileId === 'restricted' &&
      origin.rootSeed === scope.sessionId &&
      origin.contextId === scope.sessionId &&
      equal(origin.scope, {
        organizationId: scope.organizationId,
        workspaceId: scope.workspaceId,
        ownerId: scope.ownerId,
      }),
    'CURRENT_EMPLOYEE_EXECUTION_SCOPE_MISMATCH',
  );
  const { source, sourcePolicy } = validateEmployeeExecutionSource(
    input.source,
    transaction,
    origin.distributionGeneration,
  );
  need(
    checkDshGenerationCompatibility({
      birthGeneration: origin.distributionGeneration,
      runtimeGeneration: newNativeGeneration,
      profileId: origin.profileId,
    }) === 'compatible',
    'CURRENT_EMPLOYEE_EXECUTION_GENERATION_UNSUPPORTED',
  );
  need(
    sourcePolicy.family === origin.sourcePolicy.family,
    'CURRENT_EMPLOYEE_EXECUTION_FAMILY_MISMATCH',
  );
  const snapshot = EmployeeExecutionSnapshotSchema.parse(
    input.executionSnapshot,
  );
  const definition = EmployeeDefinitionSchema.parse(input.source.manifest);
  need(
    snapshot.schemaVersion === 2 && snapshot.runtimePolicy.harness === 'dsh',
    'CURRENT_EMPLOYEE_EXECUTION_SNAPSHOT_UNSUPPORTED',
  );
  need(
    !snapshot.capabilitySnapshot.bindings.toolNames.some((name) =>
      retiredMemoryToolNames.some((retired) => retired === name),
    ),
    'CURRENT_EMPLOYEE_EXECUTION_RETIRED_TOOL',
  );
  need(
    snapshot.employee.versionId === source.employeeVersionId &&
      snapshot.employee.definitionChecksum === source.configChecksum &&
      snapshot.employee.key === definition.key &&
      equal(snapshot.employee.definition, definition),
    'CURRENT_EMPLOYEE_EXECUTION_SNAPSHOT_SOURCE_MISMATCH',
  );
  need(
    snapshot.assignment.userId === scope.ownerId &&
      snapshot.tenantContext.organizationId === scope.organizationId &&
      snapshot.tenantContext.workspaceId === scope.workspaceId &&
      snapshot.tenantContext.actorId === scope.ownerId &&
      snapshot.capabilitySnapshot.resolvedForActorId === scope.ownerId,
    'CURRENT_EMPLOYEE_EXECUTION_SCOPE_MISMATCH',
  );
  need(
    equal(
      snapshot.capabilitySnapshot.declaredCapabilities,
      definition.capabilities,
    ) &&
      snapshot.capabilitySnapshot.grantedCapabilities.every(
        (capability) =>
          definition.capabilities.includes(capability) &&
          !definition.securityPolicy.deniedCapabilities.includes(capability),
      ),
    'CURRENT_EMPLOYEE_EXECUTION_CAPABILITIES_MISMATCH',
  );
  const payload = {
    schemaVersion: 1 as const,
    kind: 'current_employee_execution' as const,
    scope,
    originDigest: nativeRootDigest(origin),
    source,
    execution: {
      artifactId: origin.artifactId,
      generation: origin.distributionGeneration,
      profileId: origin.profileId,
    },
    sourcePolicy,
    executionSnapshotDigest: nativeRootDigest(input.executionSnapshot),
  };
  return EmployeeRunExecutionBindingSchema.parse({
    ...payload,
    digest: nativeRootDigest(payload),
  });
}
/** Read-only validation of a persisted binding; never invent one for NULL/v1. */
export function assertEmployeeRunExecutionBinding(
  value: unknown,
  input: EmployeeRunExecutionBindingInput,
): EmployeeRunExecutionBinding {
  const binding = EmployeeRunExecutionBindingSchema.parse(value);
  const expected = freezeEmployeeRunExecutionBinding(input);
  need(equal(binding, expected), 'CURRENT_EMPLOYEE_EXECUTION_BINDING_MISMATCH');
  return binding;
}
