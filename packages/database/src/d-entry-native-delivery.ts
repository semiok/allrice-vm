import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { JSONValue, TransactionSql } from 'postgres';
import { z } from 'zod';
import {
  isNativeDeliverySourceText,
  makeObjectKey,
  type DeliveryFormat,
  type RequestContext,
  type StorageObject,
  type StoragePort,
} from '@allrice/contracts';
import { getDatabase } from './core/client.ts';
import { withRetryableTransaction } from './core/transaction-retries.ts';
import { DataAccessError } from './data.ts';
import { lockWorkspaceStorageQuota } from './core/storage-quota.ts';
import type { DEntryNativeRunCandidate } from './d-entry-native-execution.ts';
import { ScienceReviewBoardError } from './science-review-board-error.ts';
import {
  addressScienceRevision,
  capturedScienceRevision,
  nativeDeliveryHeads,
  scienceRevisionParent,
} from './native-delivery-lineage.ts';
import { scienceVisualCondition } from './science-visual.ts';
import { allocateWorkbenchFileNames } from './workbench-file-name.ts';
import {
  ScienceCitationGateError,
  ScienceGateEvaluationSchema,
  readCommittedScienceDeliveryReceipts,
  readEmployeeMaterialsSciencePackState,
  recordScienceDeliveryReceipts,
  type RecordScienceDeliveryReceiptInput,
  type ScienceDeliveryReceiptDetail,
  type ScienceGateBlockedError,
  type ScienceGateEvaluation,
} from './science-citation-gate.ts';

