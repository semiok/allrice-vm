import { createHash } from 'node:crypto';
import {
  StorageObjectSchema,
  makeObjectKey,
  type DeliveryFormat,
  type StoragePort,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { readArtifact } from './artifact-review.ts';
import { cloudStableId } from './cloud-execution.ts';
import { lockWorkspaceStorageQuota } from './core/storage-quota.ts';
import {
  withDEntryDataAction,
  type DEntryDataAction,
  type DEntryDataTool,
} from './d-entry-data-action.ts';
import {
  promoteDEntryToolStorage,
  reserveDEntryToolStorage,
  writeDEntryToolStorage,
} from './d-entry-tool-storage.ts';
import { getDatabase } from './core/client.ts';
import { withRetryableTransaction } from './core/transaction-retries.ts';
import { registerDEntryDataExport } from './execution/tool-broker.ts';
import { assertExplicitOutputParent } from './project-output-parent.ts';
import {
  RuntimePolicyError,
  runtimePolicyDigest,
} from './runtime-policy-digest.ts';

export type RenderedDEntryData = {
  fileName: string;
  format: DeliveryFormat;
  mediaType: string;
  bytes: Uint8Array;
  parentObjectId?: string;
  changeSummary?: string;
};

type PublicationPart = 'source' | 'report' | 'diff' | 'screenshot' | 'snapshot';

type DataWitness = Pick<
  DEntryDataAction['claim'],
  'callKey' | 'witnessId' | 'argumentsDigest'
>;

function dataRequest(
  witness: DataWitness,
  tool: DEntryDataTool,
  publicationPart?: PublicationPart,
) {
  const requestId = `d-entry-data:${witness.callKey}${publicationPart ? ':' + publicationPart : ''}`;
  const requestDigest = runtimePolicyDigest({
    tool,
    witnessId: witness.witnessId,
    argumentsDigest: witness.argumentsDigest,
    ...(publicationPart ? { projectDelivery: publicationPart } : {}),
  });
  return { requestId, requestDigest };
}

export function dEntryDataObjectId(
  authority: DEntryDataAction,
  tool: DEntryDataTool,
  part?: PublicationPart,
) {
  return cloudStableId(
    `d-entry-data-object:${authority.runId}:${dataRequest(authority.claim, tool, part).requestDigest}`,
  );
}

function dataObject(
  authority: DEntryDataAction,
  requestDigest: string,
  content: RenderedDEntryData,
) {
  const { organizationId, workspaceId, personId } = authority.claim.session;
  const { runId } = authority;
  if (!content.bytes.byteLength || content.bytes.byteLength > 8_000_000)
    throw new RuntimePolicyError('d_entry_export_size_invalid');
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
  return object;
}

async function readPublishedData(
  tx: TransactionSql,
  authority: DEntryDataAction,
  tool: DEntryDataTool,
  publicationPart?: PublicationPart,
  witness: DataWitness = authority.claim,
) {
  const { organizationId, workspaceId, threadId, personId } =
    authority.claim.session;
  const { requestId, requestDigest } = dataRequest(
    witness,
    tool,
    publicationPart,
  );
  const [previous] = await tx<{ version_id: string; request_digest: string }[]>`
    select a.version_id,a.request_digest from allrice_workbench_artifacts a
    join allrice_deliverable_versions v on v.id=a.version_id
      and v.organization_id=a.organization_id and v.workspace_id=a.workspace_id and v.owner_id=a.owner_id
    where a.run_id=${authority.runId} and a.organization_id=${organizationId}
      and a.workspace_id=${workspaceId} and a.owner_id=${personId}
      and a.request_id=${requestId} and v.session_id=${threadId}
    for share of a,v`;
  if (!previous) return;
  if (previous.request_digest !== requestDigest)
    throw new RuntimePolicyError('d_entry_export_replay_conflict');
  return readArtifact(
    tx,
    {
      actor: { type: 'user', id: personId },
      organizationId,
      workspaceId,
    },
    threadId,
    previous.version_id,
  );
}

/** Read an export by its original native witness after rechecking current
 * access. An explicit receipt lookup never stages bytes or publishes a version. */
export function readDEntryWorkspaceExportReceipt(
  authority: DEntryDataAction,
  db = getDatabase(),
  original?: Pick<DataWitness, 'callKey' | 'argumentsDigest'>,
) {
  const tool = 'workspace.export.create';
  return db.begin((tx) =>
    withDEntryDataAction(
      tx,
      authority,
      tool,
      async () => {
        if (!original) return readPublishedData(tx, authority, tool);
        const { nativeSessionId, organizationId, workspaceId } =
          authority.claim.session;
        const matches = await tx<
          { id: string; call_id: string; turn: number }[]
        >`
          select id, payload->>'callId' as call_id, (payload->>'turn')::integer as turn
          from allrice_run_events
          where run_id=${authority.runId} and organization_id=${organizationId}
            and workspace_id=${workspaceId} and event_type='harness.native'
            and payload @> ${tx.json({
              source: 'dsh-native-tool-operation-v1',
              kind: 'witness',
              nativeSessionId,
              tool,
              argumentsDigest: original.argumentsDigest,
            })}`;
        const witness = matches.find(
          ({ turn, call_id }) =>
            runtimePolicyDigest([nativeSessionId, turn, call_id]) ===
            original.callKey,
        );
        if (!witness) return;
        return readPublishedData(tx, authority, tool, undefined, {
          ...original,
          witnessId: witness.id,
        });
      },
      'read',
    ),
  );
}

async function exportParent(
  tx: TransactionSql,
  { claim: { session } }: DEntryDataAction,
  content: Pick<RenderedDEntryData, 'parentObjectId' | 'format'>,
  projectSnapshot: boolean,
) {
  if (!content.parentObjectId) return 'document';
  const { organizationId, workspaceId, threadId, personId } = session;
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
    (parent.provenance_kind === 'project_snapshot') !== projectSnapshot ||
    (parent.kind !== 'document' && parent.kind !== 'file')
  )
    throw new RuntimePolicyError('d_entry_export_parent_invalid');
  return parent.kind;
}

