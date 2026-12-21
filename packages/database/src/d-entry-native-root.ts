import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import type { TransactionSql } from 'postgres';
import {
  type PersonVmBinding,
  type PersonVmWebRoster,
} from '@allrice/person-vm';
import {
  ChatSessionSchema,
  DEntryEmployeeSessionBindingSchema,
  DSH_INSTALLED_DISTRIBUTION,
  DEntryIdentitySchema,
  DEntrySelectionInputSchema,
  dEntryNewSessionTitle,
  type DEntrySessionChangeSchema,
  type DEntrySessionActivitySchema,
  UuidSchema,
  sameDEntryIdentity,
  type DEntryAccountHostKey,
  type DEntryIdentity,
  type DEntryEmployeeSessionBinding,
  type RequestContext,
} from '@allrice/contracts';
import { getDatabase, withDatabaseShortRead } from './core/client.ts';
import { DataAccessError } from './data-access-error.ts';
import type { subscribeDEntryScopedChanges } from './d-entry-authority.ts';
import { dEntrySessionTitleChannel } from './d-entry-authority-channel.ts';
import { nativePromptAccepted } from './d-entry-first-prompt.ts';
import {
  accountThreadOnPurgedPriorDisk,
  accountThreadRootOnDisk,
  accountThreadRootRecorded,
  requireDEntryNativeIdentity,
  resolveDEntryIdentity,
} from './d-entry.ts';
import { readDEntryOrganizationRelease } from './d-entry-release-policy.ts';
import {
  EmployeeInstanceError,
  getEmployeeInstance,
  readCurrentEmployeeBindingTargets,
  resolveEmployeeSessionInstance,
} from './employees/employee-instances.ts';
import { readPersonAutomationRosterInTransaction } from './employees/native-web-roster.ts';
import { readContentPrincipal } from './content-maintenance.ts';
import { readPersonVmWakeRoster } from './capabilities/person-vm-scheduled-wake.ts';
import { withDedicatedCallerTransaction } from './business-runtime/caller-transaction.ts';
import {
  EmployeeAccessBusyError,
  employeeAccessTransaction,
} from './employees/employee-access-cancellation.ts';
import {
  createAssignedChatSession,
  type SessionAuthorityRead,
} from './workspace/service.ts';
import {
  assertDEntryAccountHostReader,
  assertDEntryAccountHostWriter,
} from './d-entry-account-host.ts';
import {
  checkDshGenerationCompatibility,
  DshDistributionGenerationSchema,
  nativeSessionStorageNamespace,
  nativeRootDigest,
} from './conversation/current-execution-binding.ts';

export { checkDshGenerationCompatibility, nativeSessionStorageNamespace };
export { readSealedPersonVmReleaseStorage } from './service-build-identity.ts';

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

