import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import {
  DEntryEmployeeSessionBindingSchema,
  DSH_INSTALLED_DISTRIBUTION,
  UuidSchema,
  type DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
import { z } from 'zod';
import {
  checkDshGenerationCompatibility,
  DshDistributionGenerationSchema,
  nativeRootDigest,
} from './conversation/current-execution-binding.ts';

const originalDEntryDistribution = 'dsh-0.2.1-rc.2-687f282';
const artifactDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const DEntryNativeBirthArtifactSchema = z.strictObject({
  birthGeneration: DshDistributionGenerationSchema,
  artifactId: artifactDigest,
});
export type DEntryNativeBirthArtifact = z.infer<
  typeof DEntryNativeBirthArtifactSchema
>;

/** The VM verifier reports the version of the actual mounted artifact. The
 * original publisher's exact generation is independent of later installs. */
export function dEntryRuntimeArtifactFromVerifiedGuest(
  dshVersion: string | undefined,
  runtimeDigest: string,
): { runtimeGeneration: string; artifactId: string } | undefined {
  if (dshVersion === undefined) return;
  const runtimeGeneration =
    dshVersion === '0.2.1-rc.2'
      ? originalDEntryDistribution
      : dshVersion === DSH_INSTALLED_DISTRIBUTION.version
        ? DSH_INSTALLED_DISTRIBUTION.generation
        : undefined;
  if (runtimeGeneration !== DSH_INSTALLED_DISTRIBUTION.generation)
    throw Error('DSH_NATIVE_D_ENTRY_RUNTIME_ARTIFACT_UNAPPROVED');
  return {
    runtimeGeneration,
    artifactId: artifactDigest.parse('sha256:' + runtimeDigest),
  };
}
export type DEntryNativeRuntimeArtifact = NonNullable<
  ReturnType<typeof dEntryRuntimeArtifactFromVerifiedGuest>
>;

const childBirth = new AsyncLocalStorage<{
  expected: DEntryEmployeeSessionBinding;
  runtime: DEntryNativeRuntimeArtifact;
  observed: boolean;
}>();

/** Join the fresh-child observation from the exact authenticated Guest to the
 * existing registration transaction. No observation survives the RPC. */
export function withDEntryChildBirthObservation<T>(
  parent: DEntryEmployeeSessionBinding,
  childId: string,
  runtime: DEntryNativeRuntimeArtifact,
  register: () => Promise<T>,
) {
  const receipt = {
    expected: {
      ...parent,
      nativeSessionId: childId,
      parentNativeSessionId: parent.nativeSessionId,
    },
    runtime,
    observed: false,
  };
  return childBirth.run(receipt, async () => {
    try {
      return await register();
    } finally {
      receipt.observed = false;
    }
  });
}

export function observeDEntryChildBirth(
  runtime: DEntryNativeRuntimeArtifact | undefined,
  observed: {
    nativeSessionId: string;
    parentNativeSessionId: string | null;
    nativeWorkspaceId?: string;
    cwd?: string;
    agentPreset?: string;
  },
) {
  const receipt = childBirth.getStore();
  if (!receipt || receipt.runtime !== runtime) return;
  const expected = receipt.expected;
  receipt.observed =
    observed.nativeSessionId === expected.nativeSessionId &&
    observed.parentNativeSessionId === expected.parentNativeSessionId &&
    observed.nativeWorkspaceId === expected.nativeWorkspaceId &&
    observed.cwd === expected.cwd &&
    observed.agentPreset === expected.preset.agentPreset;
}

export function dEntryChildBirthArtifact(
  binding: DEntryEmployeeSessionBinding,
): DEntryNativeBirthArtifact | undefined {
  const receipt = childBirth.getStore();
  if (
    !receipt?.observed ||
    nativeRootDigest(binding) !== nativeRootDigest(receipt.expected)
  )
    return;
  return {
    birthGeneration: receipt.runtime.runtimeGeneration,
    artifactId: receipt.runtime.artifactId,
  };
}

const retentionManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  vms: z.array(
    z.strictObject({
      organizationId: UuidSchema,
      personId: UuidSchema,
      vmId: UuidSchema,
      referenceDigest: artifactDigest,
      sourceImage: z.strictObject({
        device: z.string().regex(/^\d+$/),
        inode: z.string().regex(/^\d+$/),
        size: z.string().regex(/^\d+$/),
        modifiedNs: z.string().regex(/^\d+$/),
        changedNs: z.string().regex(/^\d+$/),
      }),
      workDiskDigest: artifactDigest.optional(),
      nativeStorageDigests: z.record(z.string(), artifactDigest),
      recoveredBirths: z.array(
        DEntryNativeBirthArtifactSchema.extend({
          originDigest: artifactDigest,
          vmReferenceDigest: artifactDigest,
        }),
      ),
    }),
  ),
});

