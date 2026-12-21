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
  reserveDEntryToolStorageBatch,
  writeDEntryToolStorage,
} from './d-entry-tool-storage.ts';
import { getDatabase } from './core/client.ts';
import { withRetryableTransaction } from './core/transaction-retries.ts';
import { registerDEntryDataExport } from './execution/tool-broker.ts';
import { delegatedExportRequestSuffix } from './d-entry-file-protection.ts';
import {
  readDEntryRunInputFile,
  lockDEntryDerivedFiles,
  mergeDEntryDerivedFileLineage,
  recordDEntryDerivedFileLineage,
} from './d-entry-operation-files.ts';
import { lockDEntryWorkspaceExportFileSources } from './d-entry-tool-operation.ts';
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

type DEntryDataWitness = Pick<
  DEntryDataAction['claim'],
  'callKey' | 'witnessId' | 'argumentsDigest'
>;

export type DEntryWorkspaceExportWitness = DEntryDataWitness & {
  runId: string;
  attemptId: string;
};
export type DEntryWorkspaceExportCall = { turn: number; callId: string };

function workspaceExportWitness({
  runId,
  claim,
}: DEntryDataAction): DEntryWorkspaceExportWitness {
  const { attemptId, callKey, witnessId, argumentsDigest } = claim;
  return { runId, attemptId, callKey, witnessId, argumentsDigest };
}