/** Reserve the complete set before writing any object, then write outside a
 * transaction so admission and lease renewal do not share storage I/O. */
export async function stageDEntryNativeData(
  authority: DEntryDataAction,
  tool: DEntryDataTool,
  storage: StoragePort,
  contents: readonly { content: RenderedDEntryData; part?: PublicationPart }[],
  db = getDatabase(),
) {
  const { organizationId, workspaceId } = authority.claim.session;
  const outputs = contents.map(({ content, part }) => ({
    object: dataObject(
      authority,
      dataRequest(authority.claim, tool, part).requestDigest,
      content,
    ),
    bytes: content.bytes,
  }));
  const isExport = tool === 'workspace.export.create';
  const reserve = async (tx: TransactionSql) => {
    await tx`set local lock_timeout = '2000ms'`;
    await lockWorkspaceStorageQuota(tx, organizationId, workspaceId);
    // A browser heartbeat or another release can temporarily own a Run.
    // Only the SQL transaction is eligible to retry before any storage I/O.
    return withDEntryDataAction(
      tx,
      authority,
      tool,
      async () => {
        if (isExport) {
          const previous = await readPublishedData(tx, authority, tool);
          if (previous) return previous;
          await exportParent(tx, authority, contents[0]!.content, false);
        }
        for (const { object } of outputs)
          await reserveDEntryToolStorage(tx, object);
      },
      true,
    );
  };
  const previous = isExport
    ? await withRetryableTransaction(db, reserve, {
        site: 'd_entry_export_reserve',
        signal: authority.signal,
      })
    : await db.begin(reserve);
  if (previous) return previous;
  for (const { object, bytes } of outputs) {
    try {
      await writeDEntryToolStorage(storage, object, bytes, authority.signal);
    } catch (cause) {
      authority.signal.throwIfAborted();
      if (!isExport) throw cause;
      // No publication transaction has run. Partially staged bytes remain
      // private and are already covered by the reservation sweeper.
      throw new RuntimePolicyError('d_entry_export_stage_failed', { cause });
    }
  }
}

/** The same private version/CAS path applies with or without the Workbench
 * UI. The native call's exact source remains current through registration. */
export async function publishDEntryNativeData(
  tx: TransactionSql,
  authority: DEntryDataAction,
  tool: DEntryDataTool,
  storage: StoragePort,
  render: () => Promise<RenderedDEntryData>,
  registered?: (version: { id: string; checksum: string }) => Promise<void>,
  publicationPart?: PublicationPart,
  staged = false,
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
  return withDEntryDataAction(
    tx,
    authority,
    tool,
    async () => {
      const { requestId, requestDigest } = dataRequest(
        authority.claim,
        tool,
        publicationPart,
      );
      const previous = await readPublishedData(
        tx,
        authority,
        tool,
        publicationPart,
      );
      if (previous) return previous;
      const content = await render();
      const kind = await exportParent(
        tx,
        authority,
        content,
        tool === 'workspace.project' && !publicationPart,
      );
      const object = dataObject(authority, requestDigest, content);
      const checksum = object.checksum!;
      if (staged) await promoteDEntryToolStorage(tx, object);
      const version = await registerDEntryDataExport(
        {
          object,
          ...(staged ? { storageMode: 'existing_ready' as const } : {}),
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
        tx,
      );
      if (!staged)
        await writeDEntryToolStorage(
          storage,
          object,
          content.bytes,
          authority.signal,
        );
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
    },
    tool === 'workspace.export.create',
  );
}
