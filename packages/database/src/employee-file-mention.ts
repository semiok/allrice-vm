import type { Sql } from 'postgres';
import { createLinkedAbortSignal } from '@allrice/person-vm';
import {
  type parseReferenceLink,
  type DEntryIdentity,
  type EmployeeFileMentionPin,
  type RequestContext,
} from '@allrice/contracts';
import {
  withDedicatedCallerTransaction,
  withDedicatedCallerWriter,
} from './business-runtime/caller-transaction.ts';
import { getDatabase } from './core/client.ts';
import { readContentPrincipal } from './content-maintenance.ts';
import { requireEmployeePanelsAccess } from './employee-panels-access.ts';
import { DataAccessError } from './data.ts';
import {
  readReferenceSelection,
  ReferenceRuntimeError,
} from './reference-runtime.ts';
import { readWorkbenchFile } from './workbench-files.ts';
import { personalWorkbenchOrigins } from './workbench-file-personal.ts';
import { lockDEntryDerivedFiles } from './d-entry-operation-files.ts';
import { lockNativeMemoryCodexDispatch } from './employee-memory-runtime.ts';

type Owner = {
  workspaceId: string;
  employeeInstanceId: string;
  threadId: string;
  employeeVersionId: string;
};

export type EmployeeFileMentionTarget =
  | EmployeeFileMentionPin
  | {
      kind: 'material-link';
      location: NonNullable<ReturnType<typeof parseReferenceLink>>;
    };

async function requireOriginal(
  tx: Sql,
  context: RequestContext,
  target: EmployeeFileMentionTarget,
) {
  if (target.kind !== 'deliverable') {
    const location = target.kind === 'material-link' ? target.location : target;
    if (
      'organizationId' in location &&
      location.organizationId &&
      location.organizationId !== context.organizationId
    )
      throw new ReferenceRuntimeError();
    const current = await readReferenceSelection(
      context,
      location.revisionId,
      tx,
      true,
      undefined,
      'quote-original',
    );
    const exact = current.selection;
    if (
      (location.sourceId !== undefined &&
        exact.sourceId !== location.sourceId) ||
      (target.kind === 'material' &&
        (exact.revision !== target.revision ||
          exact.checksum !== target.checksum ||
          (target.digest !== undefined && exact.digest !== target.digest)))
    )
      throw new DataAccessError('not_found');
    const pin: EmployeeFileMentionPin =
      target.kind === 'material'
        ? target
        : {
            kind: 'material',
            sourceId: exact.sourceId,
            revisionId: exact.revisionId,
            revision: exact.revision,
            checksum: exact.checksum,
            digest: exact.digest,
          };
    return {
      pin,
      object: current.object,
      fileName: exact.fileName,
      archive: current.readCapabilities.archive,
      image: current.readCapabilities.image,
    };
  }
  const pin = target;
  // Lock the immutable original and business directory witnesses. This uses the
  // same owner-only origins as the 4.0 directory, including legacy exclusions.
  const [original] = await tx`
    select id from allrice_storage_objects
    where id=${pin.objectId} and organization_id=${context.organizationId}
      and workspace_id=${context.workspaceId!} and owner_id=${context.actor.id}
      and checksum=${pin.checksum} and immutable and state='ready'
      and deleted_at is null
      and (retention_until is null or retention_until>clock_timestamp())
    for share`;
  if (!original) throw new DataAccessError('not_found');
  await tx`
    select dv.id from allrice_deliverable_versions dv
    join allrice_chat_sessions s on s.id=dv.session_id
      and s.organization_id=dv.organization_id and s.workspace_id=dv.workspace_id
      and s.owner_id=dv.owner_id
    where dv.object_id=${pin.objectId} and dv.organization_id=${context.organizationId}
      and dv.workspace_id=${context.workspaceId!} and dv.owner_id=${context.actor.id}
    order by dv.id for share of dv,s`;
  await tx`
    select a.version_id from allrice_workbench_artifacts a
    join allrice_deliverable_versions dv on dv.id=a.version_id
    where dv.object_id=${pin.objectId} and a.organization_id=${context.organizationId}
      and a.workspace_id=${context.workspaceId!} and a.owner_id=${context.actor.id}
    order by a.version_id for share of a`;
  const [eligible] = await tx`with ${personalWorkbenchOrigins(tx, {
    organizationId: context.organizationId,
    workspaceId: context.workspaceId!,
    ownerId: context.actor.id,
  })} select id from origins where id=${pin.objectId} and category='artifact'`;
  if (!eligible) throw new DataAccessError('not_found');
  const file = await readWorkbenchFile(context, pin.objectId, tx);
  if (file.object.checksum !== pin.checksum)
    throw new DataAccessError('not_found');
  return {
    pin,
    object: file.object,
    fileName: file.row.file_name,
    archive: file.object.mediaType === 'application/zip',
    image: false,
  };
}