function readDEntryEvidence(path: string, expected: string, limit: number) {
  if (
    !isAbsolute(path) ||
    realpathSync(path) !== path ||
    !artifactDigest.safeParse(expected).success
  )
    throw Error('DSH_NATIVE_D_ENTRY_RETENTION_MANIFEST_INVALID');
  const file = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let bytes: Buffer;
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.size > limit)
      throw Error('DSH_NATIVE_D_ENTRY_RETENTION_MANIFEST_INVALID');
    bytes = readFileSync(file);
    if (
      bytes.length !== stat.size ||
      'sha256:' + createHash('sha256').update(bytes).digest('hex') !== expected
    )
      throw Error('DSH_NATIVE_D_ENTRY_RETENTION_MANIFEST_DIGEST');
  } finally {
    closeSync(file);
  }
  return JSON.parse(bytes.toString('utf8')) as unknown;
}

const historicalVmReference = z.object({
  vmId: UuidSchema,
  organizationId: UuidSchema.optional(),
  personId: UuidSchema,
  artifactSha256: z.string().regex(/^[a-f0-9]{64}$/),
  descriptorSha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const historicalDshDescriptor = z.object({
  kind: z.literal('allrice-dsh-readonly-directory-v2'),
  dshVersion: z.string(),
  artifactSha256: z.string(),
  guestDirectory: z.string(),
});

/** The independently approved manifest maps exact birth bindings to preserved
 * original VM references. Recheck the historical descriptor's sealed bytes
 * before accepting any claimed DSH generation. */
export function readDEntryNativeRetentionManifest(
  path = process.env.ALLRICE_DSH_D_ENTRY_RETENTION_MANIFEST,
  expected = process.env.ALLRICE_DSH_D_ENTRY_RETENTION_SHA256,
) {
  if (!path && !expected) return null;
  if (!path || !expected)
    throw Error('DSH_NATIVE_D_ENTRY_RETENTION_MANIFEST_INVALID');
  const manifest = retentionManifestSchema.parse(
    readDEntryEvidence(path, expected, 16 * 1024 * 1024),
  );
  const vms = new Map(
    manifest.vms.map((vm) => {
      const root = resolve(dirname(path), vm.vmId);
      const versions = new Map<string, string>();
      const recoveredBirths = new Map(
        vm.recoveredBirths.map(
          ({
            originDigest,
            artifactId,
            birthGeneration,
            vmReferenceDigest,
          }) => {
            const key = artifactId + '/' + vmReferenceDigest;
            let version = versions.get(key);
            if (!version) {
              const preserved = resolve(root, 'birth', artifactId.slice(7));
              const reference = historicalVmReference.parse(
                readDEntryEvidence(
                  resolve(preserved, 'allrice-readonly-dsh.json'),
                  vmReferenceDigest,
                  1024 * 1024,
                ),
              );
              const descriptor = historicalDshDescriptor.parse(
                readDEntryEvidence(
                  resolve(preserved, 'descriptor.json'),
                  'sha256:' + reference.descriptorSha256,
                  1024 * 1024,
                ),
              );
              if (
                reference.vmId !== vm.vmId ||
                reference.personId !== vm.personId ||
                (reference.organizationId !== undefined &&
                  reference.organizationId !== vm.organizationId) ||
                artifactId !== 'sha256:' + reference.artifactSha256 ||
                descriptor.artifactSha256 !== reference.artifactSha256 ||
                descriptor.guestDirectory !==
                  '/opt/allrice/dsh/' + reference.artifactSha256
              )
                throw Error('DSH_NATIVE_D_ENTRY_BIRTH_ARTIFACT_MISMATCH');
              version = descriptor.dshVersion;
              versions.set(key, version);
            }
            // The pre-receipt Guest publisher only sealed this distribution.
            // A semver alone cannot identify a different distribution commit.
            if (
              version !== '0.2.1-rc.2' ||
              birthGeneration !== originalDEntryDistribution
            )
              throw Error('DSH_NATIVE_D_ENTRY_BIRTH_GENERATION_MISMATCH');
            return [originDigest, { artifactId, birthGeneration }] as const;
          },
        ),
      );
      if (recoveredBirths.size !== vm.recoveredBirths.length)
        throw Error('DSH_NATIVE_D_ENTRY_RETENTION_MANIFEST_DUPLICATE');
      return [
        vm.vmId,
        {
          organizationId: vm.organizationId,
          personId: vm.personId,
          vmId: vm.vmId,
          referenceDigest: vm.referenceDigest,
          sourceImage: vm.sourceImage,
          workDiskDigest: vm.workDiskDigest,
          nativeStorageDigests: vm.nativeStorageDigests,
          root,
          recoveredBirths,
        },
      ] as const;
    }),
  );
  if (vms.size !== manifest.vms.length)
    throw Error('DSH_NATIVE_D_ENTRY_RETENTION_MANIFEST_DUPLICATE');
  return vms;
}

// At process initialization, outside PG transactions and before any admission.
export const dEntryNativeRetentionManifest =
  readDEntryNativeRetentionManifest();

export function resolveDEntryNativeBirth(
  origin: DEntryEmployeeSessionBinding,
  persisted: unknown,
  inventory = dEntryNativeRetentionManifest,
) {
  return resolveDEntryNativeBirthDigest(
    origin,
    nativeRootDigest(origin),
    persisted,
    inventory,
  );
}

export function resolveDEntryNativeBirthDigest(
  origin: { vmId: string; organizationId: string; personId: string },
  originDigest: string,
  persisted: unknown,
  inventory = dEntryNativeRetentionManifest,
) {
  const vm = inventory?.get(origin.vmId);
  const historical =
    vm?.organizationId === origin.organizationId &&
    vm.personId === origin.personId
      ? vm.recoveredBirths.get(originDigest)
      : undefined;
  if (persisted == null) return historical;
  const recorded = DEntryNativeBirthArtifactSchema.parse(persisted);
  if (
    historical &&
    (historical.artifactId !== recorded.artifactId ||
      historical.birthGeneration !== recorded.birthGeneration)
  )
    throw Error('DSH_NATIVE_D_ENTRY_BIRTH_EVIDENCE_CONFLICT');
  return recorded;
}

export function assertDEntryNativeDistribution(
  origin: DEntryEmployeeSessionBinding,
  persisted: unknown,
) {
  const birth = resolveDEntryNativeBirth(origin, persisted);
  assertDEntryBirthGeneration(birth?.birthGeneration);
}

export function assertDEntryBirthGeneration(birthGeneration?: string) {
  // Isolated authority fixtures predate the Guest creation receipt and do
  // not boot a service. A managed Worker always runs the real guard.
  if (
    !birthGeneration &&
    process.env.NODE_ENV === 'test' &&
    !process.env.ALLRICE_SERVICE_ROLE &&
    !dEntryNativeRetentionManifest
  )
    return;
  if (
    checkDshGenerationCompatibility({
      birthGeneration,
      runtimeGeneration: DSH_INSTALLED_DISTRIBUTION.generation,
      profileId: 'account',
    }) !== 'compatible'
  )
    throw Error('DSH_NATIVE_D_ENTRY_CONTEXT_INCOMPATIBLE');
}

export type DEntryEmployeeOriginRow = {
  organization_id: string;
  person_id: string;
  vm_id: string;
  workspace_id: string;
  employee_instance_id: string;
  thread_id: string;
  native_workspace_id: string;
  cwd: string;
  native_session_id: string;
  parent_native_session_id: string | null;
  preset_id: string;
  employee_revision: number | null;
  employee_version_id: string | null;
  birth_artifact: unknown;
};

export function projectDEntryEmployeeOrigin(row: DEntryEmployeeOriginRow) {
  return DEntryEmployeeSessionBindingSchema.parse({
    organizationId: row.organization_id,
    personId: row.person_id,
    vmId: row.vm_id,
    workspaceId: row.workspace_id,
    employeeInstanceId: row.employee_instance_id,
    threadId: row.thread_id,
    nativeWorkspaceId: row.native_workspace_id,
    cwd: row.cwd,
    nativeSessionId: row.native_session_id,
    parentNativeSessionId: row.parent_native_session_id,
    preset: {
      agentPreset: row.preset_id,
      employeeRevision: row.employee_revision,
      employeeVersionId: row.employee_version_id,
    },
  });
}