function assertDEntryBirthGeneration(birthGeneration?: string) {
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

const hostSchema = z
  .object({
    binding: z
      .object({
        organizationId: UuidSchema,
        personId: UuidSchema,
        vmId: z.string().min(1),
        instanceId: z.string().min(1),
        leaseEpoch: z.number().int().positive(),
      })
      .strict(),
    bindingRef: z.string().min(1),
    rosterDigest: z.string().min(1),
  })
  .strict();
const claimSchema = z
  .object({
    schemaVersion: z.literal(1),
    identity: DEntryIdentitySchema.extend({ threadId: UuidSchema }),
    host: hostSchema,
    operationId: UuidSchema,
    releaseRevision: z.string().min(1),
    forkedFromNativeSessionId: z.string().min(1).optional(),
    birthArtifact: DEntryNativeBirthArtifactSchema.optional(),
  })
  .strict();
const pinSchema = claimSchema.extend({ nativeSessionId: z.string().min(1) });
/** Trusted host invocation result, never HTTP JSON. The owner must issue it
 * only from the actual generated session/create reply on its exact profile.
 * Temporary binding is immutable birth provenance, not a current lease grant. */
export type DEntryNativeRootCreation = Readonly<{
  nativeSessionId: string;
  host: z.infer<typeof hostSchema>;
  birthArtifact?: DEntryNativeBirthArtifact;
}>;
/** Current history authority with persistent birth provenance, not a live lease. */
export type DEntryHistoryRootPin = Readonly<{
  identity: DEntryIdentity;
  rootNativeSessionId: string;
  rootOriginDigest: string;
  rootBindingRef: string;
  vmId: string;
  forkedFromNativeSessionId?: string;
}>;
export type DEntryPageForkSource = Readonly<{
  nativeSessionId: string;
  root: DEntryHistoryRootPin;
}>;
const deny = (): never => {
  throw new DataAccessError('authorization_denied');
};
type Sql = ReturnType<typeof getDatabase>;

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

/** Release inventory reads every retained 0262 session, including children.
 * LEFT JOINs surface missing or differently scoped references as failed checks. */
export async function inspectDEntryNativeSessions(
  tx: TransactionSql,
  hasExecutionFences: boolean,
  hasTaskQueue: boolean,
) {
  const queueOwner = tx`jsonb_build_object('organizationId',q.organization_id,'personId',q.person_id,
    'workspaceId',q.workspace_id,'employeeInstanceId',q.employee_instance_id,'threadId',q.thread_id)`;
  // The resumed ticket keeps its original inbox acceptance in the
  // checkpoint until the resume ACK is committed. The armed fence records
  // that same message and cursor both before and after the ACK.
  const queueMessage = tx`coalesce(q.native_message_id,q.checkpoint#>>'{source,messageId}')`;
  const queueCursor = tx`coalesce(to_jsonb(q.native_cursor),q.checkpoint#>'{source,cursor}')`;
  // A recovered acceptance can be recorded by a successor Host while the
  // ticket still names the original dispatch. Follow only the committed
  // handoffs of this exact execution, account and native root.
  const queueFence = tx`left join lateral (
    with recursive lineage as (
      select f.generation,f.message_id,f.cursor,f.recovery,f.recovery_cursor,
        f.recovery_generation,f.superseded_by,array[f.generation] as visited
      from allrice_d_entry_account_execution_fences f
      where f.person_id=q.person_id and f.execution_id=q.id
        and f.generation=q.native_generation and f.organization_id=q.organization_id
        and f.vm_id=q.vm_id and f.native_session_id=q.native_session_id
      union all
      select f.generation,f.message_id,f.cursor,f.recovery,f.recovery_cursor,
        f.recovery_generation,f.superseded_by,p.visited || f.generation
      from lineage p join allrice_d_entry_account_execution_fences f
        on f.person_id=q.person_id and f.execution_id=q.id and f.generation=p.superseded_by
        and f.organization_id=q.organization_id and f.vm_id=q.vm_id
        and f.native_session_id=q.native_session_id
      where p.recovery_generation=f.generation and not (f.generation=any(p.visited))
        and (p.message_id=f.message_id or (p.message_id is null and (
          f.message_id is null or (q.source='delegation' and p.recovery='needs-reconciliation'))))
        and (greatest(p.cursor,p.recovery_cursor) is null or f.cursor>=greatest(p.cursor,p.recovery_cursor))
        and (p.recovery_cursor is null or p.recovery_cursor>=p.cursor)
    )
    select coalesce(bool_or(message_id=${queueMessage} and to_jsonb(cursor)>=${queueCursor}
      and superseded_by is null and (q.claim_generation is null or generation=q.claim_generation)),false) as matched,
      coalesce(bool_or(message_id is not null),false) as has_message
    from lineage
  ) fence on true`;
  const accepted = [
    ...(hasExecutionFences
      ? [
          tx`
      select vm_id,native_session_id,
        jsonb_build_object('kind','fence','id',message_id,'cursor',greatest(cursor,recovery_cursor),
          'executionId',execution_id,'hostGeneration',generation,
          'owner',jsonb_build_object('organizationId',organization_id,'personId',person_id)) as fact
      from allrice_d_entry_account_execution_fences where message_id is not null`,
        ]
      : []),
    ...(hasTaskQueue
      ? [
          tx`
      select q.vm_id,q.native_session_id,
        jsonb_build_object('kind',case when q.input ? 'steeredInto' then 'steer' else 'queue' end,
          'id',${queueMessage},'cursor',${queueCursor},
          'owner',${queueOwner},
          'source',q.source,'requestId',q.request_id,
          'operation',q.native_operation,'attemptId',q.native_attempt_id,
          'legacyDelegation',q.source='delegation' and not (q.input ? 'nativeDispatchScopeId'),
          'fenceMatched',${hasExecutionFences ? tx`fence.matched` : tx`false`},
          'checkpointSource',case when q.native_operation='resume' then q.checkpoint->'source' end,
          'scopeId',case when q.input ? 'steeredInto'
            or (q.source='prompt' and q.native_operation='dispatch') then q.native_attempt_id::text
            when q.source='delegation' then q.input->>'nativeDispatchScopeId' end,
          'taskId',q.id,'steeredInto',q.input->'steeredInto',
          'admittedSteers',target.input->'admittedSteers',
          'targetMessageId',coalesce(target.native_message_id,target.checkpoint#>>'{source,messageId}')) as fact
      from allrice_d_entry_task_queue q
      ${hasExecutionFences ? queueFence : tx``}
      left join allrice_d_entry_task_queue target
        on target.id=case when pg_input_is_valid(q.input#>>'{steeredInto,taskId}','uuid')
          then (q.input#>>'{steeredInto,taskId}')::uuid end
        and target.id<>q.id and target.source='prompt'
        and target.organization_id=q.organization_id and target.person_id=q.person_id
        and target.workspace_id=q.workspace_id and target.employee_instance_id=q.employee_instance_id
        and target.thread_id=q.thread_id and target.vm_id=q.vm_id
        and target.native_session_id=q.native_session_id
      where q.source<>'goal' and (q.native_message_id is not null
        or (q.native_operation='resume' and (q.checkpoint is not null
          ${hasExecutionFences ? tx`or fence.has_message` : tx``})))
      union all
      select q.vm_id,q.native_session_id,
        jsonb_build_object('kind','goal','executionId',q.id,'round',r.value,'owner',${queueOwner}) as fact
      from allrice_d_entry_task_queue q
      cross join lateral jsonb_array_elements(case
        when jsonb_typeof(q.input#>'{goal,rounds}')='array' then q.input#>'{goal,rounds}'
        else jsonb_build_array(q.input#>'{goal,rounds}') end) r(value)
      where q.input ? 'goal'`,
        ]
      : []),
  ];
  const receipts = accepted.length
    ? tx`left join (
    select vm_id,native_session_id,jsonb_agg(fact order by fact) as receipts
    from (${accepted[0]!}${accepted[1] ? tx` union all ${accepted[1]}` : tx``}) accepted
    group by vm_id,native_session_id
  ) f on f.vm_id=n.vm_id and f.native_session_id=n.native_session_id`
    : tx``;
  const rows = await tx<
    (DEntryEmployeeOriginRow & {
      organization: boolean;
      workspace: boolean;
      person: boolean;
      employee_instance: boolean;
      thread: boolean;
      preset: boolean;
      parent: boolean;
      root: boolean;
      vm: boolean;
      disk_tier: 'warm' | 'cold' | null;
      purged: boolean;
      archived: boolean;
      receipts: unknown[] | null;
    })[]
  >`
    select n.organization_id,n.person_id,n.vm_id,n.workspace_id,n.employee_instance_id,
      n.thread_id,n.native_workspace_id,n.cwd,n.native_session_id,n.parent_native_session_id,n.preset_id,
      to_jsonb(n)->'birth_artifact' as birth_artifact,
      p.employee_revision, p.employee_version_id, t.archived_at is not null as archived,
      o.id is not null as organization, w.id is not null as workspace,
      u.id is not null as person, i.id is not null as employee_instance,
      coalesce(t.organization_id=n.organization_id and t.workspace_id=n.workspace_id
        and t.owner_id=n.person_id and t.employee_instance_id=n.employee_instance_id
        and t.execution_generation='4.0' and t.visibility='private'
        and t.native_root_origin is null,false) as thread,
      p.id is not null and pv.id is not null as preset,
      (n.parent_native_session_id is null or parent.native_session_id is not null) as parent,
      root.native_session_id is not null and c.thread_id is not null as root,
      coalesce(vm.disk_retained and vm.phase<>'deleted',false) as vm,
      vm.disk_tier, ${accepted.length ? tx`f.receipts` : tx`null`} as receipts,
      exists (
        select 1 from person_vm_audit a where a.vm_id=n.vm_id and a.person_id=n.person_id
          and a.organization_id=n.organization_id and a.action='delete-disk' and a.result='succeeded'
        union all
        select 1 from allrice_audit_events a where a.resource_id=n.vm_id and a.organization_id=n.organization_id
          and a.resource_type='person_vm' and a.action='person_vm.platform.purge-disk.succeeded'
          and a.metadata @> jsonb_build_object('personId',n.person_id::text)
      ) as purged
    from allrice_d_entry_employee_sessions n
    join allrice_chat_sessions t on t.id=n.thread_id
    left join allrice_organizations o on o.id=n.organization_id
    left join allrice_workspaces w on w.id=n.workspace_id and w.organization_id=n.organization_id
    left join allrice_users u on u.id=n.person_id
    left join allrice_employee_instances i on i.id=n.employee_instance_id
      and i.organization_id=n.organization_id and i.workspace_id=n.workspace_id and i.owner_id=n.person_id
    left join allrice_employee_assignments a on a.id=i.assignment_id
      and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id and a.user_id=i.owner_id
    left join allrice_d_entry_employee_presets p on p.id=n.preset_id
      and p.organization_id=n.organization_id and p.workspace_id=n.workspace_id
      and p.person_id=n.person_id and p.employee_instance_id=n.employee_instance_id
    left join allrice_employee_versions pv on pv.id=p.employee_version_id
      and pv.organization_id=n.organization_id and pv.workspace_id=n.workspace_id and pv.employee_id=a.employee_id
    left join allrice_d_entry_employee_sessions parent on parent.vm_id=n.vm_id
      and parent.native_session_id=n.parent_native_session_id and parent.thread_id=n.thread_id
      and parent.organization_id=n.organization_id and parent.workspace_id=n.workspace_id
      and parent.person_id=n.person_id and parent.employee_instance_id=n.employee_instance_id
      and parent.native_workspace_id=n.native_workspace_id and parent.preset_id=n.preset_id
    left join allrice_d_entry_employee_sessions root on root.vm_id=n.vm_id and root.thread_id=n.thread_id
      and root.parent_native_session_id is null and root.organization_id=n.organization_id
      and root.workspace_id=n.workspace_id and root.person_id=n.person_id and root.employee_instance_id=n.employee_instance_id
      and root.native_workspace_id=n.native_workspace_id and root.preset_id=n.preset_id
    left join allrice_d_entry_employee_root_claims c on c.thread_id=root.thread_id and c.vm_id=root.vm_id
      and c.native_workspace_id=root.native_workspace_id and c.preset_id=root.preset_id
    left join person_virtual_machines vm on vm.vm_id=n.vm_id
      and vm.organization_id=n.organization_id and vm.person_id=n.person_id
    ${receipts}
    order by n.vm_id,n.native_session_id`;
  return rows.map((row) => {
    let origin: DEntryEmployeeSessionBinding | undefined;
    if (row.preset) {
      try {
        origin = projectDEntryEmployeeOrigin(row);
      } catch (error) {
        if (!(error instanceof z.ZodError)) throw error;
      }
    }
    return {
      lane: 'account' as const,
      archived: row.archived,
      diskTier: row.disk_tier,
      receipts: row.receipts ?? [],
      organizationId: row.organization_id,
      workspaceId: row.workspace_id,
      personId: row.person_id,
      employeeInstanceId: row.employee_instance_id,
      threadId: row.thread_id,
      vmId: row.vm_id,
      nativeSessionId: row.native_session_id,
      nativeWorkspaceId: row.native_workspace_id,
      parentNativeSessionId: row.parent_native_session_id,
      presetId: row.preset_id,
      cwd: row.cwd,
      checks: {
        organization: row.organization,
        workspace: row.workspace,
        person: row.person,
        employeeInstance: row.employee_instance,
        thread: row.thread,
        preset: row.preset,
        parentNativeSession: row.parent,
        rootClaim: row.root,
        retainedVm: row.vm,
      },
      purged: row.purged && !row.vm,
      birthArtifact: row.birth_artifact,
      originDigest: origin ? nativeRootDigest(origin) : null,
    };
  });
}

export async function inspectDEntryLegacyRoots(tx: TransactionSql) {
  const rows = await tx<
    {
      id: string;
      organization_id: string;
      workspace_id: string;
      owner_id: string;
      employee: string;
      pin: unknown;
      claim_matches: boolean;
      retained_vm: boolean;
      disk_tier: 'warm' | 'cold' | null;
      archived: boolean;
    }[]
  >`
    select s.id,s.organization_id,s.workspace_id,s.owner_id,
      coalesce(s.employee_instance_id,s.employee_assignment_id) as employee,
      s.d_entry_native_root as pin, s.archived_at is not null as archived,
      s.d_entry_native_root_claim = s.d_entry_native_root - 'nativeSessionId' as claim_matches,
      coalesce(v.disk_retained and v.phase<>'deleted',false) as retained_vm,
      v.disk_tier
    from allrice_chat_sessions s
    left join person_virtual_machines v on v.person_id=s.owner_id
      and v.organization_id=s.organization_id and v.vm_id::text=s.d_entry_native_root#>>'{host,binding,vmId}'
    where s.execution_generation='4.0' and s.d_entry_native_root is not null
    order by s.id`;
  return rows.map((row) => {
    const identity = {
      organizationId: row.organization_id,
      workspaceId: row.workspace_id,
      personId: row.owner_id,
      employeeInstanceId: row.employee,
      threadId: row.id,
    };
    let pin;
    try {
      pin = projectPin(row.pin, identity);
    } catch {
      /* Report the rejected scope. */
    }
    return {
      ...identity,
      lane: 'legacy' as const,
      archived: row.archived,
      diskTier: row.disk_tier,
      receipts: [],
      nativeSessionId: pin?.rootNativeSessionId ?? '',
      vmId: pin?.vmId ?? '',
      cwd: '/work/employees/' + row.employee,
      presetId: null,
      parentNativeSessionId: pin?.forkedFromNativeSessionId ?? null,
      birthArtifact: pin
        ? (pinSchema.parse(row.pin).birthArtifact ?? null)
        : null,
      originDigest: pin?.rootOriginDigest ?? null,
      purged: false,
      checks: {
        threadScope: !!pin,
        rootClaim: row.claim_matches === true,
        retainedVm: row.retained_vm,
      },
    };
  });
}

/** A retained accepted task must have a scoped Root even when its receipt
 * has already reached a terminal state. Report missing owners in one query. */
export async function inspectOrphanedDEntryReceipts(
  tx: TransactionSql,
  hasExecutionFences: boolean,
) {
  return tx<
    {
      id: string;
      vm_id: string;
      native_session_id: string;
      thread_id: string;
      organization_id: string;
      workspace_id: string;
      employee_instance_id: string;
      person_id: string;
    }[]
  >`
    select q.id,q.vm_id,q.native_session_id,q.thread_id,q.organization_id,
           q.workspace_id,q.employee_instance_id,q.person_id
    from allrice_d_entry_task_queue q
    where (q.native_message_id is not null
      or (q.native_operation='resume' and q.checkpoint is not null)
      ${hasExecutionFences ? tx`or ${nativePromptAccepted(tx)}` : tx``}
      or (case when jsonb_typeof(q.input#>'{goal,rounds}')='array'
        then jsonb_array_length(q.input#>'{goal,rounds}')>0 else q.input ? 'goal' end))
      and not exists (
        select 1 from allrice_d_entry_employee_sessions n
        where n.vm_id=q.vm_id and n.native_session_id=q.native_session_id
          and n.organization_id=q.organization_id and n.person_id=q.person_id
          and n.workspace_id=q.workspace_id and n.thread_id=q.thread_id
          and n.employee_instance_id=q.employee_instance_id
          and n.parent_native_session_id is null
      )
      and not (
        not exists (
          select 1 from person_virtual_machines v where v.vm_id=q.vm_id
            and v.organization_id=q.organization_id and v.person_id=q.person_id
            and v.disk_retained and v.phase<>'deleted'
        ) and exists (
          select 1 from person_vm_audit a where a.vm_id=q.vm_id
            and a.organization_id=q.organization_id and a.person_id=q.person_id
            and a.action='delete-disk' and a.result='succeeded'
          union all
          select 1 from allrice_audit_events a where a.resource_id=q.vm_id
            and a.organization_id=q.organization_id and a.resource_type='person_vm'
            and a.action='person_vm.platform.purge-disk.succeeded'
            and a.metadata @> jsonb_build_object('personId',q.person_id::text)
        )
      )
    order by q.id`;
}

export async function inspectUnconfirmedDEntryRoots(
  tx: TransactionSql,
  account: boolean,
  legacy: boolean,
) {
  const accounts = account
    ? await tx`
    select 'account' as lane, c.thread_id, c.vm_id, c.operation_id,
      t.organization_id,t.workspace_id,t.owner_id as person_id,t.employee_instance_id
    from allrice_d_entry_employee_root_claims c
    join allrice_chat_sessions t on t.id=c.thread_id
    where not exists (select 1 from allrice_d_entry_employee_sessions n
      where n.thread_id=c.thread_id and n.vm_id=c.vm_id and n.parent_native_session_id is null)
      and not exists (select 1 from allrice_audit_events a
        where c.operation_id=c.thread_id
          and a.resource_id=c.thread_id and a.resource_type='chat_session'
          and a.organization_id=t.organization_id and a.workspace_id=t.workspace_id and a.actor_id=t.owner_id
          and a.action='d_entry_root.unsent' and a.reason='before_guest_write' and a.decision='recorded'
          and a.metadata @> jsonb_build_object('vmId',c.vm_id,'operationId',c.operation_id,
            'nativeSessionId',c.operation_id,'nativeWorkspaceId',c.native_workspace_id,
            'employeeInstanceId',t.employee_instance_id,'agentPreset',c.preset_id)
          and not exists (select 1 from allrice_audit_events r
            where r.resource_id=a.resource_id and r.resource_type='chat_session'
              and r.organization_id=a.organization_id and r.workspace_id=a.workspace_id and r.actor_id=a.actor_id
              and r.action='d_entry_root.recover' and r.reason='fixed_guest_create_recovery'
              and r.decision='recorded' and r.metadata=a.metadata))
      and not exists (select 1 from person_vm_audit a
        where a.vm_id=c.vm_id and a.organization_id=t.organization_id and a.person_id=t.owner_id
          and a.action='delete-disk' and a.result='succeeded'
        union all
        select 1 from allrice_audit_events a where a.resource_id=c.vm_id and a.organization_id=t.organization_id
          and a.resource_type='person_vm' and a.action='person_vm.platform.purge-disk.succeeded'
          and a.metadata @> jsonb_build_object('personId',t.owner_id::text))
    order by c.thread_id,c.vm_id`
    : [];
  const older = legacy
    ? await tx`
    select 'legacy' as lane, id as thread_id, organization_id,workspace_id,owner_id as person_id,
      coalesce(employee_instance_id,employee_assignment_id) as employee_instance_id,
      d_entry_native_root_claim#>>'{host,binding,vmId}' as vm_id,
      d_entry_native_root_claim->>'operationId' as operation_id
    from allrice_chat_sessions
    where execution_generation='4.0' and d_entry_native_root_claim is not null and d_entry_native_root is null
    order by id`
    : [];
  return [...accounts, ...older];
}

export function projectPin<
  T extends Pick<
    DEntryIdentity,
    | 'organizationId'
    | 'workspaceId'
    | 'personId'
    | 'employeeInstanceId'
    | 'threadId'
  >,
>(raw: unknown, identity: T) {
  const pin = pinSchema.parse(raw);
  const birth = pin.identity;
  // Revision/version/release/instance/epoch at birth remain provenance. Current
  // employee authority is resolved separately; a restart never rewrites this
  // persistent employee-profile/native-root identity.
  if (
    !(
      [
        'organizationId',
        'workspaceId',
        'personId',
        'employeeInstanceId',
        'threadId',
      ] as const
    ).every((key) => birth[key] === identity[key]) ||
    pin.host.binding.organizationId !== identity.organizationId ||
    pin.host.binding.personId !== identity.personId
  )
    return deny();
  return {
    identity,
    rootNativeSessionId: pin.nativeSessionId,
    rootOriginDigest:
      'sha256:' +
      createHash('sha256').update(JSON.stringify(pin)).digest('hex'),
    rootBindingRef: pin.operationId,
    vmId: pin.host.binding.vmId,
    ...(pin.forkedFromNativeSessionId && {
      forkedFromNativeSessionId: pin.forkedFromNativeSessionId,
    }),
  };
}
async function readPin(
  sql: Sql | TransactionSql,
  identity: DEntryIdentity,
  history = false,
  lock = false,
  privateOnly = false,
  checkBirth = !history,
) {
  const [row] = await sql`select d_entry_native_root from allrice_chat_sessions
    where id=${identity.threadId} and organization_id=${identity.organizationId}
      and workspace_id=${identity.workspaceId} and owner_id=${identity.personId}
      and coalesce(employee_instance_id,employee_assignment_id)=${identity.employeeInstanceId}
      and execution_generation='4.0' and (${history} or archived_at is null)
      and (not ${privateOnly} or visibility='private')
    ${lock ? sql`for share` : sql``}`;
  if (!row) return deny();
  if (row.d_entry_native_root == null) return null;
  const pin = projectPin(row.d_entry_native_root, identity);
  if (checkBirth)
    assertDEntryBirthGeneration(
      resolveDEntryNativeBirthDigest(
        { ...identity, vmId: pin.vmId },
        pin.rootOriginDigest,
        pinSchema.parse(row.d_entry_native_root).birthArtifact,
      )?.birthGeneration,
    );
  return pin;
}

/** Private evidence reader. The caller supplies its already locked identity. */
export function readLockedDEntryNativeRootPin(
  tx: Sql | TransactionSql,
  identity: DEntryIdentity,
) {
  if (!identity.threadId) return deny();
  return readPin(tx, identity, false, true);
}

async function readScheduledPin(
  tx: Sql | TransactionSql,
  binding: PersonVmBinding,
  employee: PersonVmWebRoster['entries'][number],
  nativeSessionId: string,
  lock: boolean,
) {
  const [vm] = await tx<{ published: boolean }[]>`
    select (phase='running' and lease_owner is null) as published
    from person_virtual_machines
    where person_id=${binding.personId} and organization_id=${binding.organizationId}
      and vm_id=${binding.vmId} and instance_id=${binding.instanceId}
      and lease_epoch=${binding.leaseEpoch} and phase in ('starting','running')
      and disk_retained and egress_receipt is not null
    ${lock ? tx`for share nowait` : tx``}`;
  if (
    !vm ||
    !(await readPersonVmWakeRoster(
      tx as TransactionSql,
      binding,
      [employee],
      lock ? 'dispatch' : false,
    ))
  )
    return deny();
  const rows = await tx<{ id: string; root: unknown }[]>`
    select id, d_entry_native_root as root from allrice_chat_sessions
    where organization_id=${binding.organizationId} and workspace_id=${employee.workspaceId}
      and owner_id=${binding.personId} and execution_generation='4.0'
      and visibility='private' and archived_at is null
      and coalesce(employee_instance_id, employee_assignment_id)=${employee.employeeInstanceId}
      and d_entry_native_root->>'nativeSessionId'=${nativeSessionId}
    limit 2 ${lock ? tx`for share nowait` : tx``}`;
  if (rows.length !== 1) return deny();
  const pin = projectPin(rows[0]!.root, {
    workspaceId: employee.workspaceId,
    employeeInstanceId: employee.employeeInstanceId,
    employeeRevision: employee.employeeRevision,
    employeeVersionId: employee.employeeVersionId,
    organizationId: binding.organizationId,
    personId: binding.personId,
    threadId: rows[0]!.id,
  });
  if (pin.vmId !== binding.vmId) return deny();
  assertDEntryBirthGeneration(
    resolveDEntryNativeBirthDigest(
      { ...pin.identity, vmId: pin.vmId },
      pin.rootOriginDigest,
      pinSchema.parse(rows[0]!.root).birthArtifact,
    )?.birthGeneration,
  );
  return vm.published ? pin : null;
}

/** Host-side resource gate for a proven DSH schedule delivery. The current
 * roster check is the same session-independent authority used by scheduled
 * wake. The immutable root pin belongs to the disk, not its original epoch. */
export async function getDEntryScheduledRootPin(
  binding: PersonVmBinding,
  employee: PersonVmWebRoster['entries'][number],
  nativeSessionId: string,
  signal: AbortSignal,
  sql = getDatabase(),
): Promise<DEntryHistoryRootPin | null> {
  signal.throwIfAborted();
  const pin = await withDatabaseShortRead(
    signal,
    async (tx) => {
      await tx`set local statement_timeout = '2s'`;
      return readScheduledPin(tx, binding, employee, nativeSessionId, false);
    },
    sql,
    { repeatableRead: true },
  );
  signal.throwIfAborted();
  return pin;
}

/** Retain the current roster, running epoch and exact root through the bounded
 * first-write callback. A concurrent authority writer wins or waits. */
export function withDEntryScheduledRootAuthority(
  binding: PersonVmBinding,
  employee: PersonVmWebRoster['entries'][number],
  nativeSessionId: string,
  signal: AbortSignal,
  send: (pin: DEntryHistoryRootPin, active: AbortSignal) => Promise<void>,
  {
    transaction,
    loginSessionId,
  }: { transaction?: Sql; loginSessionId?: string } = {},
) {
  async function run(tx: Sql) {
    signal.throwIfAborted();
    if (!transaction) {
      await tx`set local statement_timeout = '2s'`;
      await tx`set local lock_timeout = '500ms'`;
    }
    let active = signal;
    if (loginSessionId) {
      // Only a mixed human/scheduled delivery owns a real login. A logout
      // must either precede the fence or wait for the bounded first write.
      const started = performance.now();
      const [login] = await tx<{ remaining_ms: number }[]>`
        select least(5000, floor(extract(epoch from (expires_at-clock_timestamp()))*1000))::int as remaining_ms
        from allrice_sessions where id=${loginSessionId} and user_id=${binding.personId}
          and revoked_at is null and expires_at > clock_timestamp()
        for share nowait`;
      if (!login) return deny();
      const remaining = Math.floor(
        login.remaining_ms - (performance.now() - started),
      );
      if (remaining <= 0) return deny();
      active = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
    }
    const pin = await readScheduledPin(
      tx,
      binding,
      employee,
      nativeSessionId,
      true,
    );
    if (!pin) return deny();
    active.throwIfAborted();
    await send(pin, active);
  }
  return transaction
    ? run(transaction)
    : withDedicatedCallerTransaction(getDatabase(), run, signal);
}

/** Cold, owner-only persistent read. Missing/claim-only never creates or wakes. */
export async function getDEntryHistoryRootPin(
  context: RequestContext,
  input: unknown,
): Promise<DEntryHistoryRootPin | null> {
  const selection = DEntrySelectionInputSchema.extend({
    threadId: UuidSchema,
  }).parse(input);
  const identity = await resolveDEntryIdentity(context, selection, 'history');
  return readPin(getDatabase(), identity, true);
}

/** Pure current-authority read; no catalog root selection, boot or repair. */
export async function getDEntryNativeRootPin(
  context: RequestContext,
  input: unknown,
  options?: { runningSnapshot?: boolean; signal?: AbortSignal },
) {
  const read = async (proof?: SessionAuthorityRead) => {
    const identity = await requireDEntryNativeIdentity(context, input, proof);
    if (!identity.threadId) return deny();
    const sql = proof?.tx ?? getDatabase();
    const pin = await readPin(sql, identity);
    if (!pin) throw Error('NATIVE_QUERY_BINDING_UNAVAILABLE');
    if (options?.runningSnapshot) {
      const [running] = await sql<{ active: boolean }[]>`
      select exists (
        select 1 from person_virtual_machines
        where person_id=${identity.personId} and organization_id=${identity.organizationId}
          and vm_id=${pin.vmId} and phase='running' and lease_owner is null
      ) as active`;
      if (!running?.active) throw Error('NATIVE_QUERY_BINDING_UNAVAILABLE');
    }
    return pin;
  };
  if (!options?.signal) return read();
  let auditDenied: (() => Promise<void>) | undefined;
  try {
    return await withDatabaseShortRead(
      options.signal,
      (tx) =>
        read({
          tx,
          deferDenialAudit(record) {
            auditDenied = record;
          },
        }),
      getDatabase(),
    );
  } finally {
    // Keep the existing denial audit on its writer after the reader is free.
    await auditDenied?.();
  }
}

/** An active employee can manage its owned historical roots without opening
 * an archived thread or granting that thread execution. */
export async function requireDEntrySessionChangeRoot(
  context: RequestContext,
  selection: z.infer<typeof DEntrySelectionInputSchema> & { threadId: string },
) {
  const { threadId, ...employee } = selection;
  const identity = await requireDEntryNativeIdentity(context, employee);
  const sql = getDatabase();
  const pin = await readPin(
    sql,
    { ...identity, threadId },
    true,
    false,
    true,
    true,
  );
  if (!pin) return deny();
  const [vm] = await sql`select vm_id from person_virtual_machines
    where organization_id=${identity.organizationId} and person_id=${identity.personId}
      and vm_id=${pin.vmId}`;
  if (!vm) return deny();
  return pin;
}

async function readAccountSessionChangePin(
  sql: Sql | TransactionSql,
  identity: DEntryIdentity,
  host: DEntryAccountHostKey,
) {
  const root = await findAccountSessionChangePin(sql, identity, host);
  if (!root) return deny();
  return root;
}

async function findAccountSessionChangePin(
  sql: Sql | TransactionSql,
  identity: DEntryIdentity,
  host: DEntryAccountHostKey,
): Promise<(DEntryHistoryRootPin & { nativeWorkspaceId: string }) | undefined> {
  if (
    identity.organizationId !== host.organizationId ||
    identity.personId !== host.personId
  )
    return deny();
  const [origin] = await sql<DEntryEmployeeOriginRow[]>`
    select o.*, p.employee_revision, p.employee_version_id
    from allrice_d_entry_employee_sessions o
    join allrice_d_entry_employee_presets p on p.id=o.preset_id
    join allrice_chat_sessions s on s.id=o.thread_id and s.organization_id=o.organization_id
      and s.workspace_id=o.workspace_id and s.owner_id=o.person_id
      and s.employee_instance_id=o.employee_instance_id
    where o.thread_id=${identity.threadId} and o.vm_id=${host.vmId}
      and o.organization_id=${identity.organizationId} and o.workspace_id=${identity.workspaceId}
      and o.person_id=${identity.personId} and o.employee_instance_id=${identity.employeeInstanceId}
      and o.parent_native_session_id is null and s.visibility='private' and s.execution_generation='4.0'`;
  if (!origin || !identity.threadId) return;
  assertDEntryNativeDistribution(
    projectDEntryEmployeeOrigin(origin),
    origin.birth_artifact,
  );
  const { native_session_id, native_workspace_id, preset_id } = origin;
  return {
    identity,
    rootNativeSessionId: origin.native_session_id,
    nativeWorkspaceId: origin.native_workspace_id,
    rootOriginDigest:
      'sha256:' +
      createHash('sha256')
        .update(
          JSON.stringify({ native_session_id, native_workspace_id, preset_id }),
        )
        .digest('hex'),
    rootBindingRef: identity.threadId,
    vmId: host.vmId,
  };
}

export async function requireDEntryAccountSessionChangeRoot(
  context: RequestContext,
  selection: z.infer<typeof DEntrySelectionInputSchema> & { threadId: string },
  host: DEntryAccountHostKey,
  checkCarrier?: (tx: TransactionSql) => Promise<void>,
) {
  const current = await requireDEntryNativeIdentity(context, {
    workspaceId: selection.workspaceId,
    employeeInstanceId: selection.employeeInstanceId,
  });
  return getDatabase().begin(async (tx) => {
    await assertDEntryAccountHostWriter(tx, host, true);
    await checkCarrier?.(tx);
    return readAccountSessionChangePin(
      tx,
      { ...current, threadId: selection.threadId },
      host,
    );
  });
}

export class DEntryAccountMetadataConflict extends Error {
  constructor() {
    super('D_ENTRY_ACCOUNT_METADATA_CONFLICT');
  }
}

const accountMetadataWrites = new Map<string, Promise<void>>();

export type DEntryAccountMetadataAdmission = (() => Promise<void>) & {
  readonly loginExpiresAt?: number;
};
export type DEntryAccountMetadataResult = (
  { title: string } | { archived: boolean }
) & {
  acknowledge?: () => Promise<void>;
  prior?: true;
};

async function recordNativeSessionArchive(
  tx: TransactionSql,
  threadId: string,
) {
  await tx`
    insert into allrice_audit_events
      (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,occurred_at)
    select s.organization_id,s.workspace_id,s.owner_id,'session.archive_native_root',
      'chat_session',s.id,'recorded','native_archive_confirmed',s.archived_at
    from allrice_chat_sessions s where s.id=${threadId} and s.archived_at is not null
      and not exists (
        select 1 from allrice_audit_events e where e.organization_id=s.organization_id
          and e.workspace_id=s.workspace_id and e.actor_id=s.owner_id
          and e.resource_type='chat_session' and e.resource_id=s.id and e.occurred_at=s.archived_at
          and e.action in ('session.archive_native_root','session.retire_native_root')
      )`;
}

/** Serialize this root's native writes and projection reads on its Worker.
 * PostgreSQL fences the authority snapshots and the final projection only. */
export async function writeDEntryAccountSessionMetadata(
  context: RequestContext,
  selection: z.infer<typeof DEntrySelectionInputSchema> & { threadId: string },
  host: DEntryAccountHostKey,
  change: z.infer<typeof DEntrySessionChangeSchema>,
  signal: AbortSignal,
  invoke: (
    nativeSessionId: string,
    signal: AbortSignal,
    beforeNativeWrite: DEntryAccountMetadataAdmission,
  ) => Promise<
    | DEntryAccountMetadataResult
    | { activity: z.infer<typeof DEntrySessionActivitySchema>[] }
  >,
  jobId?: string,
  automaticTitle?: true,
) {
  const target = DEntrySelectionInputSchema.parse({
    workspaceId: selection.workspaceId,
    employeeInstanceId: selection.employeeInstanceId,
    threadId: selection.threadId,
  });
  const threadId = UuidSchema.parse(target.threadId);
  if (
    context.workspaceId !== null &&
    context.workspaceId !== target.workspaceId
  )
    return deny();
  const scope = { ...context, workspaceId: target.workspaceId };
  async function authorize(tx: TransactionSql, writing: boolean) {
    signal.throwIfAborted();
    await tx`set local lock_timeout = '500ms'`;
    await tx`set local statement_timeout = '1500ms'`;
    await tx`set local transaction_timeout = '1500ms'`;
    if (jobId) await assertDEntryAccountHostReader(tx, host, jobId, signal);
    else await assertDEntryAccountHostWriter(tx, host, true);
    const principal = await readContentPrincipal(scope, tx, true);
    if (!principal?.writable || principal.userId !== host.personId)
      return deny();
    const [employee] = await readCurrentEmployeeBindingTargets(
      scope,
      [
        {
          instanceId: target.employeeInstanceId,
          workspaceId: target.workspaceId,
        },
      ],
      tx,
      true,
    ).catch(async (error: unknown) => {
      if (
        'archived' in change &&
        error instanceof DataAccessError &&
        error.code === 'not_found'
      ) {
        const [archived] = await tx`select id from allrice_employee_instances
          where id=${target.employeeInstanceId} and organization_id=${scope.organizationId}
          and workspace_id=${target.workspaceId} and owner_id=${principal.userId}
          and archived_at is not null`;
        if (archived) throw new EmployeeInstanceError('instance_archived');
      }
      throw error;
    });
    if (!employee) return deny();
    const identity: DEntryIdentity = {
      organizationId: scope.organizationId,
      personId: principal.userId,
      workspaceId: target.workspaceId,
      employeeInstanceId: employee.id,
      employeeRevision: employee.revision,
      employeeVersionId: employee.source.employeeVersionId,
      threadId,
    };
    const { released } = await readDEntryOrganizationRelease(
      identity,
      tx,
      true,
    );
    if (!released) return deny();
    const [session] = await tx<
      {
        archived_at: Date | null;
        title: string;
        login_expires_at: Date | null;
      }[]
    >`
    select archived_at, title, (
      select expires_at from allrice_sessions where id=${scope.sessionId ?? null}
        and user_id=${identity.personId}
    ) login_expires_at from allrice_chat_sessions
    where id=${selection.threadId} and organization_id=${identity.organizationId}
      and workspace_id=${identity.workspaceId} and owner_id=${identity.personId}
      and employee_instance_id=${identity.employeeInstanceId} and execution_generation='4.0' and visibility='private'
      ${
        automaticTitle
          ? tx`and not exists (
        select 1 from allrice_d_entry_task_queue q
        where q.thread_id=${threadId} and q.organization_id=${identity.organizationId}
          and q.workspace_id=${identity.workspaceId} and q.person_id=${identity.personId}
          and q.vm_id=${host.vmId} and q.source='delegation' and q.input ? 'returnFileProofIds'
      )`
          : tx``
      }
    ${writing ? tx`for no key update` : tx`for share`}`;
    if (!session || ('title' in change && session.archived_at !== null))
      return deny();
    const root = await readAccountSessionChangePin(
      tx,
      { ...identity, threadId: selection.threadId },
      host,
    );
    signal.throwIfAborted();
    return { root, session };
  }
  async function run() {
    const sql = getDatabase();
    const original = await sql.begin((tx) => authorize(tx, false));
    const assertSame = (current: typeof original) => {
      if (
        !sameDEntryIdentity(current.root.identity, original.root.identity) ||
        current.root.rootOriginDigest !== original.root.rootOriginDigest ||
        current.session.title !== original.session.title ||
        current.session.archived_at?.getTime() !==
          original.session.archived_at?.getTime()
      )
        throw new DEntryAccountMetadataConflict();
    };
    signal.throwIfAborted();
    const changed = new AbortController();
    const active = AbortSignal.any([signal, changed.signal]);
    const loginExpiresAt = original.session.login_expires_at?.getTime();
    const expiry =
      loginExpiresAt === undefined
        ? undefined
        : setTimeout(
            () => changed.abort(new DataAccessError('authentication_required')),
            Math.max(0, Math.min(loginExpiresAt - Date.now(), 2_147_483_647)),
          ).unref();
    let feed:
      Awaited<ReturnType<typeof subscribeDEntryScopedChanges>> | undefined;
    async function beforeNativeWrite() {
      if (jobId && context.sessionId && !feed) {
        const authority = await import('./d-entry-authority.ts');
        feed = await authority.subscribeDEntryScopedChanges(
          original.root.identity,
          context.sessionId,
          active,
          () => changed.abort(new DataAccessError('authorization_denied')),
          (error) => changed.abort(error),
          target.threadId,
        );
      }
      assertSame(await sql.begin((tx) => authorize(tx, false)));
      await feed?.throughCommit(active);
      if (loginExpiresAt !== undefined && Date.now() >= loginExpiresAt)
        throw new DataAccessError('authentication_required');
      active.throwIfAborted();
    }
    const result = await invoke(
      original.root.rootNativeSessionId,
      active,
      Object.assign(beforeNativeWrite, { loginExpiresAt }),
    ).finally(async () => {
      clearTimeout(expiry);
      await feed?.close();
    });
    active.throwIfAborted();
    signal.throwIfAborted();
    if ('activity' in result) return result;
    await sql.begin(async (tx) => {
      const current = await authorize(tx, true);
      assertSame(current);
      const { identity } = current.root;
      const update =
        (result.prior || 'title' in change) && 'title' in result
          ? tx`title=${ChatSessionSchema.shape.title.parse(result.title)}`
          : (result.prior || 'archived' in change) && 'archived' in result
            ? tx`archived_at=case when ${result.archived} then coalesce(archived_at, clock_timestamp()) else null end,
           pinned_at=case when ${result.archived} then null else pinned_at end`
            : deny();
      await tx`update allrice_chat_sessions set ${update} where id=${selection.threadId}`;
      if (
        'archived' in result &&
        result.archived &&
        !current.session.archived_at
      ) {
        // Record the exact archive generation under the same Session lock.
        await recordNativeSessionArchive(tx, selection.threadId);
      }
      if ('title' in result && result.title !== current.session.title) {
        // The directory re-reads on commit. Authority observers only receive
        // the original identity/archive trigger, because a title grants no access.
        await tx`select pg_notify(${dEntrySessionTitleChannel}, jsonb_build_object(
        'schema', current_schema(), 'table', 'allrice_chat_sessions',
        'id', ${selection.threadId}::uuid, 'organizationId', ${identity.organizationId}::uuid,
        'workspaceId', ${identity.workspaceId}::uuid, 'personId', ${identity.personId}::uuid
      )::text)`;
      }
      signal.throwIfAborted();
      return null;
    });
    // The native root stays fenced against a different operation until the
    // Guest observes acknowledgement of this committed business projection.
    await result.acknowledge?.().catch(() => {});
    if (result.prior) throw new DEntryAccountMetadataConflict();
    return null;
  }
  const key = host.vmId + ':' + selection.threadId;
  const previous = accountMetadataWrites.get(key);
  const operation = previous ? previous.then(run) : run();
  const settled = operation.then(
    () => {},
    () => {},
  );
  accountMetadataWrites.set(key, settled);
  void settled.then(() => {
    if (accountMetadataWrites.get(key) === settled)
      accountMetadataWrites.delete(key);
  });
  return operation;
}

/** Archive only the business record after the active Guest cannot supply its
 * root. Recheck the physical Host, login and exact thread at commit time. */
export async function archiveUnavailableDEntryAccountSession(
  context: RequestContext,
  selection: z.infer<typeof DEntrySelectionInputSchema> & { threadId: string },
  host: DEntryAccountHostKey,
  jobId: string,
  signal: AbortSignal,
  confirmMissing: (root: {
    rootNativeSessionId: string;
    nativeWorkspaceId: string;
  }) => Promise<boolean>,
) {
  const scope = { ...context, workspaceId: selection.workspaceId };
  if (!context.sessionId || context.workspaceId !== scope.workspaceId)
    return deny();
  const identity = await requireDEntryNativeIdentity(context, {
    workspaceId: selection.workspaceId,
    employeeInstanceId: selection.employeeInstanceId,
  });
  const read = async (tx: TransactionSql, locking: boolean) => {
    await tx`set local lock_timeout = '500ms'`;
    await tx`set local statement_timeout = '1500ms'`;
    await assertDEntryAccountHostReader(tx, host, jobId, signal);
    const principal = await readContentPrincipal(scope, tx, true);
    if (!principal?.writable || principal.userId !== identity.personId)
      return deny();
    const employee = await getEmployeeInstance(
      scope,
      identity.employeeInstanceId,
      tx,
    );
    const locked = await resolveEmployeeSessionInstance(
      scope,
      employee.assignmentId,
      employee.id,
      tx,
    );
    if (
      locked.revision !== identity.employeeRevision ||
      locked.source.employeeVersionId !== identity.employeeVersionId ||
      !(await readDEntryOrganizationRelease(identity, tx, true)).released
    )
      return deny();
    const [session] = await tx<
      {
        version: string;
        archived_at: Date | null;
        prior_disk_purged: boolean;
      }[]
    >`
      select s.xmin::text as version, s.archived_at,
        ${accountThreadOnPurgedPriorDisk(tx)} as prior_disk_purged
      from allrice_chat_sessions s
      join person_virtual_machines v on v.person_id=s.owner_id
        and v.organization_id=s.organization_id and v.vm_id=${host.vmId}
      where s.id=${selection.threadId} and s.organization_id=${identity.organizationId}
        and s.workspace_id=${identity.workspaceId} and s.owner_id=${identity.personId}
        and s.employee_instance_id=${identity.employeeInstanceId}
        and s.execution_generation='4.0' and s.visibility='private'
      ${locking ? tx`for no key update of s` : tx`for share of s`}`;
    if (!session) return deny();
    const root = await findAccountSessionChangePin(
      tx,
      { ...identity, threadId: selection.threadId },
      host,
    );
    if (!root && !session.archived_at && !session.prior_disk_purged)
      return deny();
    signal.throwIfAborted();
    return { session, root };
  };
  const sql = getDatabase();
  const original = await sql.begin((tx) => read(tx, false));
  if (original.session.archived_at) return;
  if (original.root && !(await confirmMissing(original.root))) return deny();
  await sql.begin(async (tx) => {
    const current = await read(tx, true);
    if (current.session.archived_at) return;
    if (
      current.session.version !== original.session.version ||
      current.root?.rootOriginDigest !== original.root?.rootOriginDigest
    )
      return deny();
    // The directory uses the same archive timestamp for both operations.
    // Keep the root-loss reason in the existing audit ledger, atomically.
    await tx`with retired as (
      update allrice_chat_sessions set archived_at=clock_timestamp(), pinned_at=null
      where id=${selection.threadId} returning archived_at
    )
    insert into allrice_audit_events
      (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,occurred_at)
    select ${identity.organizationId},${identity.workspaceId},${identity.personId},
      'session.retire_native_root','chat_session',${selection.threadId},'recorded','native_root_unavailable',archived_at
    from retired`;
    signal.throwIfAborted();
  });
}

async function lockRunningVm(
  tx: TransactionSql,
  binding: Omit<
    z.infer<typeof hostSchema>['binding'],
    'personId' | 'organizationId'
  >,
  identity: Pick<DEntryIdentity, 'personId' | 'organizationId'>,
) {
  const [vm] = await tx`select vm_id from person_virtual_machines
    where person_id=${identity.personId} and organization_id=${identity.organizationId}
      and vm_id=${binding.vmId} and instance_id=${binding.instanceId}
      and lease_epoch=${binding.leaseEpoch} and phase='running' for share`;
  if (!vm) return deny();
}

export function isDEntryNativeTitleRetryable(error: unknown) {
  return (
    error instanceof EmployeeAccessBusyError ||
    (error instanceof Error &&
      'code' in error &&
      (error.code === '57014' ||
        error.code === '55P03' ||
        error.code === '40P01' ||
        error.code === 'CONNECTION_CLOSED'))
  );
}

/** Copy the current native projection into the registered business thread.
 * A row-version compare-and-swap prevents a late read from reverting a newer
 * native rename across pages. Never hold DB locks while reading the Guest. */
type MetadataBinding = Pick<
  z.infer<typeof hostSchema>['binding'],
  'instanceId' | 'leaseEpoch'
>;

export function syncDEntryNativeRootTitle(
  context: RequestContext,
  root: DEntryHistoryRootPin,
  binding: MetadataBinding,
  readTitle: (signal: AbortSignal) => Promise<string | undefined>,
  signal: AbortSignal,
  includeArchived = false,
) {
  return syncDEntryNativeRootMetadata(
    context,
    root,
    binding,
    'title',
    includeArchived,
    async (active) => {
      const title = ChatSessionSchema.shape.title
        .optional()
        .parse(await readTitle(active));
      return title ? { title } : undefined;
    },
    signal,
  );
}

export async function syncDEntryNativeRootArchive(
  context: RequestContext,
  root: DEntryHistoryRootPin,
  binding: MetadataBinding,
  readArchived: (signal: AbortSignal) => Promise<boolean>,
  signal: AbortSignal,
) {
  await syncDEntryNativeRootMetadata(
    context,
    root,
    binding,
    'archive',
    true,
    async (active) => ({
      archived: await readArchived(active),
    }),
    signal,
  );
}

async function syncDEntryNativeRootMetadata(
  context: RequestContext,
  root: DEntryHistoryRootPin,
  binding: MetadataBinding,
  field: 'title' | 'archive',
  includeArchived: boolean,
  readMetadata: (
    signal: AbortSignal,
  ) => Promise<{ title: string } | { archived: boolean } | undefined>,
  signal: AbortSignal,
) {
  const { identity } = root;
  if (
    !identity.threadId ||
    context.organizationId !== identity.organizationId ||
    (context.workspaceId !== null &&
      context.workspaceId !== identity.workspaceId) ||
    context.actor.type !== 'user' ||
    context.actor.id !== identity.personId
  )
    return deny();
  const scope = { ...context, workspaceId: identity.workspaceId };
  const sql = getDatabase();
  const row = (db: Sql | TransactionSql, lock = false) => db<
    {
      version: string;
      title: string;
      employee_assignment_id: string;
      d_entry_native_root: unknown;
    }[]
  >`select xmin::text as version, title, employee_assignment_id, d_entry_native_root
    from allrice_chat_sessions where id=${identity.threadId}
      and organization_id=${identity.organizationId} and workspace_id=${identity.workspaceId}
      and owner_id=${identity.personId}
      and coalesce(employee_instance_id,employee_assignment_id)=${identity.employeeInstanceId}
      and execution_generation='4.0' and visibility='private'
      and (${includeArchived} or archived_at is null)
    ${lock ? db`for no key update` : db``}`;
  const ensureRoot = (value: unknown) => {
    const pin = projectPin(value, identity);
    if (
      pin.rootOriginDigest !== root.rootOriginDigest ||
      pin.rootNativeSessionId !== root.rootNativeSessionId ||
      pin.rootBindingRef !== root.rootBindingRef ||
      pin.vmId !== root.vmId
    )
      deny();
  };

  while (true) {
    signal.throwIfAborted();
    const [before] = await sql.begin('read only', async (tx) => {
      await tx`set local lock_timeout = '500ms'`;
      await tx`set local statement_timeout = '1500ms'`;
      signal.throwIfAborted();
      return row(tx);
    });
    signal.throwIfAborted();
    if (!before) return deny();
    ensureRoot(before.d_entry_native_root);
    const metadata = await readMetadata(signal);
    signal.throwIfAborted();
    if (!metadata) return false;

    const applied = await employeeAccessTransaction(
      sql,
      async (tx) => {
        signal.throwIfAborted();
        // A title is a projection. Its locks must not hold page handoff open.
        await tx`set local lock_timeout = '500ms'`;
        await tx`set local statement_timeout = '1500ms'`;
        const employee = await resolveEmployeeSessionInstance(
          scope,
          before.employee_assignment_id,
          identity.employeeInstanceId,
          tx,
        );
        if (
          employee.revision !== identity.employeeRevision ||
          employee.source.employeeVersionId !== identity.employeeVersionId
        )
          return deny();
        const [locked] = await row(tx, true);
        if (!locked) return deny();
        ensureRoot(locked.d_entry_native_root);
        if (locked.version !== before.version) return false;
        const { released } = await readDEntryOrganizationRelease(
          identity,
          tx,
          true,
        );
        if (!released) return deny();
        await lockRunningVm(tx, { ...binding, vmId: root.vmId }, identity);
        signal.throwIfAborted();
        // Even a rename back to the stored title fences older observations.
        const update =
          'title' in metadata
            ? tx`title=${metadata.title}`
            : tx`archived_at=case when ${metadata.archived} then coalesce(archived_at, clock_timestamp()) else null end,
               pinned_at=case when ${metadata.archived} then null else pinned_at end`;
        const [written] = await tx`update allrice_chat_sessions set ${update}
          where id=${identity.threadId} returning id`;
        if (!written) return deny();
        if ('archived' in metadata && metadata.archived)
          await recordNativeSessionArchive(
            tx,
            UuidSchema.parse(identity.threadId),
          );
        signal.throwIfAborted();
        return {
          titleChanged: 'title' in metadata && metadata.title !== before.title,
        };
      },
      {
        retryLockBusy: () => !signal.aborted,
        retryDeadlock: true,
        retrySite:
          field === 'title' ? 'd_entry_native_title' : 'd_entry_native_archive',
      },
    ).catch((error: unknown) => {
      signal.throwIfAborted();
      throw error;
    });
    if (applied) return applied.titleChanged;
  }
}

async function findPageRoot(
  sql: Sql | TransactionSql,
  identity: DEntryIdentity,
  vmId: string,
  nativeSessionId: string,
  includeTitle = false,
) {
  const [row] =
    await sql`select id,d_entry_native_root ${includeTitle ? sql`,title` : sql``} from allrice_chat_sessions
    where organization_id=${identity.organizationId} and workspace_id=${identity.workspaceId}
      and owner_id=${identity.personId} and visibility='private'
      and coalesce(employee_instance_id,employee_assignment_id)=${identity.employeeInstanceId}
      and execution_generation='4.0' and archived_at is null and d_entry_native_root is not null
      and d_entry_native_root#>>'{host,binding,vmId}'=${vmId}
      and d_entry_native_root->>'nativeSessionId'=${nativeSessionId}`;
  return (
    row && {
      ...projectPin(row.d_entry_native_root, { ...identity, threadId: row.id }),
      ...(includeTitle &&
        typeof row.title === 'string' && { sessionTitle: row.title }),
    }
  );
}

/** Schedule catalog discovery intersects one batched set of native addresses
 * with current login, release, employee, business root and disk authority. */
export async function readDEntryPageScheduleRoster(
  context: RequestContext,
  signal: AbortSignal,
  options?: {
    vmId: string;
    sessions: readonly { employeeId: string; nativeSessionId: string }[];
  },
) {
  if (!context.sessionId || context.actor.type !== 'user') return deny();
  const owner = {
    personId: context.actor.id,
    organizationId: context.organizationId,
  };
  return withDatabaseShortRead(
    signal,
    async (tx) => {
      if (!(await readDEntryOrganizationRelease(owner, tx)).released)
        return deny();
      const roster = await readPersonAutomationRosterInTransaction(
        context,
        signal,
        tx,
      );
      const byEmployee = new Map(
        roster.map(({ identity }) => [identity.employeeInstanceId, identity]),
      );
      const roots = new Map<
        string,
        ReturnType<typeof projectPin> & { sessionTitle: string }
      >();
      if (!options?.sessions.length) return { roster, roots };
      const rows = await tx<
        {
          id: string;
          title: string;
          workspace_id: string;
          employee_id: string;
          native_id: string;
          root: unknown;
        }[]
      >`
      select s.id,s.title,s.d_entry_native_root as root,
        s.workspace_id,wanted.employee_id,wanted.native_id
      from jsonb_to_recordset(${tx.json(
        options.sessions.map(({ employeeId, nativeSessionId }) => ({
          employee_id: employeeId,
          native_id: nativeSessionId,
        })),
      )}::jsonb) wanted(employee_id uuid,native_id text)
      join allrice_chat_sessions s on coalesce(s.employee_instance_id,s.employee_assignment_id)=wanted.employee_id
        and s.d_entry_native_root->>'nativeSessionId'=wanted.native_id
      join person_virtual_machines v on v.person_id=s.owner_id
        and v.organization_id=s.organization_id and v.vm_id=${options.vmId}
        and v.disk_retained and v.phase<>'deleted'
      where s.organization_id=${owner.organizationId} and s.owner_id=${owner.personId}
        and s.visibility='private' and s.execution_generation='4.0' and s.archived_at is null
        and s.d_entry_native_root#>>'{host,binding,vmId}'=v.vm_id::text
        and (${accountThreadRootOnDisk(tx)} or not ${accountThreadRootRecorded(tx)})`;
      for (const {
        id,
        title,
        workspace_id,
        employee_id,
        native_id,
        root,
      } of rows) {
        const identity = byEmployee.get(employee_id);
        if (!identity || identity.workspaceId !== workspace_id) continue;
        const pin = projectPin(root, { ...identity, threadId: id });
        if (pin.rootNativeSessionId !== native_id || pin.vmId !== options.vmId)
          return deny();
        assertDEntryBirthGeneration(
          resolveDEntryNativeBirthDigest(
            { ...pin.identity, vmId: pin.vmId },
            pin.rootOriginDigest,
            pinSchema.parse(root).birthArtifact,
          )?.birthGeneration,
        );
        const key = JSON.stringify([employee_id, native_id]);
        if (roots.has(key)) return deny();
        roots.set(key, { ...pin, sessionTitle: title });
      }
      signal.throwIfAborted();
      return { roster, roots };
    },
    getDatabase(),
    { repeatableRead: true },
  );
}

/** Resolve a registered native root for page reuse or prompt admission. */
export async function getDEntryPageNativeRoot(
  context: RequestContext,
  identity: DEntryIdentity,
  vmId: string,
  nativeSessionId: string,
  options?: { includeTitle?: boolean },
): Promise<
  | (Awaited<ReturnType<typeof getDEntryNativeRootPin>> & {
      sessionTitle?: string;
    })
  | undefined
> {
  const current = await requireDEntryNativeIdentity(context, {
    workspaceId: identity.workspaceId,
    employeeInstanceId: identity.employeeInstanceId,
    ...(identity.threadId && { threadId: identity.threadId }),
  });
  if (!sameDEntryIdentity(identity, current)) return deny();
  const registered = await findPageRoot(
    getDatabase(),
    identity,
    vmId,
    nativeSessionId,
    options?.includeTitle,
  );
  if (!registered) return;
  const currentPin = await getDEntryNativeRootPin(context, {
    workspaceId: identity.workspaceId,
    employeeInstanceId: identity.employeeInstanceId,
    threadId: registered.identity.threadId,
  });
  if (!options?.includeTitle) return currentPin;
  if (currentPin.rootOriginDigest !== registered.rootOriginDigest)
    return deny();
  return { ...currentPin, sessionTitle: registered.sessionTitle };
}

/** Store a confirmed native create/fork reply against the same existing owner
 * records. Both the claim and its result commit with the new private thread. */
export async function registerDEntryPageNativeRoot(
  context: RequestContext,
  identity: DEntryIdentity,
  receipt: DEntryNativeRootCreation & { forkSource?: DEntryPageForkSource },
  signal: AbortSignal,
) {
  const host = hostSchema.parse(receipt.host);
  const birthArtifact =
    receipt.birthArtifact &&
    DEntryNativeBirthArtifactSchema.parse(receipt.birthArtifact);
  assertDEntryBirthGeneration(birthArtifact?.birthGeneration);
  const { binding } = host;
  const { forkSource } = receipt;
  const nativeSessionId = z
    .string()
    .min(1)
    .max(256)
    .parse(receipt.nativeSessionId);
  if (
    context.actor.type !== 'user' ||
    context.actor.id !== identity.personId ||
    context.organizationId !== identity.organizationId ||
    context.workspaceId !== identity.workspaceId ||
    binding.personId !== identity.personId ||
    binding.organizationId !== identity.organizationId ||
    forkSource?.nativeSessionId === nativeSessionId
  )
    return deny();
  signal.throwIfAborted();
  return getDatabase().begin(async (tx) => {
    if (!(await readContentPrincipal(context, tx, 'update_user'))?.writable)
      return deny();
    const employee = await getEmployeeInstance(
      context,
      identity.employeeInstanceId,
      tx,
    );
    const instance = await resolveEmployeeSessionInstance(
      context,
      employee.assignmentId,
      employee.id,
      tx,
    );
    if (
      instance.revision !== identity.employeeRevision ||
      instance.source.employeeVersionId !== identity.employeeVersionId
    )
      return deny();
    if (
      identity.threadId &&
      !(
        await tx`select id from allrice_chat_sessions
      where id=${identity.threadId} and owner_id=${identity.personId}
        and organization_id=${identity.organizationId} and workspace_id=${identity.workspaceId}
        and coalesce(employee_instance_id,employee_assignment_id)=${instance.id}
        and execution_generation='4.0' and archived_at is null for share`
      ).length
    )
      return deny();
    const { policy, released } = await readDEntryOrganizationRelease(
      identity,
      tx,
      true,
    );
    if (!released) return deny();
    await lockRunningVm(tx, binding, identity);
    signal.throwIfAborted();
    if (forkSource) {
      const expected = forkSource.root;
      const [row] =
        await tx`select d_entry_native_root from allrice_chat_sessions
        where id=${expected.identity.threadId} and organization_id=${identity.organizationId}
          and workspace_id=${identity.workspaceId} and owner_id=${identity.personId}
          and coalesce(employee_instance_id,employee_assignment_id)=${instance.id}
          and visibility='private' and execution_generation='4.0' and archived_at is null
          and d_entry_native_root is not null for share`;
      if (!row) return deny();
      const current = projectPin(row.d_entry_native_root, {
        ...identity,
        threadId: expected.identity.threadId,
      });
      if (
        current.vmId !== binding.vmId ||
        current.rootNativeSessionId !== expected.rootNativeSessionId ||
        current.rootOriginDigest !== expected.rootOriginDigest ||
        current.rootBindingRef !== expected.rootBindingRef
      )
        return deny();
    }
    const forkedFromNativeSessionId = forkSource?.nativeSessionId;
    const existing = await findPageRoot(
      tx,
      identity,
      binding.vmId,
      nativeSessionId,
    );
    if (existing) {
      if (
        forkSource &&
        forkedFromNativeSessionId !== existing.forkedFromNativeSessionId
      )
        return deny();
      const [row] =
        await tx`select id,employee_assignment_id,employee_version_id,title,
        created_at,updated_at,pinned_at from allrice_chat_sessions
        where id=${existing.identity.threadId} and organization_id=${identity.organizationId}
          and workspace_id=${identity.workspaceId} and owner_id=${identity.personId}
          and coalesce(employee_instance_id,employee_assignment_id)=${identity.employeeInstanceId}
          and execution_generation='4.0' and visibility='private' and archived_at is null for share`;
      if (!row) return deny();
      const thread = ChatSessionSchema.parse({
        id: row.id,
        ownerId: identity.personId,
        organizationId: identity.organizationId,
        workspaceId: identity.workspaceId,
        employeeInstanceId: identity.employeeInstanceId,
        employeeAssignmentId: row.employee_assignment_id,
        employeeVersionId: row.employee_version_id,
        title: row.title,
        visibility: 'private',
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
        archivedAt: null,
        pinnedAt: row.pinned_at?.toISOString() ?? null,
      });
      return { ...existing, thread };
    }
    const thread = await createAssignedChatSession(
      context,
      {
        workspaceId: identity.workspaceId,
        employeeInstanceId: instance.id,
        employeeAssignmentId: instance.assignmentId,
        title: dEntryNewSessionTitle,
      },
      { executionGeneration: '4.0' },
      tx,
    );
    const claim = claimSchema.parse({
      schemaVersion: 1,
      identity: { ...identity, threadId: thread.id },
      host,
      operationId: randomUUID(),
      releaseRevision: policy.revision,
      ...(birthArtifact && { birthArtifact }),
      ...(forkedFromNativeSessionId && { forkedFromNativeSessionId }),
    });
    const pin = pinSchema.parse({ ...claim, nativeSessionId });
    await tx`update allrice_chat_sessions set d_entry_native_root_claim=${tx.json(claim)} where id=${thread.id}`;
    await tx`update allrice_chat_sessions set d_entry_native_root=${tx.json(pin)} where id=${thread.id}`;
    await tx`insert into allrice_audit_events
      (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,request_id,metadata)
      values(${identity.organizationId},${identity.workspaceId},${identity.personId},'d_entry_root.bind',
        'chat_session',${thread.id},'recorded',${forkSource ? 'host_native_fork' : 'host_native_create'},
        ${context.requestId},${tx.json({ operationId: claim.operationId, releaseRevision: policy.revision })})`;
    signal.throwIfAborted();
    return { ...projectPin(pin, claim.identity), thread };
  });
}

/** Host-only storage producer. Commit an immutable at-most-once claim BEFORE
 * dispatch. A missing result is unknown, never permission to create again,
 * including the same operationId after a lost commit/reply ACK. No Agent
 * lifecycle, retry, TTL, Run/Job or recovery policy is introduced. */
export async function ensureDEntryNativeRoot(
  context: RequestContext,
  input: unknown,
  expected: DEntryIdentity,
  creation: {
    operationId: string;
    host: DEntryNativeRootCreation['host'];
    birthArtifact?: DEntryNativeBirthArtifact;
    signal: AbortSignal;
    create(signal: AbortSignal): Promise<DEntryNativeRootCreation>;
  },
) {
  const selection = DEntrySelectionInputSchema.extend({
    threadId: UuidSchema,
  }).parse(input);
  const operationId = UuidSchema.parse(creation.operationId);
  const host = hostSchema.parse(creation.host);
  const birthArtifact =
    creation.birthArtifact &&
    DEntryNativeBirthArtifactSchema.parse(creation.birthArtifact);
  const scope = { ...context, workspaceId: selection.workspaceId };
  const current = await requireDEntryNativeIdentity(scope, selection);
  if (
    !sameDEntryIdentity(current, expected) ||
    host.binding.organizationId !== current.organizationId ||
    host.binding.personId !== current.personId
  )
    return deny();
  const active = creation.signal;
  active.throwIfAborted();
  const identity = await requireDEntryNativeIdentity(scope, selection);
  if (!sameDEntryIdentity(identity, expected)) return deny();
  const existing = await readPin(getDatabase(), identity);
  if (existing) {
    if (existing.vmId !== host.binding.vmId) return deny();
    return existing;
  }
  assertDEntryBirthGeneration(birthArtifact?.birthGeneration);
  // Current identity → assignment → instance → Session → release locks.
  // Both short transactions recheck authority; neither holds a business
  // pool slot/identity lock across the native call or its real close join.
  const lockCurrent = async (tx: TransactionSql) => {
    const [before] =
      await tx`select employee_assignment_id from allrice_chat_sessions
  where id=${identity.threadId} and organization_id=${identity.organizationId}
    and workspace_id=${identity.workspaceId} and owner_id=${identity.personId}`;
    if (!before) return deny();
    const instance = await resolveEmployeeSessionInstance(
      scope,
      before.employee_assignment_id,
      identity.employeeInstanceId,
      tx,
    );
    if (
      instance.revision !== identity.employeeRevision ||
      instance.source.employeeVersionId !== identity.employeeVersionId
    )
      return deny();
    const [thread] =
      await tx`select id,d_entry_native_root_claim,d_entry_native_root from allrice_chat_sessions
  where id=${identity.threadId} and organization_id=${identity.organizationId}
    and workspace_id=${identity.workspaceId} and owner_id=${identity.personId}
    and employee_assignment_id=${instance.assignmentId}
    and coalesce(employee_instance_id,employee_assignment_id)=${identity.employeeInstanceId}
    and execution_generation='4.0' and native_root_origin is null and archived_at is null
  for update`;
    if (!thread) return deny();
    const { policy, released } = await readDEntryOrganizationRelease(
      identity,
      tx,
      true,
    );
    if (!released) return deny();
    active.throwIfAborted();
    return { thread, policy };
  };
  // A begin/COMMIT rejection is not proof of rollback. Never dispatch
  // unless this very transaction's success ACK has reached the caller.
  const claim = await getDatabase().begin(async (tx) => {
    const { thread, policy } = await lockCurrent(tx);
    if (thread.d_entry_native_root_claim != null)
      throw Error('D_ENTRY_ROOT_CREATION_UNCONFIRMED');
    const value = claimSchema.parse({
      schemaVersion: 1,
      identity,
      host,
      operationId,
      releaseRevision: policy.revision,
      ...(birthArtifact && { birthArtifact }),
    });
    const [written] =
      await tx`update allrice_chat_sessions set d_entry_native_root_claim=${tx.json(value)}
      where id=${identity.threadId} and d_entry_native_root_claim is null returning id`;
    if (!written) return deny();
    return value;
  });
  active.throwIfAborted();
  // Only this original callback can supply the actual host creation fact.
  // An equal JSON claim on a later request is NOT a creation receipt.
  const receipt = await creation.create(active);
  active.throwIfAborted();
  if (
    JSON.stringify(hostSchema.parse(receipt.host)) !==
      JSON.stringify(claim.host) ||
    (birthArtifact &&
      nativeRootDigest(receipt.birthArtifact ?? null) !==
        nativeRootDigest(birthArtifact))
  )
    return deny();
  return getDatabase().begin(async (tx) => {
    const { thread, policy } = await lockCurrent(tx);
    if (thread.d_entry_native_root != null) return deny();
    const pin = pinSchema.parse({
      ...claim,
      nativeSessionId: receipt.nativeSessionId,
    });
    projectPin(pin, identity); // Also binds the receipt's person/organization.
    const [written] =
      await tx`update allrice_chat_sessions set d_entry_native_root=${tx.json(pin)}
  where id=${identity.threadId} and d_entry_native_root is null
    and d_entry_native_root_claim=${tx.json(claim)} returning id`;
    if (!written) return deny();
    await tx`insert into allrice_audit_events
  (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,request_id,metadata)
  values(${identity.organizationId},${identity.workspaceId},${identity.personId},'d_entry_root.bind',
    'chat_session',${identity.threadId},'recorded','host_native_create',${context.requestId},
    ${tx.json({ operationId, releaseRevision: policy.revision })})`;
    return projectPin(pin, identity);
  });
}