function dataRequest(
  witness: DEntryDataWitness,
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

export async function readPublishedData(
  tx: TransactionSql,
  authority: DEntryDataAction,
  tool: DEntryDataTool,
  publicationPart?: PublicationPart,
  witness: DEntryDataWitness = authority.claim,
  originalRunId = authority.runId,
) {
  const { organizationId, workspaceId, threadId, personId } =
    authority.claim.session;
  if (
    authority.claim.teamReturn &&
    originalRunId !== authority.runId &&
    originalRunId !== authority.claim.teamReturn.issuer.runId
  )
    return;
  const { requestId, requestDigest } = dataRequest(
    witness,
    tool,
    publicationPart,
  );
  const [previous, conflicting] = await tx<
    { version_id: string; request_digest: string }[]
  >`
    select a.version_id,a.request_digest from allrice_workbench_artifacts a
    join allrice_deliverable_versions v on v.id=a.version_id
      and v.organization_id=a.organization_id and v.workspace_id=a.workspace_id and v.owner_id=a.owner_id
    where a.run_id=${originalRunId} and a.organization_id=${organizationId}
      and a.workspace_id=${workspaceId} and a.owner_id=${personId}
      and a.request_id=any(${
        tool === 'workspace.export.create'
          ? [requestId, requestId + delegatedExportRequestSuffix]
          : [requestId]
      }::text[])
      and v.session_id=${threadId}
    for share of a,v`;
  if (!previous) return;
  if (conflicting || previous.request_digest !== requestDigest)
    throw new RuntimePolicyError('d_entry_export_replay_conflict');
  const artifact = await readArtifact(
    tx,
    {
      actor: { type: 'user', id: personId },
      organizationId,
      workspaceId,
    },
    threadId,
    previous.version_id,
  );
  if (tool === 'workspace.export.create')
    (
      await lockExportParentSources(tx, authority, artifact.object.id)
    )?.assertCurrent();
  return artifact;
}

async function lockExportParentSources(
  tx: TransactionSql,
  authority: DEntryDataAction,
  objectId: string | undefined,
) {
  if (!objectId) return;
  const origins = await lockDEntryDerivedFiles(
    tx,
    authority.claim.session,
    [objectId],
    true,
    () => {
      throw new RuntimePolicyError('d_entry_tool_authority_unavailable');
    },
  );
  return origins.get(objectId);
}

const exportOperationSource = 'dsh-native-workspace-export-v1';

function workspaceExportRuns(
  tx: TransactionSql,
  { runId, claim: { session, teamReturn } }: DEntryDataAction,
) {
  const {
    personId,
    organizationId,
    workspaceId,
    vmId,
    threadId,
    nativeSessionId,
  } = session;
  return tx`select r.id,r.organization_id,r.workspace_id
    from allrice_d_entry_business_run_origins o
    join allrice_runs r on r.id=o.run_id
    where r.organization_id=${organizationId} and r.workspace_id=${workspaceId}
      and r.owner_id=${personId} and r.visibility='private'
      ${teamReturn ? tx`and r.id=any(${[runId, teamReturn.issuer.runId]}::uuid[])` : tx``}
      and o.origin->'employee'->'session'->>'vmId'=${vmId}
      and o.origin->'employee'->'session'->>'threadId'=${threadId}
      and o.origin->'employee'->>'rootNativeSessionId'=${nativeSessionId}`;
}

type ExportReceiptChange = {
  witness: DEntryWorkspaceExportWitness;
  state: 'pending' | 'settled' | 'readback';
};

async function appendWorkspaceExportReceipts(
  tx: TransactionSql,
  authority: DEntryDataAction,
  changes: readonly ExportReceiptChange[],
) {
  if (!changes.length) return;
  const { runId, claim } = authority;
  const { organizationId, workspaceId, nativeSessionId } = claim.session;
  const payloads = changes.map(({ witness, state }) => ({
    ...witness,
    source: exportOperationSource,
    nativeSessionId,
    state,
    ...(state === 'readback' && {
      readbackBy: claim.witnessId,
      readbackCallKey: claim.callKey,
    }),
  }));
  await tx`insert into allrice_run_events(organization_id,workspace_id,run_id,sequence,event_type,payload)
    select ${organizationId},${workspaceId},${runId},last.sequence+r.position::integer,
      'harness.native',r.payload
    from (select coalesce(max(sequence),-1) as sequence from allrice_run_events where run_id=${runId}) last
    cross join jsonb_array_elements(${tx.json(payloads)}) with ordinality as r(payload,position)`;
}

/** Call under the current Run event writer. Old Runs are immutable inputs to
 * recovery. A readback or settlement is written to the current Run. */
export async function readDEntryWorkspaceExportRecovery(
  tx: TransactionSql,
  authority: DEntryDataAction,
  confirmedCallKeys: readonly string[],
  priorUnconfirmed: readonly DEntryWorkspaceExportCall[] = [],
): Promise<DEntryWorkspaceExportWitness | undefined> {
  const { runId, claim } = authority;
  const { organizationId, workspaceId, nativeSessionId } = claim.session;
  const address = { source: exportOperationSource, nativeSessionId };
  const [alias] = await tx<{ payload: DEntryWorkspaceExportWitness }[]>`
    select payload from allrice_run_events
    where run_id=${runId} and organization_id=${organizationId}
      and workspace_id=${workspaceId} and event_type='harness.native'
      and (payload @> ${tx.json({ ...address, state: 'readback', readbackBy: claim.witnessId })}
        or payload @> ${tx.json({ ...address, state: 'pending', witnessId: claim.witnessId })})
    limit 1`;
  if (alias) return alias.payload;
  const pending = await tx<
    { payload: DEntryWorkspaceExportWitness; confirmed: boolean }[]
  >`
    with runs as (${workspaceExportRuns(tx, authority)}), receipts as materialized (
      select e.payload,e.sequence,e.occurred_at
      from runs r
      join allrice_run_events e on e.run_id=r.id
        and e.organization_id=r.organization_id and e.workspace_id=r.workspace_id
      where e.event_type='harness.native' and e.payload @> ${tx.json(address)}
    )
    select p.payload, (p.payload->>'callKey'=any(${tx.array([...confirmedCallKeys])}::text[])
      or exists (select 1 from receipts a where a.payload->>'state'='readback'
        and a.payload->>'witnessId'=p.payload->>'witnessId'
        and a.payload->>'readbackCallKey'=any(${tx.array([...confirmedCallKeys])}::text[]))) as confirmed
    from receipts p
    where p.payload->>'state'='pending'
      and (p.payload->>'runId'<>${runId} or p.payload->>'attemptId'<>${claim.attemptId}
        or p.payload->>'argumentsDigest'=${claim.argumentsDigest})
      and not exists (select 1 from receipts s where s.payload->>'state'='settled'
        and s.payload->>'witnessId'=p.payload->>'witnessId')
    order by (p.payload->>'argumentsDigest'=${claim.argumentsDigest}) desc,
      p.occurred_at desc,p.sequence desc
    limit ${confirmedCallKeys.length + 1}`;
  const changes: ExportReceiptChange[] = [];
  let recovery: DEntryWorkspaceExportWitness | undefined;
  for (const { payload, confirmed } of pending) {
    changes.push({
      witness: payload,
      state: confirmed ? 'settled' : 'readback',
    });
    if (!confirmed) {
      recovery = payload;
      break;
    }
  }
  await appendWorkspaceExportReceipts(tx, authority, changes);
  if (recovery) return recovery;
  if (!priorUnconfirmed.length) return;
  // Before receipt journaling, the committed artifact and the exact observed
  // invocation were the only durable facts. Each is required to recover it.
  const legacy = await tx<
    ({
      runId: string;
      witnessId: string;
      attemptId: string;
      argumentsDigest: string;
    } & DEntryWorkspaceExportCall)[]
  >`
    with runs as materialized (${workspaceExportRuns(tx, authority)})
    select w.run_id as "runId",w.id as "witnessId",w.payload->>'attemptId' as "attemptId",w.payload->>'argumentsDigest' as "argumentsDigest",c.turn,c."callId"
    from runs r
    join allrice_run_events w on w.run_id=r.id and w.organization_id=r.organization_id and w.workspace_id=r.workspace_id
    join jsonb_to_recordset(${tx.json([...priorUnconfirmed])}::jsonb) as c(turn integer, "callId" text)
      on w.payload->>'callId'=c."callId" and w.payload->>'turn'=c.turn::text
    where w.event_type='harness.native' and w.id<>${claim.witnessId}
      and w.payload @> ${tx.json({
        source: 'dsh-native-tool-operation-v1',
        kind: 'witness',
        nativeSessionId,
        tool: 'workspace.export.create',
      })}
      and not exists (select 1 from runs s join allrice_run_events e on e.run_id=s.id
        where e.event_type='harness.native' and e.payload @> ${tx.json(address)}
          and e.payload->>'state' in ('pending','settled') and e.payload->>'witnessId'=w.id::text)
    order by (w.payload->>'argumentsDigest'=${claim.argumentsDigest}) desc,
      w.occurred_at desc,w.sequence desc
    limit ${priorUnconfirmed.length}`;
  if (!legacy.length) return;
  const candidates = legacy.map(({ turn, callId, ...witness }) => ({
    ...witness,
    callKey: runtimePolicyDigest([nativeSessionId, turn, callId]),
  }));
  const keys = candidates.map((witness, position) => ({
    runId: witness.runId,
    position,
    ...dataRequest(witness, 'workspace.export.create'),
  }));
  const { personId, threadId } = claim.session;
  const [published] = await tx<
    {
      position: number;
      request_digest: string;
      object_id: string;
    }[]
  >`
    select p.position,a.request_digest,v.object_id from jsonb_to_recordset(${tx.json(keys)})
      as p("runId" uuid,"requestId" text,position integer)
    join allrice_workbench_artifacts a on a.run_id=p."runId"
      and a.request_id in (p."requestId",p."requestId" || ${delegatedExportRequestSuffix})
      and a.organization_id=${organizationId} and a.workspace_id=${workspaceId} and a.owner_id=${personId}
    join allrice_deliverable_versions v on v.id=a.version_id and v.organization_id=a.organization_id
      and v.workspace_id=a.workspace_id and v.owner_id=a.owner_id and v.session_id=${threadId}
    order by p.position limit 1 for share of a,v`;
  if (!published) return;
  const original = candidates[published.position]!;
  if (published.request_digest !== keys[published.position]!.requestDigest)
    throw new RuntimePolicyError('d_entry_export_replay_conflict');
  const sources = await lockExportParentSources(
    tx,
    authority,
    published.object_id,
  );
  await appendWorkspaceExportReceipts(tx, authority, [
    { witness: original, state: 'pending' },
    { witness: original, state: 'readback' },
  ]);
  sources?.assertCurrent();
  return original;
}

/** The current occurrence proves authority to read the original artifact.
 * The original Run may have finished while its reply was in flight. */
export function readDEntryWorkspaceExportReceipt(
  authority: DEntryDataAction,
  db = getDatabase(),
  original = workspaceExportWitness(authority),
) {
  const tool = 'workspace.export.create';
  return db.begin((tx) =>
    withDEntryDataAction(
      tx,
      authority,
      tool,
      () =>
        readPublishedData(
          tx,
          authority,
          tool,
          undefined,
          original,
          original.runId,
        ),
      'read',
    ),
  );
}

async function exportParent(
  tx: TransactionSql,
  { runId, claim }: DEntryDataAction,
  content: Pick<RenderedDEntryData, 'parentObjectId' | 'format'>,
  projectSnapshot: boolean,
) {
  if (!content.parentObjectId) return 'document';
  const { session, teamReturn } = claim;
  if (teamReturn)
    await readDEntryRunInputFile(tx, runId, claim, {
      objectId: content.parentObjectId,
    }).catch((error: unknown) => {
      if (
        error instanceof RuntimePolicyError &&
        error.code === 'cloud_input_not_authorized'
      )
        throw new RuntimePolicyError('d_entry_export_parent_invalid');
      throw error;
    });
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
  const isProjectSnapshot =
    tool === 'workspace.project' &&
    contents.length === 1 &&
    contents[0]?.part === undefined;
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
        let assertFilesCurrent: (() => void) | undefined;
        if (isExport || isProjectSnapshot) {
          const previous = await readPublishedData(tx, authority, tool);
          if (previous) return previous;
        }
        if (isExport) {
          const { content } = contents[0]!;
          const sources = await lockDEntryWorkspaceExportFileSources(
            tx,
            authority.runId,
            authority.claim,
          );
          await exportParent(tx, authority, content, false);
          const parent = await lockExportParentSources(
            tx,
            authority,
            content.parentObjectId,
          );
          assertFilesCurrent = () => {
            sources?.assertCurrent();
            parent?.assertCurrent();
          };
        }
        await reserveDEntryToolStorageBatch(
          tx,
          outputs.map(({ object }) => object),
          'exports',
        );
        assertFilesCurrent?.();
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
  exportReceipt?: {
    confirmedCallKeys: readonly string[];
    priorUnconfirmed?: readonly DEntryWorkspaceExportCall[];
    recovered(original: DEntryWorkspaceExportWitness): void;
  },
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
      if (exportReceipt) {
        const original = await readDEntryWorkspaceExportRecovery(
          tx,
          authority,
          exportReceipt.confirmedCallKeys,
          exportReceipt.priorUnconfirmed,
        );
        if (original) {
          const receipt = await readPublishedData(
            tx,
            authority,
            tool,
            undefined,
            original,
            original.runId,
          );
          if (!receipt)
            throw new RuntimePolicyError('d_entry_export_result_unconfirmed');
          exportReceipt.recovered(original);
          return receipt;
        }
      }
      const content = await render();
      const kind = await exportParent(
        tx,
        authority,
        content,
        tool === 'workspace.project' && !publicationPart,
      );
      const sources =
        tool === 'workspace.export.create'
          ? await lockDEntryWorkspaceExportFileSources(
              tx,
              runId,
              authority.claim,
            )
          : undefined;
      const parent =
        tool === 'workspace.export.create'
          ? await lockExportParentSources(tx, authority, content.parentObjectId)
          : undefined;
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
          })},${sources || parent ? requestId + delegatedExportRequestSuffix : requestId},${requestDigest})`;
      if (sources || parent)
        await recordDEntryDerivedFileLineage(
          tx,
          runId,
          authority.claim.session,
          { versionId: version.id, objectId: object.id, checksum },
          mergeDEntryDerivedFileLineage(
            parent?.sources,
            authority.claim.session,
            sources?.ids,
          ),
        );
      await registered?.({ id: version.id, checksum });
      if (exportReceipt)
        await appendWorkspaceExportReceipts(tx, authority, [
          { witness: workspaceExportWitness(authority), state: 'pending' },
        ]);
      const artifact = await readArtifact(tx, principal, threadId, version.id);
      sources?.assertCurrent();
      parent?.assertCurrent();
      return artifact;
    },
    tool === 'workspace.export.create',
  );
}