const formats = {
  md: ['markdown', 'text/markdown'],
  markdown: ['markdown', 'text/markdown'],
  txt: ['text', 'text/plain'],
  csv: ['text', 'text/csv'],
  tsv: ['text', 'text/tab-separated-values'],
  json: ['json', 'application/json'],
  html: ['html', 'text/html'],
  htm: ['html', 'text/html'],
  pdf: ['pdf', 'application/pdf'],
  docx: [
    'docx',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ],
  xlsx: [
    'xlsx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ],
  pptx: [
    'pptx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ],
  png: ['png', 'image/png'],
  jpg: ['jpeg', 'image/jpeg'],
  jpeg: ['jpeg', 'image/jpeg'],
  webp: ['webp', 'image/webp'],
  zip: ['zip', 'application/zip'],
} as const satisfies Record<string, readonly [DeliveryFormat, string]>;

function fileFormat(path: string) {
  if (isNativeDeliverySourceText(posix.basename(path)))
    return ['text', 'text/plain'] as const;
  const ext = posix.extname(path).slice(1).toLowerCase();
  return Object.hasOwn(formats, ext)
    ? formats[ext as keyof typeof formats]
    : undefined;
}

const nativePath = z
  .string()
  .max(1024)
  .refine(
    (path) =>
      path.startsWith('/work/') &&
      !Array.from(path).some(
        (part) => part < ' ' || part === '\u007f' || part === '\\',
      ) &&
      path
        .slice('/work/'.length)
        .split('/')
        .every((part) => part && !part.startsWith('.')) &&
      posix.basename(path).length <= 255 &&
      !!fileFormat(path),
  );
export const DEntryCapturedDeliveriesSchema = z
  .array(
    z.strictObject({
      path: nativePath,
      base64: z.base64().max(10_666_668),
    }),
  )
  .max(8);
export type DEntryCapturedDeliveries = z.infer<
  typeof DEntryCapturedDeliveriesSchema
>;

const sha256 = (input: string | Uint8Array) =>
  createHash('sha256').update(input).digest('hex');
const requestPrefix = (sessionId: string, path: string) =>
  `dsh-delivery:${sha256(JSON.stringify([sessionId, path]))}:`;

export const DEntryNativeDeliveryClaimSchema = z.strictObject({
  ticket: z.uuid(),
  sessionId: z.string().min(1).max(256),
  turn: z.number().int().positive(),
  callId: z.string().min(1).max(256),
  callSequence: z.number().int().positive(),
  attemptId: z.string().min(1).max(256),
  cursor: z.number().int().nonnegative(),
});
export const DEntryNativeDeliveryCaptureSchema =
  DEntryNativeDeliveryClaimSchema.extend({
    files: DEntryCapturedDeliveriesSchema.min(1),
  });
export type DEntryNativeDeliveryClaim = z.infer<
  typeof DEntryNativeDeliveryClaimSchema
>;
export type DEntryNativeDeliveryCapture = z.infer<
  typeof DEntryNativeDeliveryCaptureSchema
>;

function objectIdFor(requestKey: string) {
  const h = sha256(requestKey);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export interface CapturedDEntryDeliveryFile {
  readonly path: string;
  readonly bytes: Buffer;
  readonly prefix: string;
  readonly requestId: string;
  readonly object: StorageObject;
  readonly format: DeliveryFormat;
}

export interface PublishCapturedDEntryDeliveryOptions {
  /** Optional detached work for new official files, invoked only after COMMIT. */
  onPublished?: (
    file: Pick<CapturedDEntryDeliveryFile, 'object' | 'path'>,
  ) => void;
  /**
   * Out-of-transaction pre-publication science gate evaluator (strict D3).
   * Called strictly BEFORE any PG transaction opens. Returning null/undefined
   * preserves the exact default non-science path with zero DB overhead.
   */
  evaluateScienceGate?: (input: {
    candidate: DEntryNativeRunCandidate;
    capture: DEntryNativeDeliveryCapture;
    files: readonly CapturedDEntryDeliveryFile[];
    signal: AbortSignal;
  }) => Promise<ScienceGateEvaluation | null | undefined>;
}

export type PublishCapturedDEntryDeliveryResult =
  | {
      readonly outcome: 'published';
      readonly verdict: 'not_applicable' | 'pass' | 'warn' | null;
      readonly versionIds: readonly string[];
      readonly receipts: readonly ScienceDeliveryReceiptDetail[];
    }
  | {
      readonly outcome: 'warn_draft';
      readonly verdict: 'warn';
      readonly versionIds: readonly [];
      readonly receipts: readonly ScienceDeliveryReceiptDetail[];
      readonly warningIds: readonly string[];
    }
  | {
      readonly outcome: 'blocked';
      readonly verdict: 'blocked';
      readonly versionIds: readonly [];
      readonly receipts: readonly ScienceDeliveryReceiptDetail[];
      readonly blockedError: ScienceGateBlockedError;
    };

/** Keep storage and remote Guest liveness checks outside SQL transactions. A
 * lost response to either COMMIT can only retry the same reservation; it never
 * deletes an object. */
export async function publishCapturedDEntryDelivery(
  candidate: DEntryNativeRunCandidate,
  input: DEntryNativeDeliveryCapture,
  storage: StoragePort,
  current: (transaction: TransactionSql) => Promise<void>,
  signal: AbortSignal,
  db = getDatabase(),
  beforePublish?: (signal: AbortSignal) => Promise<void>,
  options?: PublishCapturedDEntryDeliveryOptions,
): Promise<PublishCapturedDEntryDeliveryResult> {
  const capture = DEntryNativeDeliveryCaptureSchema.parse(input);
  const { organizationId, workspaceId, ownerId, runId, prompt, attempt } =
    candidate;
  if (
    capture.sessionId !== attempt.sessionId ||
    capture.turn !== attempt.turn ||
    capture.attemptId !== attempt.attemptId ||
    capture.cursor !== attempt.cursor ||
    capture.callSequence <= attempt.cursor ||
    attempt.kind !== 'assistant'
  )
    throw new DataAccessError('not_found');
  const unique = new Set<string>();
  let total = 0;
  const files = capture.files.map(({ path, base64 }, index) => {
    const bytes = Buffer.from(base64, 'base64');
    total += bytes.length;
    if (unique.has(path) || bytes.length > 8_000_000 || total > 16_000_000)
      throw new DataAccessError('not_found');
    unique.add(path);
    const prefix = requestPrefix(capture.sessionId, path);
    const occurrence = sha256(
      JSON.stringify([
        capture.turn,
        capture.callSequence,
        capture.callId,
        index,
      ]),
    );
    const requestId = prefix + occurrence;
    const id = objectIdFor(
      JSON.stringify([
        'dsh-present-v1',
        organizationId,
        workspaceId,
        ownerId,
        prompt.threadId,
        requestId,
      ]),
    );
    const [format, mediaType] = fileFormat(path)!;
    const checksum = `sha256:${sha256(bytes)}`;
    const object: StorageObject = {
      id,
      organizationId,
      workspaceId,
      ownerId,
      mediaType,
      checksum,
      sizeBytes: bytes.length,
      retentionUntil: null,
      deletedAt: null,
      immutable: true,
      key: makeObjectKey({
        organizationId,
        workspaceId,
        ownerId,
        category: 'exports',
        objectId: id,
      }),
    };
    return { path, bytes, prefix, requestId, object, format };
  });
  signal.throwIfAborted();
  // Before calling external citation upstreams, check whether every file in
  // this (runId, requestId) offer already has a committed science receipt.
  // If so, skip external evaluation completely so retries after transient
  // delivery-ack/reject failures or worker restarts never suffer cross-attempt
  // verdict drift or duplicate upstream requests (D4.5 / S3).
  const preExistingReceipts = options?.evaluateScienceGate
    ? await readCommittedScienceDeliveryReceipts(
        {
          organizationId,
          workspaceId,
          ownerId,
          runId,
          requestIds: files.map((file) => file.requestId),
        },
        db,
      )
    : undefined;
  const allReceiptsCommitted =
    preExistingReceipts !== undefined &&
    files.length > 0 &&
    files.every((file) => {
      const committed = preExistingReceipts.get(file.requestId);
      return committed && committed.candidateDigest === file.object.checksum;
    });

  const rawScienceEvaluation =
    options?.evaluateScienceGate && !allReceiptsCommitted
      ? await options.evaluateScienceGate({
          candidate,
          capture,
          files,
          signal,
        })
      : undefined;
  const scienceEvaluation =
    rawScienceEvaluation !== null && rawScienceEvaluation !== undefined
      ? ScienceGateEvaluationSchema.parse(rawScienceEvaluation)
      : null;
  const visualFile = (file: CapturedDEntryDeliveryFile) =>
    scienceEvaluation?.visualFiles?.find(
      (entry) =>
        entry.objectId === file.object.id &&
        entry.checksum === file.object.checksum,
    );
  const revision =
    scienceEvaluation && scienceEvaluation.verdict !== 'blocked'
      ? capturedScienceRevision(
          files,
          scienceEvaluation?.visualFiles
            ? (file) => Boolean(visualFile(file))
            : undefined,
        )
      : undefined;
  const scope = {
    organizationId,
    workspaceId,
    ownerId,
    threadId: prompt.threadId,
  };
  const revisionPaths = revision
    ? {
        seriesId: revision.provenance.seriesId,
        manifestPrefix: revision.manifest.prefix,
      }
    : undefined;
  async function authorize(tx: TransactionSql) {
    signal.throwIfAborted();
    await tx`set local lock_timeout = '500ms'`;
    await lockWorkspaceStorageQuota(tx, organizationId, workspaceId);
    await current(tx);
    signal.throwIfAborted();
  }
  async function authorizeSciencePublication(tx: TransactionSql) {
    if (!scienceEvaluation) return;
    const pack = await readEmployeeMaterialsSciencePackState(
      {
        organizationId,
        workspaceId,
        ownerId,
        employeeInstanceId: prompt.employeeInstanceId,
      },
      tx,
      true,
    );
    if (!pack.enabled || pack.packVersion !== scienceEvaluation.packVersion)
      throw new ScienceCitationGateError('pack_not_enabled');
  }

  async function readReservations(tx: TransactionSql) {
    const rows = await tx<
      {
        id: string;
        state: string;
        checksum: string;
        object_key: string;
        size_bytes: string;
        media_type: string;
        visibility: string;
        immutable: boolean;
      }[]
    >`
      select id, state, checksum, object_key, size_bytes, media_type, visibility, immutable
      from allrice_storage_objects
      where id=any(${files.map(({ object }) => object.id)}::uuid[])
        and organization_id=${organizationId} and workspace_id=${workspaceId}
        and owner_id=${ownerId} and category='exports' and deleted_at is null
      order by id for update`;
    const reservations = new Map(rows.map((row) => [row.id, row]));
    for (const { object } of files) {
      const row = reservations.get(object.id);
      if (
        row &&
        ((row.state !== 'ready' && row.state !== 'pending') ||
          row.checksum !== object.checksum ||
          row.object_key !== object.key ||
          Number(row.size_bytes) !== object.sizeBytes ||
          row.media_type !== object.mediaType ||
          row.visibility !== 'private' ||
          !row.immutable)
      )
        throw new DataAccessError('not_found');
    }
    return reservations;
  }
  async function readCommittedOutcomes(
    tx: TransactionSql,
    ready: typeof files,
  ) {
    const outcomes = new Map<
      string,
      {
        versionId: string | null;
        receipt: ScienceDeliveryReceiptDetail | null;
      }
    >();
    if (!ready.length) return outcomes;
    const versions = await tx<
      { id: string; object_id: string; request_id: string }[]
    >`
      select d.id,d.object_id,a.request_id
      from allrice_deliverable_versions d
      join allrice_workbench_artifacts a on a.version_id=d.id
      where d.object_id=any(${ready.map(({ object }) => object.id)}::uuid[])
        and d.session_id=${prompt.threadId}
        and d.organization_id=${organizationId} and d.workspace_id=${workspaceId} and d.owner_id=${ownerId}`;
    const byObject = new Map(versions.map((row) => [row.object_id, row]));
    const receipts = await readCommittedScienceDeliveryReceipts(
      {
        organizationId,
        workspaceId,
        ownerId,
        runId,
        requestIds: ready.map(({ requestId }) => requestId),
      },
      tx,
    );
    for (const file of ready) {
      const version = byObject.get(file.object.id);
      const versionId =
        version?.request_id === file.requestId ? version.id : null;
      const receipt = receipts.get(file.requestId) ?? null;
      if (receipt) {
        if (
          receipt.candidateDigest !== file.object.checksum ||
          (receipt.citationVerdict === 'blocked' &&
            (receipt.deliverableVersionId || versionId)) ||
          (receipt.deliverableVersionId === null &&
            receipt.draftObjectId !== file.object.id)
        )
          throw new DataAccessError('not_found');
      } else if (!versionId) {
        throw new DataAccessError('not_found');
      }
      outcomes.set(file.requestId, {
        versionId: versionId ?? receipt?.deliverableVersionId ?? null,
        receipt,
      });
    }
    return outcomes;
  }
  const pending = await withRetryableTransaction(
    db,
    async (tx) => {
      await authorize(tx);
      await authorizeSciencePublication(tx);
      const reservations = await readReservations(tx);
      const ready = files.filter(
        ({ object }) => reservations.get(object.id)?.state === 'ready',
      );
      await readCommittedOutcomes(tx, ready);
      const writes = files.filter(
        ({ object }) => reservations.get(object.id)?.state !== 'ready',
      );
      const [quota] = await tx<{ remainder: string | null }[]>`
        select q.limit_bytes - coalesce(sum(o.size_bytes) filter (where o.state <> 'deleted'), 0) as remainder
        from allrice_workspaces w
        left join allrice_storage_quotas q on q.organization_id=w.organization_id and q.workspace_id=w.id
        left join allrice_storage_objects o on o.organization_id=w.organization_id and o.workspace_id=w.id
        where w.organization_id=${organizationId} and w.id=${workspaceId} and w.archived_at is null
        group by q.limit_bytes
      `;
      if (!quota) throw new DataAccessError('not_found');
      const newObjects = writes
        .filter(({ object }) => !reservations.has(object.id))
        .map(({ object }) => ({
          id: object.id,
          object_key: object.key,
          media_type: object.mediaType,
          size_bytes: object.sizeBytes,
          checksum: object.checksum,
        }));
      if (
        newObjects.length > 0 &&
        quota.remainder !== null &&
        newObjects.reduce((total, object) => total + object.size_bytes, 0) >
          Number(quota.remainder)
      )
        throw new DataAccessError('quota_exceeded');
      if (newObjects.length) {
        await tx`insert into allrice_storage_objects
          (id, organization_id, workspace_id, owner_id, object_key, category, media_type, size_bytes, checksum, visibility, immutable)
          select id, ${organizationId}, ${workspaceId}, ${ownerId}, object_key, 'exports', media_type, size_bytes, checksum, 'private', true
          from jsonb_populate_recordset(null::allrice_storage_objects, ${tx.json(newObjects)}::jsonb) order by id`;
        await tx`insert into allrice_audit_events
          (organization_id, workspace_id, actor_id, action, resource_type, resource_id, decision, reason)
          select ${organizationId}, ${workspaceId}, ${ownerId}, 'artifact.native_delivery.reserve',
            'storage_object', object_id, 'allowed', 'native_present'
          from unnest(${newObjects.map(({ id }) => id)}::uuid[]) as object_id order by object_id`;
      }
      const existing = writes.filter(({ object }) =>
        reservations.has(object.id),
      );
      if (existing.length)
        await tx`update allrice_storage_objects set updated_at=clock_timestamp()
        where id=any(${existing.map(({ object }) => object.id)}::uuid[]) and state='pending'`;
      if (revision && writes.length) {
        if (writes.length !== files.length)
          throw new ScienceReviewBoardError('invalid_annotation_state');
        await nativeDeliveryHeads(
          tx,
          scope,
          revision.target.prefix,
          revisionPaths,
        );
        await scienceRevisionParent(tx, candidate, revision.provenance, false);
      }
      return writes;
    },
    { site: 'd-entry-native-delivery.reserve', signal },
  );
  for (const { object, bytes } of pending) {
    signal.throwIfAborted();
    await storage.put(object, new Blob([new Uint8Array(bytes)]).stream());
  }
  const finalized = await withRetryableTransaction(
    db,
    async (tx) => {
      await authorize(tx);
      await authorizeSciencePublication(tx);
      const reservations = await readReservations(tx);
      if (files.some(({ object }) => !reservations.has(object.id)))
        throw new DataAccessError('not_found');
      const ready = files.filter(
        ({ object }) => reservations.get(object.id)?.state === 'ready',
      );
      const committed = await readCommittedOutcomes(tx, ready);
      const writing = files.filter(
        ({ object }) => reservations.get(object.id)?.state === 'pending',
      );
      if (ready.length + writing.length !== files.length)
        throw new DataAccessError('not_found');

      const blocked = scienceEvaluation?.verdict === 'blocked';
      const publishing = blocked ? [] : writing;
      const revisionHeads =
        revision && publishing.length
          ? await nativeDeliveryHeads(
              tx,
              scope,
              revision.target.prefix,
              revisionPaths,
            )
          : undefined;
      const heads =
        revisionHeads ??
        (await nativeDeliveryHeads(
          tx,
          scope,
          publishing.map(({ prefix }) => prefix),
        ));
      const names = await allocateWorkbenchFileNames(
        tx,
        scope,
        publishing
          .filter(({ prefix }) => !heads.has(prefix))
          .map(({ object, path }) => ({
            objectId: object.id,
            requested: posix.basename(path),
          })),
        [...heads.values()].map(({ file_name }) => file_name),
      );
      const initialParent =
        revision && publishing.length
          ? await scienceRevisionParent(
              tx,
              candidate,
              revision.provenance,
              true,
            )
          : undefined;
      const runningHeads = new Map<string, NonNullable<typeof initialParent>>();
      const versions = publishing.map((file) => {
        const match = heads.get(file.prefix);
        const lineage = revision?.target === file ? initialParent : match;
        const previous = lineage
          ? (runningHeads.get(lineage.series_id) ?? lineage)
          : undefined;
        const id = randomUUID();
        const seriesId = previous?.series_id ?? randomUUID();
        const version = (previous?.version ?? 0) + 1;
        runningHeads.set(seriesId, { id, series_id: seriesId, version });
        return {
          id,
          object_id: file.object.id,
          series_id: seriesId,
          version,
          parent_version_id: previous?.id ?? null,
          file_name: match?.file_name ?? names.get(file.object.id)!,
          format: file.format,
        };
      });
      const versionsByObject = new Map(
        versions.map((row) => [row.object_id, row.id]),
      );
      // A verified capture attests to the files in this one present call. Bind a
      // unique report and admitted visual within that capture and directory.
      const reportCount = new Map<string, number>();
      const reviewTargets = new Map<string, string | null>();
      for (const file of files) {
        const directory = posix.dirname(file.path);
        if (file.format === 'docx') {
          reportCount.set(directory, (reportCount.get(directory) ?? 0) + 1);
        }
        if (visualFile(file)) {
          reviewTargets.set(
            directory,
            reviewTargets.has(directory)
              ? null
              : (versionsByObject.get(file.object.id) ?? null),
          );
        }
      }
      const companionManifest = ({ path }: CapturedDEntryDeliveryFile) =>
        posix.basename(path).toLowerCase() === 'manifest.json' &&
        files.some(
          (sibling) =>
            posix.dirname(sibling.path) === posix.dirname(path) &&
            posix.basename(sibling.path).toLowerCase() !== 'manifest.json',
        );
      const artifacts = publishing.map((file) => {
        const visual = visualFile(file);
        const directory = posix.dirname(file.path);
        const reviewVersionId =
          file.format === 'docx' && reportCount.get(directory) === 1
            ? reviewTargets.get(directory)
            : undefined;
        return {
          version_id: versionsByObject.get(file.object.id)!,
          request_id: file.requestId,
          request_digest:
            'sha256:' +
            sha256(JSON.stringify([file.requestId, file.object.checksum])),
          provenance: {
            kind: 'tool_result',
            runId,
            operationId: null,
            stepId: candidate.executionId,
            nativeDeliveryGroup: sha256(
              JSON.stringify([
                capture.sessionId,
                capture.turn,
                capture.attemptId,
                directory,
              ]),
            ),
            ...(scienceEvaluation && {
              scienceBundle: {
                packId: scienceEvaluation.packId,
                packVersion: scienceEvaluation.packVersion,
                manifestType:
                  visual?.manifestType ?? scienceEvaluation.manifestType,
                citationVerdict: scienceEvaluation.verdict,
                ...(scienceEvaluation.visualFiles && {
                  visual: Boolean(visual),
                }),
                ...(visual?.preview && { preview: visual.preview }),
                ...(reviewVersionId && { reviewVersionId }),
                ...(revision?.target === file && revision.provenance),
                ...(companionManifest(file) && { companionManifest: true }),
              },
            }),
          },
        };
      });
      if (versions.length) {
        await tx`insert into allrice_deliverable_versions
          (id, organization_id, workspace_id, owner_id, object_id, series_id, version, parent_version_id, session_id, file_name, format)
          select id, ${organizationId}, ${workspaceId}, ${ownerId}, object_id, series_id,
            version, parent_version_id, ${prompt.threadId}, file_name, format
          from jsonb_populate_recordset(null::allrice_deliverable_versions, ${tx.json(versions)}::jsonb)
          order by id`;
        await tx`insert into allrice_workbench_artifacts
          (version_id, organization_id, workspace_id, owner_id, run_id, kind, provenance, request_id, request_digest)
          select version_id, ${organizationId}, ${workspaceId}, ${ownerId}, ${runId}, 'file',
            provenance, request_id, request_digest
          from jsonb_populate_recordset(null::allrice_workbench_artifacts, ${tx.json(artifacts as unknown as JSONValue)}::jsonb)
          order by version_id`;
      }
      if (writing.length)
        await tx`update allrice_storage_objects
        set state='ready',updated_at=clock_timestamp()
        where id=any(${writing.map(({ object }) => object.id)}::uuid[]) and state='pending'`;
      if (revision && initialParent)
        await addressScienceRevision(
          tx,
          candidate,
          revision.provenance,
          versionsByObject.get(revision.target.object.id)!,
        );

      const inputs: RecordScienceDeliveryReceiptInput[] = [];
      if (scienceEvaluation) {
        for (const file of files) {
          const existing = committed.get(file.requestId);
          if (
            existing?.receipt ||
            (existing && (blocked || scienceEvaluation.verdict === 'warn'))
          )
            continue;
          const { object, prefix, requestId, path, format } = file;
          const versionId =
            existing?.versionId ?? versionsByObject.get(object.id) ?? null;
          inputs.push({
            organizationId,
            workspaceId,
            ownerId,
            threadId: prompt.threadId,
            runId,
            requestId,
            packId: scienceEvaluation.packId,
            packVersion: scienceEvaluation.packVersion,
            manifestType: scienceEvaluation.manifestType,
            candidateDigest: object.checksum,
            inputTreeDigest: scienceEvaluation.inputTreeDigest,
            outputTreeDigest: scienceEvaluation.outputTreeDigest,
            deliverableVersionId: versionId,
            draftObjectId: blocked ? object.id : null,
            citationVerdict: scienceEvaluation.verdict,
            envLock: scienceEvaluation.envLock,
            citationSummary: {
              ...scienceEvaluation.citationSummary,
              ...(blocked && {
                draftDelivery: {
                  path,
                  fileName: posix.basename(path),
                  format,
                  mediaType: object.mediaType,
                  requestPrefix: prefix,
                  executionId: candidate.executionId,
                  sizeBytes: object.sizeBytes,
                  ...(companionManifest(file) && {
                    companionManifest: true as const,
                  }),
                },
              }),
            },
          });
        }
      }
      const recorded = await recordScienceDeliveryReceipts(tx, inputs);
      if (blocked && recorded.length)
        await tx`insert into allrice_audit_events
        (organization_id, workspace_id, actor_id, action, resource_type, resource_id, decision, reason, metadata)
        select organization_id,workspace_id,owner_id,'science.citation_gate.blocked','science_delivery_receipt',id,
          'denied','citation_l1_blocked',jsonb_build_object(
            'runId',run_id,'threadId',thread_id,'draftObjectId',draft_object_id,
            'candidateDigest',candidate_digest,'verdict',citation_verdict,
            'blockedCount',citation_summary->'blockedCount','warnCount',citation_summary->'warnCount')
        from allrice_science_delivery_receipts
        where id=any(${recorded.map(({ id }) => id)}::uuid[]) order by id`;
      const recordedByRequest = new Map(
        recorded.map((row) => [row.requestId, row]),
      );
      const receipts = files.flatMap(({ requestId }) => {
        const receipt =
          committed.get(requestId)?.receipt ?? recordedByRequest.get(requestId);
        return receipt ? [receipt] : [];
      });
      const versionIds = files.flatMap(({ requestId, object }) => {
        const versionId =
          committed.get(requestId)?.versionId ??
          versionsByObject.get(object.id);
        return versionId ? [versionId] : [];
      });
      const newlyPublished = publishing.map(({ object, path }) => ({
        object,
        path,
      }));
      // This check is deliberately after the writes and still before COMMIT.
      // A native call that canceled during publication cannot acquire a receipt.
      await current(tx);
      signal.throwIfAborted();
      return { versionIds, receipts, newlyPublished };
    },
    {
      site: 'd-entry-native-delivery.publish',
      signal,
      beforeAttempt: beforePublish ? () => beforePublish(signal) : undefined,
    },
  );
  const blockedReceipt = finalized.receipts.find(
    (receipt) => receipt.citationVerdict === 'blocked',
  );
  if (blockedReceipt) {
    const blockedError: ScienceGateBlockedError = blockedReceipt.citationSummary
      .blockedError ?? {
      code: 'SCIENCE_CITATION_BLOCKED',
      message: 'Blocked retracted or fabricated citation in delivery.',
      blockedCitations: blockedReceipt.citationSummary.entries
        .filter(
          (entry) =>
            entry.status === 'blocked_retracted' ||
            entry.status === 'blocked_fabricated',
        )
        .map((entry) => ({
          id: entry.id,
          doi: entry.doi,
          status: entry.status as 'blocked_retracted' | 'blocked_fabricated',
          reasons: entry.reasons,
          ...(entry.retractionNoticeDoi
            ? { retractionNoticeDoi: entry.retractionNoticeDoi }
            : {}),
          ...(entry.retractionReason
            ? { retractionReason: entry.retractionReason }
            : {}),
        })),
    };
    return {
      outcome: 'blocked',
      verdict: 'blocked',
      versionIds: [],
      receipts: finalized.receipts,
      blockedError,
    };
  }
  const unpromotedWarnReceipt = finalized.receipts.find(
    (receipt) =>
      receipt.citationVerdict === 'warn' &&
      !receipt.citationSummary.draftDelivery?.companionManifest &&
      receipt.deliverableVersionId === null,
  );
  if (unpromotedWarnReceipt) {
    return {
      outcome: 'warn_draft',
      verdict: 'warn',
      versionIds: [],
      receipts: finalized.receipts,
      warningIds: unpromotedWarnReceipt.citationSummary.warningIds,
    };
  }
  const rawVerdict =
    finalized.receipts[0]?.citationVerdict ??
    (scienceEvaluation ? scienceEvaluation.verdict : null);
  const committedVerdict: 'not_applicable' | 'pass' | 'warn' | null =
    rawVerdict === 'blocked' ? null : rawVerdict;
  for (const file of finalized.newlyPublished) {
    try {
      options?.onPublished?.(file);
    } catch {
      // Speculative work cannot change an already committed publication outcome.
    }
  }
  return {
    outcome: 'published',
    verdict: committedVerdict,
    versionIds: finalized.versionIds,
    receipts: finalized.receipts,
  };
}

type NativeDeliverySelection = {
  workspaceId: string;
  employeeInstanceId: string;
  threadId?: string;
};
type NativeDeliveryCoordinate = { coordinate: string; occurrence?: string };

/** Both preview and visible cards qualify the owned thread before this read. */
async function readDEntryNativeDeliveryProjection(
  context: RequestContext,
  selection: NativeDeliverySelection,
  coordinates: readonly NativeDeliveryCoordinate[],
) {
  const { threadId } = selection;
  if (
    !threadId ||
    context.actor.type !== 'user' ||
    context.workspaceId !== selection.workspaceId
  )
    throw new DataAccessError('not_found');

  const requested = coordinates.map(({ coordinate, occurrence }, index) => {
    const prefix = `dsh-delivery:${z.hash('sha256').parse(coordinate)}:`;
    return {
      index,
      prefix,
      request_id:
        occurrence === undefined
          ? null
          : prefix + z.hash('sha256').parse(occurrence),
    };
  });
  const sql = getDatabase();
  const currentReceipt = sql`
    left join lateral (
      select r0.manifest_type from allrice_science_delivery_receipts r0
      where r0.organization_id=d.organization_id and r0.workspace_id=d.workspace_id
        and r0.owner_id=d.owner_id and r0.thread_id=d.session_id and r0.deliverable_version_id=d.id
        and r0.run_id=a.run_id and r0.request_id=a.request_id and r0.candidate_digest=o.checksum
      order by r0.created_at desc, r0.id desc limit 1
    ) r on true`;
  const ready = sql`o.state='ready' and o.deleted_at is null and
    (o.retention_until is null or o.retention_until>clock_timestamp())`;
  const scope = sql`d.organization_id=${context.organizationId} and d.workspace_id=${selection.workspaceId}
    and d.owner_id=${context.actor.id} and d.session_id=${threadId}`;
  const rows = await sql<
    {
      index: number;
      object_id: string;
      file_name: string;
      media_type: string;
      size_bytes: string | number;
      series_id: string;
      version_id: string;
      science_visual: boolean | null;
      review_series_id: string | null;
      review_version_id: string | null;
    }[]
  >`
    select wanted.index, file.*, visual.series_id as review_series_id,
      visual.id as review_version_id
    from jsonb_to_recordset(${sql.json(requested)}::jsonb)
      as wanted(index int, prefix text, request_id text)
    join lateral (
      select d.object_id, d.file_name, o.media_type, o.size_bytes,
        d.series_id, d.id as version_id, (${scienceVisualCondition(sql)}) as science_visual,
        a.provenance #>> '{scienceBundle,reviewVersionId}' as associated_version,
        case when d.format='docx'
          and a.request_id like 'dsh-delivery:%'
          and a.provenance #>> '{scienceBundle,detachedHistory}' is distinct from 'true'
          and (a.provenance ? 'nativeDeliveryGroup' or
            a.provenance #>> '{scienceBundle,manifestType}' in (
              'research-report-delivery', 'research-figure-bundle',
              'research-computation-bundle', 'research-characterization-bundle'
            )
          ) then a.provenance #>> '{stepId}' end as report_step,
        a.provenance ->> 'nativeDeliveryGroup' as delivery_group,
        a.run_id as run_id, a.provenance #>> '{scienceBundle,packId}' as pack_id,
        a.provenance #>> '{scienceBundle,packVersion}' as pack_version
      from allrice_deliverable_versions d
      join allrice_workbench_artifacts a on a.version_id=d.id
      join allrice_chat_sessions s on s.id=d.session_id and s.organization_id=d.organization_id
        and s.workspace_id=d.workspace_id and s.owner_id=d.owner_id
      join allrice_storage_objects o on o.id=d.object_id
      ${currentReceipt}
      where ${scope} and ${ready}
        and s.execution_generation='4.0' and s.archived_at is null
        and (s.d_entry_native_root is not null or exists (
          select 1 from allrice_d_entry_employee_sessions root
          where root.thread_id=s.id and root.parent_native_session_id is null
            and root.organization_id=s.organization_id and root.workspace_id=s.workspace_id
            and root.person_id=s.owner_id and root.employee_instance_id=s.employee_instance_id
        ))
        and coalesce(s.employee_instance_id,s.employee_assignment_id)=${selection.employeeInstanceId}
        and (
          a.request_id=wanted.request_id or (wanted.request_id is null
            and left(a.request_id,length(wanted.prefix))=wanted.prefix
            and a.provenance #>> '{scienceBundle,detachedHistory}' is distinct from 'true')
        )
      order by d.version desc limit 1
    ) file on true
    left join lateral (
      select candidates.id, candidates.series_id from (
        select d.id, d.series_id, count(*) over() as matches
        from allrice_deliverable_versions d
        join allrice_workbench_artifacts a on a.version_id=d.id
        join allrice_storage_objects o on o.id=d.object_id
        ${currentReceipt}
        where ${scope} and ${ready} and (${scienceVisualCondition(sql)})
          and (
            d.id=case when pg_input_is_valid(file.associated_version,'uuid')
              then file.associated_version::uuid end
            or (file.associated_version is null and file.report_step is not null
              and a.run_id=file.run_id and a.provenance #>> '{stepId}'=file.report_step
              and a.request_id like 'dsh-delivery:%'
              and (
                (file.delivery_group is not null
                  and a.provenance ->> 'nativeDeliveryGroup'=file.delivery_group
                  and not exists (
                    select 1 from allrice_deliverable_versions other
                    join allrice_workbench_artifacts other_artifact on other_artifact.version_id=other.id
                    where other.session_id=d.session_id and other.organization_id=d.organization_id
                      and other.workspace_id=d.workspace_id and other.owner_id=d.owner_id
                      and other.format='docx' and other.series_id<>file.series_id
                      and other_artifact.run_id=file.run_id
                      and other_artifact.provenance ->> 'nativeDeliveryGroup'=file.delivery_group
                  ))
                or (file.delivery_group is null
                  and a.provenance #>> '{scienceBundle,packId}'=file.pack_id
                  and a.provenance #>> '{scienceBundle,packVersion}'=file.pack_version)
              ))
          )
      ) candidates where candidates.matches=1
    ) visual on true
  `;
  const resolved = new Map(
    rows.map((row) => {
      const scienceBundle = row.science_visual
        ? { seriesId: row.series_id, versionId: row.version_id }
        : row.review_series_id && row.review_version_id
          ? { seriesId: row.review_series_id, versionId: row.review_version_id }
          : undefined;
      return [
        row.index,
        {
          objectId: row.object_id,
          previewFile: {
            fileName: row.file_name,
            mediaType: row.media_type,
            sizeBytes: Number(row.size_bytes),
          },
          ...(scienceBundle && { scienceBundle }),
        },
      ] as const;
    }),
  );
  return coordinates.map((_, index) => resolved.get(index) ?? null);
}

export async function readDEntryNativeDeliveryBatch(
  context: RequestContext,
  selection: NativeDeliverySelection,
  coordinates: readonly Required<NativeDeliveryCoordinate>[],
) {
  return readDEntryNativeDeliveryProjection(context, selection, coordinates);
}

export async function resolveDEntryNativeDelivery(
  context: RequestContext,
  selection: NativeDeliverySelection,
  coordinate: string,
  occurrence?: string,
) {
  const [file] = await readDEntryNativeDeliveryProjection(context, selection, [
    { coordinate, occurrence },
  ]);
  if (!file) throw new DataAccessError('not_found');
  return {
    objectId: file.objectId,
    ...(file.scienceBundle && { scienceBundle: file.scienceBundle }),
  };
}

export async function findDEntryNativeDelivery(
  ...args: Parameters<typeof resolveDEntryNativeDelivery>
) {
  return (await resolveDEntryNativeDelivery(...args)).objectId;
}

/** Abandoned reservations are never served. Claim only expired pending rows
 * tagged by native delivery or a scoped workbench upload, then clean their
 * tombstoned bytes.
 * An interrupted sweep can resume from the tombstone without re-opening it. */
export async function sweepDEntryNativeDeliveryReservations(
  storage: StoragePort,
  signal: AbortSignal,
  db = getDatabase(),
) {
  signal.throwIfAborted();
  await db`
    with expired as (
      select o.id from allrice_storage_objects o
      where o.state='pending' and o.updated_at < clock_timestamp() - interval '1 hour'
        and exists (
          select 1 from allrice_audit_events a
          where a.resource_id=o.id and a.organization_id=o.organization_id
            and a.workspace_id=o.workspace_id and a.actor_id=o.owner_id
            and ((o.category='exports' and a.action='artifact.native_delivery.reserve')
              or (o.category='uploads' and a.action='workbench.file.upload.scoped'))
        )
      order by o.updated_at, o.id limit 32 for update of o skip locked
    )
    update allrice_storage_objects o
    set state='deleted', deleted_at=clock_timestamp(), updated_at=clock_timestamp()
    from expired where o.id=expired.id and o.state='pending'
  `;
  const deleted = await db<
    {
      id: string;
      organization_id: string;
      workspace_id: string;
      owner_id: string;
      object_key: string;
      checksum: string;
      category: 'exports' | 'uploads';
      media_type: string;
      size_bytes: string;
      deleted_at: Date;
    }[]
  >`
    select o.id, o.organization_id, o.workspace_id, o.owner_id, o.object_key,
      o.checksum, o.category, o.media_type, o.size_bytes, o.deleted_at
    from allrice_storage_objects o
    where o.state='deleted' and o.deleted_at < clock_timestamp() - interval '5 minutes'
      and (o.category<>'uploads' or o.updated_at < clock_timestamp() - interval '5 minutes')
      and exists (
        select 1 from allrice_audit_events a
        where a.resource_id=o.id and a.organization_id=o.organization_id
          and a.workspace_id=o.workspace_id and a.actor_id=o.owner_id
          and ((o.category='exports' and a.action='artifact.native_delivery.reserve')
            or (o.category='uploads' and a.action='workbench.file.upload.scoped'))
      ) and (o.category='uploads' or not exists (
        select 1 from allrice_audit_events a
        where a.resource_id=o.id and a.organization_id=o.organization_id
          and a.workspace_id=o.workspace_id and a.actor_id=o.owner_id
          and a.action='artifact.native_delivery.swept'
      ))
    order by o.updated_at, o.id limit 32
  `;
  for (const row of deleted) {
    signal.throwIfAborted();
    try {
      await storage.delete({
        id: row.id,
        organizationId: row.organization_id,
        workspaceId: row.workspace_id,
        ownerId: row.owner_id,
        key: row.object_key,
        mediaType: row.media_type,
        checksum: row.checksum,
        sizeBytes: Number(row.size_bytes),
        immutable: false,
        retentionUntil: null,
        deletedAt: row.deleted_at.toISOString(),
      });
    } catch {
      signal.throwIfAborted();
      // Retry behind other tombstones, including ones on the next page.
      await db`update allrice_storage_objects set updated_at=clock_timestamp()
        where id=${row.id} and state='deleted'`;
      continue;
    }
    const action =
      row.category === 'uploads'
        ? 'workbench.file.upload.swept'
        : 'artifact.native_delivery.swept';
    await db.begin(async (tx) => {
      // Keep the network deletion outside the transaction. Once it succeeds,
      // workers serialize just the acknowledgement and its audit event.
      const [tombstone] = await tx`select id from allrice_storage_objects
        where id=${row.id} and state='deleted' for update`;
      if (!tombstone) return;
      if (row.category === 'uploads') {
        // A prior deletion cannot fence a late external put. Revisit these
        // tombstones in bounded batches, oldest observation first.
        await tx`update allrice_storage_objects set updated_at=clock_timestamp()
          where id=${row.id}`;
      }
      await tx`insert into allrice_audit_events
      (organization_id, workspace_id, actor_id, action, resource_type, resource_id, decision, reason)
      select ${row.organization_id}, ${row.workspace_id}, ${row.owner_id},
        ${action}, 'storage_object', ${row.id}, 'allowed', 'expired_reservation'
      where not exists (select 1 from allrice_audit_events
        where organization_id=${row.organization_id} and workspace_id=${row.workspace_id}
          and actor_id=${row.owner_id} and resource_id=${row.id} and action=${action})`;
    });
  }
}