/** Model Host only. Dispatch joins the memory transaction if present. The
 * authorized body must reach the owned dispatcher before these locks release. */
export async function withEmployeeFileMentions<T>(
  context: RequestContext,
  owner: Owner,
  targets: readonly EmployeeFileMentionTarget[],
  signal: AbortSignal,
  qualify: (identity: DEntryIdentity) => Promise<void>,
  body: (
    files: (
      | (Awaited<ReturnType<typeof requireOriginal>> & {
          derivedDeadline?: number;
        })
      | null
    )[],
    tx: Sql,
    active: AbortSignal,
  ) => Promise<T>,
  dispatch?: {
    transaction?: Sql;
    codex?: Parameters<typeof lockNativeMemoryCodexDispatch>[1];
  },
) {
  async function run(tx: Sql, active: AbortSignal) {
    active.throwIfAborted();
    if (!dispatch?.transaction) {
      await tx`set local lock_timeout = '2000ms'`;
      await tx`set local statement_timeout = '3000ms'`;
    }
    if (!(await readContentPrincipal(context, tx, true)))
      throw new DataAccessError('authorization_denied');
    const { employeeVersionId, ...selection } = owner;
    const identity = await requireEmployeePanelsAccess(context, selection, tx);
    if (identity.employeeVersionId !== employeeVersionId)
      throw new DataAccessError('authorization_denied');
    await qualify(identity);
    const lineage = await lockDEntryDerivedFiles(
      tx as unknown as Parameters<typeof lockDEntryDerivedFiles>[0],
      {
        organizationId: context.organizationId,
        workspaceId: context.workspaceId,
        personId: context.actor.id,
      },
      targets.flatMap((target) =>
        target.kind === 'deliverable' ? [target.objectId] : [],
      ),
    );
    const files = [];
    for (const target of targets) {
      active.throwIfAborted();
      try {
        const file = await requireOriginal(tx, context, target);
        const derived = lineage.get(file.object.id);
        files.push(
          derived ? { ...file, derivedDeadline: derived.deadline } : file,
        );
      } catch (error) {
        if (
          target.kind !== 'material-link' ||
          !(
            error instanceof ReferenceRuntimeError ||
            (error instanceof DataAccessError && error.code === 'not_found')
          )
        )
          throw error;
        // A pasted link is optional context. Missing, denied and unsupported
        // originals are indistinguishable and disclose no bytes or metadata.
        files.push(null);
      }
    }
    if (dispatch?.codex && !dispatch.transaction)
      await lockNativeMemoryCodexDispatch(tx, dispatch.codex);
    active.throwIfAborted();
    const expiresAt = Math.min(
      ...Array.from(lineage.values(), ({ deadline }) => deadline),
    );
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) throw new DataAccessError('not_found');
    using retention = Number.isFinite(remaining)
      ? createLinkedAbortSignal([active], {
          timeoutMs: Math.min(remaining, 2_147_483_647),
          timeoutReason: new DataAccessError('not_found'),
        })
      : undefined;
    return await body(files, tx, retention?.signal ?? active);
  }
  if (dispatch?.transaction) return run(dispatch.transaction, signal);
  const db = getDatabase();
  if (dispatch)
    return withDedicatedCallerWriter(db, signal, (tx, active) =>
      run(tx as unknown as Sql, active),
    );
  return withDedicatedCallerTransaction(db, (tx) => run(tx, signal), signal);
}
