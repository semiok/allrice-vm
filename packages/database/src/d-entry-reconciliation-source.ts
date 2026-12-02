import { createHash, randomUUID } from 'node:crypto';
import {
  CloudCommandSchema,
  RuntimeActionBindingSchema,
  StorageObjectSchema,
  UuidSchema,
  type StoragePort,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { z } from 'zod';
import { readArtifactBytes } from './artifact-review.ts';
import { checkCloudBindingAuthority } from './cloud-authority.ts';
import {
  assertDEntryOperationLease,
  type DEntryOperationLease,
} from './d-entry-operation-lease.ts';
import { readDEntryOperationInputFile } from './d-entry-operation-files.ts';
import { withDEntryToolOperationPolicy } from './d-entry-tool-operation.ts';
import {
  createRuntimePolicyAdmission,
  RuntimePolicyError,
  runtimePolicyDigest,
} from './runtime-policy.ts';

const exportInput = z.strictObject({
  artifactId: UuidSchema,
  fileName: z.string().trim().min(1).max(120),
  parentObjectId: UuidSchema.optional(),
});
const publishedArtifacts = z.array(
  z.strictObject({
    object: StorageObjectSchema,
    versionId: UuidSchema,
    fileName: z.string(),
  }),
);
const stoppedResult = z.object({
  stopped: z.literal(true),
  reason: z.literal('completed'),
  exitCode: z.literal(0),
  containerId: z.string().regex(/^[0-9a-f]{64}$/),
  imageDigest: z.string(),
  artifacts: z.array(z.object({ path: z.string(), contentBase64: z.string() })),
});

/** An export derives from the original, settled cloud result of this exact
 * A5 Run. Possession of an artifact ID or matching JSON bytes grants nothing. */
export async function readDEntryReconciliationSource(
  tx: TransactionSql,
  input: { lease: DEntryOperationLease; arguments: unknown },
  storage: StoragePort,
) {
  const { lease } = input;
  const query = exportInput.parse(input.arguments);
  const denied = () =>
    new RuntimePolicyError('reconciliation_source_unavailable');
  await assertDEntryOperationLease(tx, lease);
  return withDEntryToolOperationPolicy(
    tx,
    lease.binding,
    randomUUID(),
    async ({ claim }) => {
      if (
        claim.tool !== 'workspace.reconciliation.export' ||
        claim.argumentsDigest !== runtimePolicyDigest(input.arguments)
      )
        throw denied();
      const { organizationId, workspaceId, personId, threadId } = claim.session;
      const { runId, rootRunId } = lease.binding.task;
      const [source] = await tx<
        {
          binding: unknown;
          payload: unknown;
          artifacts: unknown;
          outcome: unknown;
          container_id: string;
          object_id: string;
          checksum: string;
        }[]
      >`
        select i.binding,i.payload,a.artifacts,a.outcome,a.container_id,
          v.object_id,o.checksum
        from allrice_workbench_artifacts w
        join allrice_deliverable_versions v on v.id=w.version_id
          and v.organization_id=w.organization_id and v.workspace_id=w.workspace_id and v.owner_id=w.owner_id
        join allrice_storage_objects o on o.id=v.object_id and o.owner_id=v.owner_id
          and o.organization_id=v.organization_id and o.workspace_id=v.workspace_id
        join allrice_cloud_execution_inputs i on i.operation_id::text=w.provenance->>'operationId'
          and i.organization_id=w.organization_id and i.workspace_id=w.workspace_id
          and i.owner_id=w.owner_id and i.run_id=w.run_id and i.job_id is null and i.a5_call_id is not null
        join allrice_runtime_operations op on op.id=i.operation_id and op.run_id=i.run_id
          and op.organization_id=i.organization_id and op.workspace_id=i.workspace_id
          and op.root_run_id=${rootRunId} and op.snapshot->'binding'=i.binding
          and op.snapshot->>'status'='succeeded' and op.snapshot->>'cancelRequestId' is null
        join allrice_cloud_execution_attempts a on a.operation_id=i.operation_id
          and a.cleanup_confirmed_at is not null and a.container_id is not null
        join allrice_run_events e on e.id=i.a5_call_id and e.run_id=i.run_id
          and e.organization_id=i.organization_id and e.workspace_id=i.workspace_id
          and e.event_type='harness.native' and e.payload->>'tool'='cloud.process.execute'
          and e.payload->>'source'='dsh-native-tool-operation-v1' and e.payload->>'kind'='claim'
        where w.version_id=${query.artifactId} and w.run_id=${runId}
          and w.organization_id=${organizationId} and w.workspace_id=${workspaceId}
          and w.owner_id=${personId} and w.provenance->>'kind'='tool_result'
          and w.request_id='cloud:' || i.operation_id::text || ':reconciliation.json'
          and v.session_id=${threadId} and v.format='json'
          and o.media_type='application/json'
        for share of w,v,o,op,a,e`;
      if (!source) throw denied();
      const binding = RuntimeActionBindingSchema.parse(source.binding);
      const payload = CloudCommandSchema.parse(source.payload);
      const journal = stoppedResult.parse(source.outcome);
      const recorded = publishedArtifacts.parse(source.artifacts);
      const object = await readDEntryOperationInputFile(tx, claim.session, {
        objectId: source.object_id,
        checksum: source.checksum,
      });
      const output = payload.arguments.outputs.find(
        (output) =>
          output.path === 'reconciliation.json' && output.format === 'json',
      );
      const files = journal.artifacts.filter(
        ({ path }) => path === output?.path,
      );
      if (
        binding.policy.source !== 'd-entry-a5' ||
        binding.task.chatSessionId !== threadId ||
        journal.containerId !== source.container_id ||
        journal.imageDigest !== payload.imageDigest ||
        files.length !== 1 ||
        !recorded.some(
          ({ object: saved, versionId }) =>
            saved.id === object.id &&
            saved.checksum === object.checksum &&
            saved.sizeBytes === object.sizeBytes &&
            versionId === query.artifactId,
        ) ||
        object.sizeBytes > 2_000_000 ||
        files[0]!.contentBase64.length > Math.ceil(object.sizeBytes / 3) * 4
      )
        throw denied();
      const principal = {
        actor: { type: 'user' as const, id: personId },
        organizationId,
        workspaceId,
        requestId: randomUUID(),
      };
      const admit = createRuntimePolicyAdmission({
        context: principal,
        resolveCurrentBinding: async ({ transaction, binding: current }) =>
          (await checkCloudBindingAuthority(transaction, principal, current))
            .binding,
      });
      await admit({
        transaction: tx,
        binding,
        phase: 'heartbeat',
        now: new Date(),
      });
      const bytes = Buffer.from(files[0]!.contentBase64, 'base64');
      if (
        bytes.length !== object.sizeBytes ||
        bytes.toString('base64') !== files[0]!.contentBase64 ||
        'sha256:' + createHash('sha256').update(bytes).digest('hex') !==
          object.checksum
      )
        throw denied();
      const stored = await readArtifactBytes(storage, object, 2_000_000);
      if (!bytes.equals(stored)) throw denied();
      await assertDEntryOperationLease(tx, lease);
      return { object, query, bytes, operationId: binding.attempt.operationId };
    },
  );
}
