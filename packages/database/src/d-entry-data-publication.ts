import { createHash } from 'node:crypto';
import {
  StorageObjectSchema,
  makeObjectKey,
  type DeliveryFormat,
  type StoragePort,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { readArtifact, readArtifactBytes } from './artifact-review.ts';
import { cloudStableId } from './cloud-execution.ts';
import { lockWorkspaceStorageQuota } from './core/storage-quota.ts';
import {
  withDEntryDataAction,
  type DEntryDataAction,
  type DEntryDataTool,
} from './d-entry-data-action.ts';
import { registerDEntryDataExport } from './execution/tool-broker.ts';
import { assertExplicitOutputParent } from './project-output-parent.ts';
import {
  RuntimePolicyError,
  runtimePolicyDigest,
} from './runtime-policy-digest.ts';

type RenderedData = {
  fileName: string;
  format: DeliveryFormat;
  mediaType: string;
  bytes: Uint8Array;
  parentObjectId?: string;
  changeSummary?: string;
};

/** The same private version/CAS path applies with or without the Workbench
 * UI. The native call's exact source remains current through registration. */
export async function publishDEntryNativeData(
  tx: TransactionSql,
  authority: DEntryDataAction,
  tool: DEntryDataTool,
  storage: StoragePort,
  render: () => Promise<RenderedData>,
  registered?: (version: { id: string; checksum: string }) => Promise<void>,
  publicationPart?: 'source' | 'report' | 'diff' | 'screenshot' | 'snapshot',
) {
  const { organizationId, workspaceId, personId, threadId } =
    authority.claim.session;
  const runId = authority.runId;
  const principal = {
    actor: { type: 'user' as const, id: personId },
    organizationId,
    workspaceId,
  };
  await lockWorkspaceStorageQuota(tx, organizationId, workspaceId);
  return withDEntryDataAction(tx, authority, tool, async () => {
    const requestId = `d-entry-data:${authority.claim.callKey}${publicationPart ? ':' + publicationPart : ''}`;
    const requestDigest = runtimePolicyDigest({
      tool,
      witnessId: authority.claim.witnessId,
      argumentsDigest: authority.claim.argumentsDigest,
      ...(publicationPart ? { projectDelivery: publicationPart } : {}),
    });
    const [previous] = await tx<
      { version_id: string; request_digest: string }[]
    >`
      select a.version_id,a.request_digest from allrice_workbench_artifacts a
      join allrice_deliverable_versions v on v.id=a.version_id
        and v.organization_id=a.organization_id and v.workspace_id=a.workspace_id and v.owner_id=a.owner_id
      where a.run_id=${runId} and a.organization_id=${organizationId} and a.workspace_id=${workspaceId}
        and a.owner_id=${personId} and a.request_id=${requestId} and v.session_id=${threadId}
      for share of a,v`;
    if (previous) {
      if (previous.request_digest !== requestDigest)
        throw new RuntimePolicyError('d_entry_export_replay_conflict');
      return readArtifact(tx, principal, threadId, previous.version_id);
    }
    const content = await render();
    if (!content.bytes.byteLength || content.bytes.byteLength > 8_000_000)
      throw new RuntimePolicyError('d_entry_export_size_invalid');
    let kind: 'document' | 'file' = 'document';
    if (content.parentObjectId) {
      const parent = await assertExplicitOutputParent(
        {
          sessionId: threadId,
          context: {
            organizationId,
            workspaceId,
            policySnapshot: { subjectId: personId },
          },
          parentObjectId: content.parentObjectId,
          format: content.format,
        },
        tx,
        true,
        true,
      );
      if (
        !parent.immutable ||
        (parent.provenance_kind === 'project_snapshot') !==
          (tool === 'workspace.project' && !publicationPart) ||
        (parent.kind !== 'document' && parent.kind !== 'file')
      )
        throw new RuntimePolicyError('d_entry_export_parent_invalid');
      kind = parent.kind;
    }
    const id = cloudStableId(`d-entry-data-object:${runId}:${requestDigest}`);
    const checksum =
      'sha256:' + createHash('sha256').update(content.bytes).digest('hex');
    const object = StorageObjectSchema.parse({
      id,
      organizationId,
      workspaceId,
      ownerId: personId,
      key: makeObjectKey({
        organizationId,
        workspaceId,
        ownerId: personId,
        category: 'exports',
        objectId: id,
      }),
      mediaType: content.mediaType,
      sizeBytes: content.bytes.byteLength,
      checksum,
      immutable: true,
      deletedAt: null,
      retentionUntil: null,
    });
    return withDEntryDataAction(tx, authority, tool, async () => {
      const version = await registerDEntryDataExport(
        {
          object,
          fileName: content.fileName,
          format: content.format,
          namePolicy: 'personal-deliverable',
          ...(content.parentObjectId
            ? { parentObjectId: content.parentObjectId }
            : {}),
          ...(content.changeSummary
            ? { changeSummary: content.changeSummary }
            : {}),
        },
        authority,
        tool,
        tx,
      );
      // A rolled-back SQL registration may leave bytes under this same
      // private key. Accept only identical bytes and never overwrite them.
      if (await storage.exists(object)) {
        const previous = await readArtifactBytes(storage, object, 8_000_000);
        if (!previous.equals(content.bytes))
          throw new RuntimePolicyError('d_entry_export_replay_conflict');
      } else {
        await storage.put(
          object,
          new Blob([Uint8Array.from(content.bytes)]).stream(),
        );
      }
      authority.signal.throwIfAborted();
      await tx`insert into allrice_workbench_artifacts(version_id,organization_id,workspace_id,owner_id,
        run_id,kind,provenance,request_id,request_digest)
        values(${version.id},${organizationId},${workspaceId},${personId},${runId},${kind},
          ${tx.json({
            kind:
              tool === 'workspace.project' && !publicationPart
                ? 'project_snapshot'
                : publicationPart
                  ? 'tool_result'
                  : 'model_proposal',
            runId,
            operationId: null,
            stepId: null,
          })},${requestId},${requestDigest})`;
      await registered?.({ id: version.id, checksum });
      return readArtifact(tx, principal, threadId, version.id);
    });
  });
}
