/**
 * 4.2.5 L1 Science Citation Gate storage ledger & human override CAS publisher.
 *
 * Canonical lock order (D4.1 / D4.2, aligned with storage-quota-lock-order.md,
 * d-entry-native-delivery.ts, and science-pack.ts):
 *   1. lockWorkspaceStorageQuota (pg_advisory_xact_lock, seed 42)
 *   2. allrice_organizations / allrice_workspaces / allrice_users / allrice_sessions /
 *      allrice_memberships / allrice_organization_people (FOR SHARE via readContentPrincipal)
 *   3. allrice_organization_industry_packs (FOR SHARE)
 *   4. allrice_employee_instances / allrice_employee_module_bindings / release policy (FOR SHARE)
 *   5. allrice_science_delivery_receipts (FOR UPDATE) -> allrice_chat_sessions (FOR SHARE)
 *   6. allrice_storage_objects (ORDER BY id FOR UPDATE)
 *   7. Revision only: parent version FOR SHARE NOWAIT -> submitted feedback ORDER BY id FOR UPDATE NOWAIT
 *   8. allrice_deliverable_versions / allrice_workbench_artifacts / allrice_science_gate_overrides
 *
 * Transaction discipline (D3):
 *   - External citation verification & StoragePort byte I/O ALWAYS happen outside PG transactions.
 *   - Write transactions enforce local lock_timeout='500ms' and statement_timeout='2000ms'.
 *   - Read paths run in REPEATABLE READ READ ONLY with zero row/advisory locks.
 *   - Idempotent inserts use targetless ON CONFLICT DO NOTHING + same-tx read-back verification (D4.5).
 */
import { createHash, randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { z } from 'zod';
import {
  DeliveryFormatSchema,
  IndustryPackIdSchema,
  MATERIALS_SCIENCE_PACK_ID,
  ScienceCitationVerdictSchema,
  ScienceDeliveryReceiptSummarySchema,
  ScienceGateOverrideInputSchema,
  ScienceManifestTypeSchema,
  TimestampSchema,
  UuidSchema,
  type IndustryPackId,
  type RequestContext,
  type ScienceCitationVerdict,
  type ScienceDeliveryReceiptSummary,
  type ScienceManifestType,
} from '@allrice/contracts';
import { getDatabase } from './core/client.ts';
import { lockWorkspaceStorageQuota } from './core/storage-quota.ts';
import { readContentPrincipal } from './content-maintenance.ts';
import { readDEntryOrganizationRelease } from './d-entry-release-policy.ts';
import { DataAccessError } from './data.ts';
import {
  addressScienceRevision,
  nativeDeliveryHeads,
  scienceRevisionParent,
  ScienceRevisionSchema,
} from './native-delivery-lineage.ts';
import { allocateWorkbenchFileName } from './workbench-file-name.ts';

type Db = ReturnType<typeof getDatabase>;
type Sql = Db | postgres.TransactionSql;

const sha256 = (input: string | Uint8Array) =>
  createHash('sha256').update(input).digest('hex');

const DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const SemverSchema = z.string().regex(/^\d+\.\d+\.\d+$/);

export type ScienceCitationGateErrorCode =
  | 'receipt_not_found'
  | 'receipt_blocked_unoverridable'
  | 'receipt_not_warn'
  | 'receipt_already_published'
  | 'receipt_digest_mismatch'
  | 'receipt_warning_mismatch'
  | 'receipt_draft_missing'
  | 'pack_not_enabled'
  | 'employee_not_found'
  | 'override_conflict';

export class ScienceCitationGateError extends Error {
  constructor(
    readonly code: ScienceCitationGateErrorCode,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(code);
    this.name = 'ScienceCitationGateError';
  }
}

export const ScienceCitationEntryStatusSchema = z.enum([
  'verified',
  'warn_unverified',
  'blocked_retracted',
  'blocked_fabricated',
]);
export type ScienceCitationEntryStatus = z.infer<
  typeof ScienceCitationEntryStatusSchema
>;

export const ScienceCitationSourceOutcomeSchema = z.enum([
  'found',
  'not_found',
  'retracted',
  'rate_limited',
  'timeout',
  'upstream_error',
  'network_error',
  'skipped',
  'not_configured',
]);
export type ScienceCitationSourceOutcome = z.infer<
  typeof ScienceCitationSourceOutcomeSchema
>;

export const ScienceCitationEntrySchema = z
  .object({
    id: z.string().min(1).max(120),
    doi: z.string().min(1).max(256),
    status: ScienceCitationEntryStatusSchema,
    reasons: z.array(z.string().min(1).max(120)).max(20),
    sources: z
      .object({
        crossref: ScienceCitationSourceOutcomeSchema.optional(),
        openalex: ScienceCitationSourceOutcomeSchema.optional(),
        retractionWatch: ScienceCitationSourceOutcomeSchema.optional(),
        semanticScholar: ScienceCitationSourceOutcomeSchema.optional(),
      })
      .strict(),
    url: z.string().max(512).nullable().optional(),
    title: z.string().max(500).nullable().optional(),
    firstAuthor: z.string().max(200).nullable().optional(),
    year: z.number().int().min(1600).max(2200).nullable().optional(),
    retractionNoticeDoi: z.string().max(256).nullable().optional(),
    retractionDate: z.string().max(64).nullable().optional(),
    retractionReason: z.string().max(500).nullable().optional(),
  })
  .strict();
export type ScienceCitationEntry = z.infer<typeof ScienceCitationEntrySchema>;

export const ScienceGateBlockedCitationSchema = z
  .object({
    id: z.string().min(1).max(120),
    doi: z.string().min(1).max(256),
    status: z.enum(['blocked_retracted', 'blocked_fabricated']),
    reasons: z.array(z.string().min(1).max(120)).min(1).max(20),
    retractionNoticeDoi: z.string().max(256).nullable().optional(),
    retractionReason: z.string().max(500).nullable().optional(),
  })
  .strict();
export type ScienceGateBlockedCitation = z.infer<
  typeof ScienceGateBlockedCitationSchema
>;

export const ScienceGateBlockedErrorSchema = z
  .object({
    code: z.literal('SCIENCE_CITATION_BLOCKED'),
    message: z.string().min(1).max(1000),
    blockedCitations: z.array(ScienceGateBlockedCitationSchema).min(1).max(50),
  })
  .strict();
export type ScienceGateBlockedError = z.infer<
  typeof ScienceGateBlockedErrorSchema
>;

export const ScienceGateDraftDeliveryMetaSchema = z
  .object({
    path: z.string().min(1).max(1024),
    fileName: z.string().min(1).max(255),
    format: DeliveryFormatSchema,
    mediaType: z.string().min(1).max(200),
    requestPrefix: z.string().min(1).max(120),
    executionId: UuidSchema,
    revision: ScienceRevisionSchema.optional(),
    companionManifest: z.literal(true).optional(),
    sizeBytes: z.number().int().nonnegative().safe(),
  })
  .strict();
export type ScienceGateDraftDeliveryMeta = z.infer<
  typeof ScienceGateDraftDeliveryMetaSchema
>;

export const ScienceCitationSummarySchema = z
  .object({
    totalCitations: z.number().int().nonnegative(),
    verifiedCount: z.number().int().nonnegative(),
    warnCount: z.number().int().nonnegative(),
    blockedCount: z.number().int().nonnegative(),
    retractedCount: z.number().int().nonnegative(),
    fabricatedCount: z.number().int().nonnegative(),
    warningIds: z.array(z.string().min(1).max(120)).max(50),
    providerSkipped: z
      .record(z.string().min(1).max(64), z.string().min(1).max(120))
      .optional(),
    entries: z.array(ScienceCitationEntrySchema).max(200),
    blockedError: ScienceGateBlockedErrorSchema.optional(),
    draftDelivery: ScienceGateDraftDeliveryMetaSchema.optional(),
  })
  .strict();
export type ScienceCitationSummary = z.infer<
  typeof ScienceCitationSummarySchema
>;

export const ScienceGateEvaluationSchema = z
  .object({
    packId: IndustryPackIdSchema,
    packVersion: SemverSchema,
    manifestType: ScienceManifestTypeSchema,
    inputTreeDigest: DigestSchema,
    outputTreeDigest: DigestSchema,
    verdict: ScienceCitationVerdictSchema,
    citationSummary: ScienceCitationSummarySchema,
    envLock: z.record(z.string(), z.unknown()),
  })
  .strict()
  .superRefine((value, ctx) => {
    const summary = value.citationSummary;
    if (value.verdict === 'not_applicable') {
      if (
        summary.totalCitations !== 0 ||
        summary.blockedCount !== 0 ||
        summary.warnCount !== 0 ||
        summary.warningIds.length !== 0
      ) {
        ctx.addIssue({
          code: 'custom',
          message:
            'not_applicable verdict requires zero citations and warnings',
        });
      }
      return;
    }
    if (value.verdict === 'pass') {
      if (
        summary.totalCitations < 1 ||
        summary.blockedCount !== 0 ||
        summary.warnCount !== 0 ||
        summary.warningIds.length !== 0
      ) {
        ctx.addIssue({
          code: 'custom',
          message:
            'pass verdict requires at least one verified citation and zero warnings/blocks',
        });
      }
      return;
    }
    if (value.verdict === 'warn') {
      if (summary.blockedCount !== 0 || summary.warningIds.length < 1) {
        ctx.addIssue({
          code: 'custom',
          message:
            'warn verdict requires zero blocks and at least one warningId',
        });
      }
      return;
    }
    if (value.verdict === 'blocked') {
      if (summary.blockedCount < 1 || !summary.blockedError) {
        ctx.addIssue({
          code: 'custom',
          message:
            'blocked verdict requires blockedCount >= 1 and structured blockedError',
        });
      }
    }
  });
export type ScienceGateEvaluation = z.infer<typeof ScienceGateEvaluationSchema>;

export const ScienceGateOverrideRecordSchema = z
  .object({
    id: UuidSchema,
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    receiptId: UuidSchema,
    candidateDigest: DigestSchema,
    actorId: UuidSchema,
    warningIds: z.array(z.string().min(1).max(120)).min(1).max(50),
    reason: z.string().min(5).max(500),
    publishedVersionId: UuidSchema.nullable(),
    createdAt: TimestampSchema,
  })
  .strict();
export type ScienceGateOverrideRecord = z.infer<
  typeof ScienceGateOverrideRecordSchema
>;

export const ScienceDeliveryReceiptDetailSchema =
  ScienceDeliveryReceiptSummarySchema.extend({
    citationSummary: ScienceCitationSummarySchema,
    envLock: z.record(z.string(), z.unknown()),
    override: ScienceGateOverrideRecordSchema.nullable(),
  }).strict();
export type ScienceDeliveryReceiptDetail = z.infer<
  typeof ScienceDeliveryReceiptDetailSchema
>;

export const ScienceGateOverrideResultSchema = z
  .object({
    overrideId: UuidSchema,
    receiptId: UuidSchema,
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    publishedVersionId: UuidSchema,
    seriesId: UuidSchema,
    version: z.number().int().positive(),
    fileName: z.string().min(1).max(255),
    candidateDigest: DigestSchema,
    actorId: UuidSchema,
    warningIds: z.array(z.string().min(1).max(120)).min(1).max(50),
    reason: z.string().min(5).max(500),
    createdAt: TimestampSchema,
  })
  .strict();
export type ScienceGateOverrideResult = z.infer<
  typeof ScienceGateOverrideResultSchema
>;

export type EmployeeMaterialsSciencePackState =
  | {
      enabled: true;
      packId: typeof MATERIALS_SCIENCE_PACK_ID;
      packVersion: string;
      releaseDigest: string;
      memoryTierMiB: number;
      revision: number;
    }
  | { enabled: false };

type ReceiptRow = {
  id: string;
  organization_id: string;
  workspace_id: string;
  owner_id: string;
  thread_id: string;
  run_id: string;
  request_id: string;
  pack_id: string;
  pack_version: string;
  manifest_type: string;
  candidate_digest: string;
  input_tree_digest: string;
  output_tree_digest: string;
  deliverable_version_id: string | null;
  draft_object_id: string | null;
  citation_verdict: string;
  citation_summary: unknown;
  env_lock: unknown;
  created_at: Date;
};

type OverrideRow = {
  id: string;
  organization_id: string;
  workspace_id: string;
  receipt_id: string;
  candidate_digest: string;
  actor_id: string;
  warning_ids: unknown;
  reason: string;
  published_version_id: string | null;
  created_at: Date;
};

type ReceiptWithOverrideRow = ReceiptRow & {
  override_id: string | null;
  override_actor_id: string | null;
  override_warning_ids: unknown;
  override_reason: string | null;
  override_published_version_id: string | null;
  override_created_at: Date | null;
};

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    const parsed = JSON.parse(value) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
    return {};
  }
  if (value && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>;
  return {};
}

function parseJsonArray(value: unknown): unknown[] {
  if (typeof value === 'string') {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  }
  return Array.isArray(value) ? value : [];
}

function toReceiptSummary(row: ReceiptRow): ScienceDeliveryReceiptSummary {
  return ScienceDeliveryReceiptSummarySchema.parse({
    id: row.id,
    organizationId: row.organization_id,
    workspaceId: row.workspace_id,
    ownerId: row.owner_id,
    threadId: row.thread_id,
    runId: row.run_id,
    requestId: row.request_id,
    packId: row.pack_id,
    packVersion: row.pack_version,
    manifestType: row.manifest_type,
    candidateDigest: row.candidate_digest,
    inputTreeDigest: row.input_tree_digest,
    outputTreeDigest: row.output_tree_digest,
    deliverableVersionId: row.deliverable_version_id,
    draftObjectId: row.draft_object_id,
    citationVerdict: row.citation_verdict,
    createdAt: row.created_at.toISOString(),
  });
}

function toReceiptDetail(
  row: ReceiptRow,
  override: OverrideRow | null = null,
): ScienceDeliveryReceiptDetail {
  const summary = toReceiptSummary(row);
  return ScienceDeliveryReceiptDetailSchema.parse({
    ...summary,
    citationSummary: ScienceCitationSummarySchema.parse(
      parseJsonObject(row.citation_summary),
    ),
    envLock: parseJsonObject(row.env_lock),
    override: override
      ? ScienceGateOverrideRecordSchema.parse({
          id: override.id,
          organizationId: override.organization_id,
          workspaceId: override.workspace_id,
          receiptId: override.receipt_id,
          candidateDigest: override.candidate_digest,
          actorId: override.actor_id,
          warningIds: parseJsonArray(override.warning_ids),
          reason: override.reason,
          publishedVersionId: override.published_version_id,
          createdAt: override.created_at.toISOString(),
        })
      : null,
  });
}

function toReceiptDetailFromJoined(
  row: ReceiptWithOverrideRow,
): ScienceDeliveryReceiptDetail {
  const override: OverrideRow | null =
    row.override_id &&
    row.override_actor_id &&
    row.override_reason &&
    row.override_created_at
      ? {
          id: row.override_id,
          organization_id: row.organization_id,
          workspace_id: row.workspace_id,
          receipt_id: row.id,
          candidate_digest: row.candidate_digest,
          actor_id: row.override_actor_id,
          warning_ids: row.override_warning_ids,
          reason: row.override_reason,
          published_version_id: row.override_published_version_id,
          created_at: row.override_created_at,
        }
      : null;
  return toReceiptDetail(row, override);
}

/**
 * Fast O(1), zero-lock PK lookup checking whether `allrice.materials-science`
 * is enabled for an organization (used once at VM adapter preparation; every
 * host Materials Project proxy request STILL re-verifies org + employee opt-out
 * state in real time before and after fetching).
 */
export async function isOrganizationMaterialsSciencePackEnabled(
  organizationIdInput: string,
  sql: Sql = getDatabase(),
): Promise<boolean> {
  const organizationId = UuidSchema.parse(organizationIdInput).toLowerCase();
  const [row] = await sql<{ enabled: boolean }[]>`
    select enabled
    from allrice_organization_industry_packs
    where organization_id = ${organizationId}
      and pack_id = ${MATERIALS_SCIENCE_PACK_ID}
    limit 1`;
  return row?.enabled === true;
}

/**
 * Single O(1) indexed lookup verifying whether `allrice.materials-science` is
 * enabled for the organization and not opted out for the employee instance.
 * Takes zero locks when `lockForWrite` is false (default).
 */
export async function readEmployeeMaterialsSciencePackState(
  scope: {
    organizationId: string;
    workspaceId: string;
    ownerId: string;
    employeeInstanceId: string;
  },
  sql: Sql = getDatabase(),
  lockForWrite = false,
  signal?: AbortSignal,
): Promise<EmployeeMaterialsSciencePackState> {
  signal?.throwIfAborted();
  const organizationId = UuidSchema.parse(scope.organizationId).toLowerCase();
  const workspaceId = UuidSchema.parse(scope.workspaceId).toLowerCase();
  const ownerId = UuidSchema.parse(scope.ownerId).toLowerCase();
  const employeeInstanceId = UuidSchema.parse(
    scope.employeeInstanceId,
  ).toLowerCase();

  type Row = {
    pack_version: string;
    release_digest: string;
    memory_tier_mib: number;
    revision: number;
    revoked_at: Date | null;
  };

  async function runAbortable<T>(
    query: Promise<T> & { cancel?: () => unknown },
  ): Promise<T> {
    if (!signal) return query;
    signal.throwIfAborted();
    const onAbort = () => {
      try {
        void Promise.resolve(query.cancel?.()).catch(() => {});
      } catch {
        // Ignore synchronous cancellation channel errors; signal.throwIfAborted() surfaces abort.
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const result = await query;
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (signal.aborted) {
        signal.throwIfAborted();
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  let row: Row | undefined;
  if (lockForWrite) {
    // Follows global lock order: org_industry_packs FOR SHARE -> employee_module_bindings FOR SHARE.
    const [pack] = await runAbortable(sql<
      {
        pack_version: string;
        release_digest: string;
        memory_tier_mib: number;
        revision: number;
      }[]
    >`
      select pack_version, release_digest, memory_tier_mib, revision
      from allrice_organization_industry_packs
      where organization_id = ${organizationId}
        and pack_id = ${MATERIALS_SCIENCE_PACK_ID}
        and enabled = true
      for share`);
    if (!pack) return { enabled: false };
    const [binding] = await runAbortable(sql<{ revoked_at: Date | null }[]>`
      select revoked_at
      from allrice_employee_module_bindings
      where organization_id = ${organizationId}
        and workspace_id = ${workspaceId}
        and owner_id = ${ownerId}
        and instance_id = ${employeeInstanceId}
        and module_id = ${MATERIALS_SCIENCE_PACK_ID}
      for share`);
    row = { ...pack, revoked_at: binding?.revoked_at ?? null };
  } else {
    const [joined] = await runAbortable(sql<Row[]>`
      select
        p.pack_version,
        p.release_digest,
        p.memory_tier_mib,
        p.revision,
        b.revoked_at
      from allrice_organization_industry_packs p
      left join allrice_employee_module_bindings b
        on b.organization_id = p.organization_id
        and b.workspace_id = ${workspaceId}
        and b.owner_id = ${ownerId}
        and b.instance_id = ${employeeInstanceId}
        and b.module_id = p.pack_id
      where p.organization_id = ${organizationId}
        and p.pack_id = ${MATERIALS_SCIENCE_PACK_ID}
        and p.enabled = true`);
    row = joined;
  }

  if (!row || row.revoked_at !== null) return { enabled: false };
  return {
    enabled: true,
    packId: MATERIALS_SCIENCE_PACK_ID,
    packVersion: row.pack_version,
    releaseDigest: row.release_digest,
    memoryTierMiB: row.memory_tier_mib,
    revision: row.revision,
  };
}

export interface RecordScienceDeliveryReceiptInput {
  id?: string;
  organizationId: string;
  workspaceId: string;
  ownerId: string;
  threadId: string;
  runId: string;
  requestId: string;
  packId: IndustryPackId;
  packVersion: string;
  manifestType: ScienceManifestType;
  candidateDigest: string;
  inputTreeDigest: string;
  outputTreeDigest: string;
  deliverableVersionId: string | null;
  draftObjectId: string | null;
  citationVerdict: ScienceCitationVerdict;
  citationSummary: ScienceCitationSummary;
  envLock: Record<string, unknown>;
}

/**
 * Records an immutable L1 science delivery receipt inside an already-open short
 * PG transaction (STRICT D3: all external verification must finish beforehand).
 * Uses targetless ON CONFLICT DO NOTHING + same-transaction read-back (D4.5).
 */
export async function recordScienceDeliveryReceipt(
  tx: postgres.TransactionSql,
  rawInput: RecordScienceDeliveryReceiptInput,
): Promise<ScienceDeliveryReceiptDetail> {
  const organizationId = UuidSchema.parse(
    rawInput.organizationId,
  ).toLowerCase();
  const workspaceId = UuidSchema.parse(rawInput.workspaceId).toLowerCase();
  const ownerId = UuidSchema.parse(rawInput.ownerId).toLowerCase();
  const threadId = UuidSchema.parse(rawInput.threadId).toLowerCase();
  const runId = UuidSchema.parse(rawInput.runId).toLowerCase();
  const requestId = z.string().min(1).max(255).parse(rawInput.requestId);
  const packId = IndustryPackIdSchema.parse(rawInput.packId);
  const packVersion = SemverSchema.parse(rawInput.packVersion);
  const manifestType = ScienceManifestTypeSchema.parse(rawInput.manifestType);
  const candidateDigest = DigestSchema.parse(rawInput.candidateDigest);
  const inputTreeDigest = DigestSchema.parse(rawInput.inputTreeDigest);
  const outputTreeDigest = DigestSchema.parse(rawInput.outputTreeDigest);
  const deliverableVersionId = rawInput.deliverableVersionId
    ? UuidSchema.parse(rawInput.deliverableVersionId).toLowerCase()
    : null;
  const draftObjectId = rawInput.draftObjectId
    ? UuidSchema.parse(rawInput.draftObjectId).toLowerCase()
    : null;
  const citationVerdict = ScienceCitationVerdictSchema.parse(
    rawInput.citationVerdict,
  );
  const citationSummary = ScienceCitationSummarySchema.parse(
    rawInput.citationSummary,
  );
  const envLock = z.record(z.string(), z.unknown()).parse(rawInput.envLock);
  const id = (
    rawInput.id ? UuidSchema.parse(rawInput.id) : randomUUID()
  ).toLowerCase();

  // Application-layer mirror of DB CHECK constraint: blocked receipts MUST NEVER
  // link to an official deliverable_version_id.
  if (citationVerdict === 'blocked' && deliverableVersionId !== null) {
    throw new ScienceCitationGateError('receipt_blocked_unoverridable');
  }
  if (citationVerdict === 'warn' && deliverableVersionId !== null) {
    throw new ScienceCitationGateError('override_conflict');
  }
  if (
    (citationVerdict === 'warn' || citationVerdict === 'blocked') &&
    draftObjectId === null
  ) {
    throw new ScienceCitationGateError('receipt_draft_missing');
  }

  const [inserted] = await tx<ReceiptRow[]>`
    insert into allrice_science_delivery_receipts (
      id,
      organization_id,
      workspace_id,
      owner_id,
      thread_id,
      run_id,
      request_id,
      pack_id,
      pack_version,
      manifest_type,
      candidate_digest,
      input_tree_digest,
      output_tree_digest,
      deliverable_version_id,
      draft_object_id,
      citation_verdict,
      citation_summary,
      env_lock
    )
    values (
      ${id},
      ${organizationId},
      ${workspaceId},
      ${ownerId},
      ${threadId},
      ${runId},
      ${requestId},
      ${packId},
      ${packVersion},
      ${manifestType},
      ${candidateDigest},
      ${inputTreeDigest},
      ${outputTreeDigest},
      ${deliverableVersionId},
      ${draftObjectId},
      ${citationVerdict},
      ${tx.json(citationSummary as unknown as postgres.JSONValue)},
      ${tx.json(envLock as unknown as postgres.JSONValue)}
    )
    on conflict do nothing
    returning
      id,
      organization_id,
      workspace_id,
      owner_id,
      thread_id,
      run_id,
      request_id,
      pack_id,
      pack_version,
      manifest_type,
      candidate_digest,
      input_tree_digest,
      output_tree_digest,
      deliverable_version_id,
      draft_object_id,
      citation_verdict,
      citation_summary,
      env_lock,
      created_at`;

  if (inserted) return toReceiptDetail(inserted, null);

  // Targetless ON CONFLICT DO NOTHING collided -> same-transaction read-back verification (D4.5).
  const [existing] = await tx<ReceiptWithOverrideRow[]>`
    select
      r.id,
      r.organization_id,
      r.workspace_id,
      r.owner_id,
      r.thread_id,
      r.run_id,
      r.request_id,
      r.pack_id,
      r.pack_version,
      r.manifest_type,
      r.candidate_digest,
      r.input_tree_digest,
      r.output_tree_digest,
      r.deliverable_version_id,
      r.draft_object_id,
      r.citation_verdict,
      r.citation_summary,
      r.env_lock,
      r.created_at,
      o.id as override_id,
      o.actor_id as override_actor_id,
      o.warning_ids as override_warning_ids,
      o.reason as override_reason,
      o.published_version_id as override_published_version_id,
      o.created_at as override_created_at
    from allrice_science_delivery_receipts r
    left join allrice_science_gate_overrides o
      on o.organization_id = r.organization_id
      and o.workspace_id = r.workspace_id
      and o.receipt_id = r.id
      and o.candidate_digest = r.candidate_digest
    where r.organization_id = ${organizationId}
      and r.workspace_id = ${workspaceId}
      and r.run_id = ${runId}
      and r.request_id = ${requestId}`;

  if (
    !existing ||
    existing.owner_id !== ownerId ||
    existing.thread_id !== threadId ||
    existing.pack_id !== packId ||
    existing.pack_version !== packVersion ||
    existing.manifest_type !== manifestType ||
    existing.candidate_digest !== candidateDigest ||
    existing.citation_verdict !== citationVerdict ||
    (draftObjectId !== null && existing.draft_object_id !== draftObjectId) ||
    (deliverableVersionId !== null &&
      existing.deliverable_version_id !== deliverableVersionId)
  ) {
    throw new ScienceCitationGateError('override_conflict');
  }
  return toReceiptDetailFromJoined(existing);
}

/**
 * O(1) zero-lock lookup of already-committed science delivery receipts for a
 * native run + file request_id batch. Uses the unique index on
 * `(organization_id, workspace_id, run_id, request_id)` so delivery retries
 * replay committed outcomes deterministically without re-hitting external
 * citation upstreams or suffering cross-attempt verdict drift.
 */
export async function readCommittedScienceDeliveryReceipts(
  input: {
    organizationId: string;
    workspaceId: string;
    ownerId: string;
    runId: string;
    requestIds: readonly string[];
  },
  sql: Sql = getDatabase(),
): Promise<Map<string, ScienceDeliveryReceiptDetail>> {
  const result = new Map<string, ScienceDeliveryReceiptDetail>();
  if (input.requestIds.length === 0) return result;
  const organizationId = UuidSchema.parse(input.organizationId).toLowerCase();
  const workspaceId = UuidSchema.parse(input.workspaceId).toLowerCase();
  const ownerId = UuidSchema.parse(input.ownerId).toLowerCase();
  const runId = UuidSchema.parse(input.runId).toLowerCase();
  const requestIds = [...new Set(input.requestIds)].slice(0, 64);

  const rows = await sql<ReceiptWithOverrideRow[]>`
    select
      r.id,
      r.organization_id,
      r.workspace_id,
      r.owner_id,
      r.thread_id,
      r.run_id,
      r.request_id,
      r.pack_id,
      r.pack_version,
      r.manifest_type,
      r.candidate_digest,
      r.input_tree_digest,
      r.output_tree_digest,
      r.deliverable_version_id,
      r.draft_object_id,
      r.citation_verdict,
      r.citation_summary,
      r.env_lock,
      r.created_at,
      o.id as override_id,
      o.actor_id as override_actor_id,
      o.warning_ids as override_warning_ids,
      o.reason as override_reason,
      o.published_version_id as override_published_version_id,
      o.created_at as override_created_at
    from allrice_science_delivery_receipts r
    left join allrice_science_gate_overrides o
      on o.organization_id = r.organization_id
      and o.workspace_id = r.workspace_id
      and o.receipt_id = r.id
      and o.candidate_digest = r.candidate_digest
    where r.organization_id = ${organizationId}
      and r.workspace_id = ${workspaceId}
      and r.owner_id = ${ownerId}
      and r.run_id = ${runId}
      and r.request_id in ${sql(requestIds)}
    order by r.created_at asc, r.id asc`;

  for (const row of rows) {
    result.set(row.request_id, toReceiptDetailFromJoined(row));
  }
  return result;
}

function requireUserActorId(context: RequestContext): string {
  if (context.actor.type !== 'user' || !context.sessionId)
    throw new DataAccessError('authentication_required');
  return UuidSchema.parse(context.actor.id).toLowerCase();
}

async function requireLiveMemberPrincipal(
  context: RequestContext,
  workspaceId: string,
  sql: Sql,
  lockForWrite: boolean,
) {
  requireUserActorId(context);
  if (
    context.workspaceId !== null &&
    context.workspaceId.toLowerCase() !== workspaceId.toLowerCase()
  )
    throw new DataAccessError('authorization_denied');
  const scoped = { ...context, workspaceId };
  const principal = await readContentPrincipal(scoped, sql, lockForWrite);
  if (!principal) {
    const [login] = await sql<{ id: string }[]>`
      select s.id
      from allrice_sessions s
      join allrice_users u on u.id = s.user_id and u.status = 'active'
      where s.id = ${context.sessionId}
        and s.user_id = ${context.actor.id}
        and s.revoked_at is null
        and s.expires_at > clock_timestamp()
      limit 1`;
    if (!login) throw new DataAccessError('authentication_required');
    throw new DataAccessError('authorization_denied');
  }
  return principal;
}

/**
 * Read-only paginated listing of science delivery receipts for a thread (O(1) SQL,
 * uses allrice_science_receipts_thread_recent_idx with explicit ORDER BY created_at DESC, id DESC).
 */
export async function listScienceDeliveryReceiptsForThread(
  context: RequestContext,
  input: {
    workspaceId: string;
    employeeInstanceId: string;
    threadId: string;
    limit?: number;
  },
  database: Db = getDatabase(),
): Promise<ScienceDeliveryReceiptDetail[]> {
  const ownerId = requireUserActorId(context);
  const organizationId = UuidSchema.parse(context.organizationId).toLowerCase();
  const workspaceId = UuidSchema.parse(input.workspaceId).toLowerCase();
  const employeeInstanceId = UuidSchema.parse(
    input.employeeInstanceId,
  ).toLowerCase();
  const threadId = UuidSchema.parse(input.threadId).toLowerCase();
  const limit = z.number().int().min(1).max(20).default(20).parse(input.limit);

  const rows = await database.begin(
    'isolation level repeatable read read only',
    async (tx) => {
      await requireLiveMemberPrincipal(context, workspaceId, tx, false);
      const [session] = await tx<{ id: string }[]>`
        select id
        from allrice_chat_sessions
        where id = ${threadId}
          and organization_id = ${organizationId}
          and workspace_id = ${workspaceId}
          and owner_id = ${ownerId}
          and coalesce(employee_instance_id, employee_assignment_id) = ${employeeInstanceId}
          and execution_generation = '4.0'
          and archived_at is null`;
      if (!session) throw new DataAccessError('not_found');

      return tx<ReceiptWithOverrideRow[]>`
        select
          r.id,
          r.organization_id,
          r.workspace_id,
          r.owner_id,
          r.thread_id,
          r.run_id,
          r.request_id,
          r.pack_id,
          r.pack_version,
          r.manifest_type,
          r.candidate_digest,
          r.input_tree_digest,
          r.output_tree_digest,
          r.deliverable_version_id,
          r.draft_object_id,
          r.citation_verdict,
          r.citation_summary,
          r.env_lock,
          r.created_at,
          o.id as override_id,
          o.actor_id as override_actor_id,
          o.warning_ids as override_warning_ids,
          o.reason as override_reason,
          o.published_version_id as override_published_version_id,
          o.created_at as override_created_at
        from allrice_science_delivery_receipts r
        left join allrice_science_gate_overrides o
          on o.organization_id = r.organization_id
          and o.workspace_id = r.workspace_id
          and o.receipt_id = r.id
          and o.candidate_digest = r.candidate_digest
        where r.organization_id = ${organizationId}
          and r.workspace_id = ${workspaceId}
          and r.owner_id = ${ownerId}
          and r.thread_id = ${threadId}
        order by r.created_at desc, r.id desc
        limit ${limit}`;
    },
  );

  return rows.map(toReceiptDetailFromJoined);
}

/**
 * Read-only lookup of a single science delivery receipt scoped to the caller and employee.
 * Zero row locks (REPEATABLE READ READ ONLY).
 */
export async function getScienceDeliveryReceipt(
  context: RequestContext,
  input: {
    workspaceId: string;
    employeeInstanceId: string;
    receiptId: string;
  },
  database: Db = getDatabase(),
): Promise<ScienceDeliveryReceiptDetail> {
  const ownerId = requireUserActorId(context);
  const organizationId = UuidSchema.parse(context.organizationId).toLowerCase();
  const workspaceId = UuidSchema.parse(input.workspaceId).toLowerCase();
  const employeeInstanceId = UuidSchema.parse(
    input.employeeInstanceId,
  ).toLowerCase();
  const receiptId = UuidSchema.parse(input.receiptId).toLowerCase();

  const row = await database.begin(
    'isolation level repeatable read read only',
    async (tx) => {
      await requireLiveMemberPrincipal(context, workspaceId, tx, false);
      const [found] = await tx<ReceiptWithOverrideRow[]>`
        select
          r.id,
          r.organization_id,
          r.workspace_id,
          r.owner_id,
          r.thread_id,
          r.run_id,
          r.request_id,
          r.pack_id,
          r.pack_version,
          r.manifest_type,
          r.candidate_digest,
          r.input_tree_digest,
          r.output_tree_digest,
          r.deliverable_version_id,
          r.draft_object_id,
          r.citation_verdict,
          r.citation_summary,
          r.env_lock,
          r.created_at,
          o.id as override_id,
          o.actor_id as override_actor_id,
          o.warning_ids as override_warning_ids,
          o.reason as override_reason,
          o.published_version_id as override_published_version_id,
          o.created_at as override_created_at
        from allrice_science_delivery_receipts r
        join allrice_chat_sessions s
          on s.id = r.thread_id
          and s.organization_id = r.organization_id
          and s.workspace_id = r.workspace_id
          and s.owner_id = r.owner_id
          and coalesce(s.employee_instance_id, s.employee_assignment_id) = ${employeeInstanceId}
          and s.execution_generation = '4.0'
          and s.archived_at is null
        left join allrice_science_gate_overrides o
          on o.organization_id = r.organization_id
          and o.workspace_id = r.workspace_id
          and o.receipt_id = r.id
          and o.candidate_digest = r.candidate_digest
        where r.id = ${receiptId}
          and r.organization_id = ${organizationId}
          and r.workspace_id = ${workspaceId}
          and r.owner_id = ${ownerId}`;
      return found;
    },
  );

  if (!row) throw new ScienceCitationGateError('receipt_not_found');
  return toReceiptDetailFromJoined(row);
}

// Recover the original native session from the recorded step, never from
// the approval request. The companion receipt must still cover the exact bytes.
async function readRevisionEvidence(
  tx: postgres.TransactionSql,
  receipt: ReceiptRow,
  draft: ScienceGateDraftDeliveryMeta,
  revision: z.infer<typeof ScienceRevisionSchema>,
) {
  const [source] = await tx<
    { session_id: string | null; manifest_prefix: string | null }[]
  >`
    select e.payload->>'sessionId' as session_id,
           r.citation_summary #>> '{draftDelivery,requestPrefix}' as manifest_prefix
    from allrice_science_delivery_receipts r
    join allrice_run_events e on e.run_id=r.run_id and e.organization_id=r.organization_id
      and e.workspace_id=r.workspace_id and e.id=${draft.executionId} and e.event_type='step.started'
    join allrice_storage_objects o on o.id=r.draft_object_id and o.checksum=r.candidate_digest
    where r.organization_id=${receipt.organization_id} and r.workspace_id=${receipt.workspace_id}
      and r.owner_id=${receipt.owner_id} and r.thread_id=${receipt.thread_id} and r.run_id=${receipt.run_id}
      and r.draft_object_id=${revision.manifestObjectId} and r.candidate_digest=${revision.manifestChecksum}
      and r.citation_verdict='warn' and r.deliverable_version_id is null
      and r.citation_summary #>> '{draftDelivery,companionManifest}'='true'
      and r.citation_summary #>> '{draftDelivery,executionId}'=${draft.executionId}`;
  if (!source?.session_id || !source.manifest_prefix)
    throw new ScienceCitationGateError('receipt_draft_missing');
  return {
    seriesId: revision.seriesId,
    sessionId: source.session_id,
    manifestPrefix: source.manifest_prefix,
  };
}

/**
 * Human override for a non-blocking L1 `warn` receipt:
 *   - Strictly rejects `blocked` receipts with `receipt_blocked_unoverridable` (403).
 *   - Strictly validates exact warningIds + candidateDigest + active pack + employee ownership.
 *   - Atomically records `allrice_science_gate_overrides`, CAS-publishes the official
 *     `allrice_deliverable_versions` + `allrice_workbench_artifacts` rows from the already-stored
 *     immutable draft object, and links `allrice_science_delivery_receipts.deliverable_version_id`
 *     in a single short PG transaction under canonical global lock order (D4.1-D4.5).
 */
export async function applyScienceGateOverride(
  context: RequestContext,
  panelEmployeeInstanceIdInput: string,
  receiptIdInput: string,
  rawInput: unknown,
  database: Db = getDatabase(),
): Promise<ScienceGateOverrideResult> {
  const ownerId = requireUserActorId(context);
  const organizationId = UuidSchema.parse(context.organizationId).toLowerCase();
  const employeeInstanceId = UuidSchema.parse(
    panelEmployeeInstanceIdInput,
  ).toLowerCase();
  const receiptId = UuidSchema.parse(receiptIdInput).toLowerCase();
  const input = ScienceGateOverrideInputSchema.parse(rawInput);
  const workspaceId = input.workspaceId.toLowerCase();
  const normalizedInputWarnings = [...new Set(input.warningIds)].sort();

  return database.begin(async (tx) => {
    await tx`set local lock_timeout = '500ms'`;
    await tx`set local statement_timeout = '2000ms'`;

    // Lock 1: workspace storage quota mutex (seed 42), matching d-entry-native-delivery.ts.
    await lockWorkspaceStorageQuota(tx, organizationId, workspaceId);

    // Lock 2: live authenticated member principal (FOR SHARE).
    const principal = await requireLiveMemberPrincipal(
      context,
      workspaceId,
      tx,
      true,
    );
    if (!principal.writable) throw new DataAccessError('authorization_denied');

    // Lock 3: organization industry pack row (FOR SHARE).
    const [orgPack] = await tx<
      {
        pack_id: string;
        pack_version: string;
        release_digest: string;
        enabled: boolean;
      }[]
    >`
      select pack_id, pack_version, release_digest, enabled
      from allrice_organization_industry_packs
      where organization_id = ${organizationId}
        and pack_id = ${MATERIALS_SCIENCE_PACK_ID}
      for share`;
    if (!orgPack || !orgPack.enabled)
      throw new ScienceCitationGateError('pack_not_enabled');

    // Lock 4: employee instance + opt-out binding + release policy (FOR SHARE).
    const [employee] = await tx<{ id: string }[]>`
      select i.id
      from allrice_employee_instances i
      join allrice_employee_assignments a
        on a.id = i.assignment_id
        and a.active
        and a.organization_id = i.organization_id
        and a.workspace_id = i.workspace_id
        and a.user_id = i.owner_id
      join allrice_employees e
        on e.id = a.employee_id
        and e.status = 'active'
        and e.organization_id = a.organization_id
        and e.workspace_id = a.workspace_id
      where i.id = ${employeeInstanceId}
        and i.organization_id = ${organizationId}
        and i.workspace_id = ${workspaceId}
        and i.owner_id = ${ownerId}
        and i.archived_at is null
        and not exists (
          select 1
          from allrice_platform_employee_tenant_assignments d
          where d.organization_id = a.organization_id
            and d.workspace_id = a.workspace_id
            and d.tenant_employee_id = a.employee_id
            and not d.active
        )
      for share of i`;
    if (!employee) throw new ScienceCitationGateError('employee_not_found');

    const [optOutBinding] = await tx<{ revoked_at: Date | null }[]>`
      select revoked_at
      from allrice_employee_module_bindings
      where organization_id = ${organizationId}
        and workspace_id = ${workspaceId}
        and owner_id = ${ownerId}
        and instance_id = ${employeeInstanceId}
        and module_id = ${MATERIALS_SCIENCE_PACK_ID}
      for share`;
    if (optOutBinding && optOutBinding.revoked_at !== null)
      throw new ScienceCitationGateError('pack_not_enabled');

    if (
      !(
        await readDEntryOrganizationRelease(
          { organizationId, personId: ownerId },
          tx,
          true,
        )
      ).released
    ) {
      throw new DataAccessError('authorization_denied');
    }

    // Lock 5: receipt row (FOR UPDATE) + owning chat session bound to employeeInstanceId (FOR SHARE).
    const [receipt] = await tx<ReceiptRow[]>`
      select
        id,
        organization_id,
        workspace_id,
        owner_id,
        thread_id,
        run_id,
        request_id,
        pack_id,
        pack_version,
        manifest_type,
        candidate_digest,
        input_tree_digest,
        output_tree_digest,
        deliverable_version_id,
        draft_object_id,
        citation_verdict,
        citation_summary,
        env_lock,
        created_at
      from allrice_science_delivery_receipts
      where id = ${receiptId}
        and organization_id = ${organizationId}
        and workspace_id = ${workspaceId}
        and owner_id = ${ownerId}
      for update`;
    if (!receipt) throw new ScienceCitationGateError('receipt_not_found');

    const [session] = await tx<{ id: string }[]>`
      select id
      from allrice_chat_sessions
      where id = ${receipt.thread_id}
        and organization_id = ${organizationId}
        and workspace_id = ${workspaceId}
        and owner_id = ${ownerId}
        and coalesce(employee_instance_id, employee_assignment_id) = ${employeeInstanceId}
        and execution_generation = '4.0'
        and archived_at is null
      for share`;
    if (!session) throw new ScienceCitationGateError('receipt_not_found');

    // Hard security boundary: blocked receipts are NEVER overridable.
    if (receipt.citation_verdict === 'blocked') {
      throw new ScienceCitationGateError('receipt_blocked_unoverridable');
    }
    if (receipt.citation_verdict !== 'warn') {
      throw new ScienceCitationGateError('receipt_not_warn');
    }
    if (receipt.candidate_digest !== input.candidateDigest) {
      throw new ScienceCitationGateError('receipt_digest_mismatch');
    }

    const [existingOverride] = await tx<OverrideRow[]>`
      select
        id,
        organization_id,
        workspace_id,
        receipt_id,
        candidate_digest,
        actor_id,
        warning_ids,
        reason,
        published_version_id,
        created_at
      from allrice_science_gate_overrides
      where organization_id = ${organizationId}
        and workspace_id = ${workspaceId}
        and receipt_id = ${receipt.id}
        and candidate_digest = ${receipt.candidate_digest}`;
    if (receipt.deliverable_version_id !== null || existingOverride) {
      throw new ScienceCitationGateError('receipt_already_published', {
        publishedVersionId:
          receipt.deliverable_version_id ??
          existingOverride?.published_version_id ??
          null,
        overrideId: existingOverride?.id ?? null,
      });
    }

    const parsedSummary = ScienceCitationSummarySchema.parse(
      parseJsonObject(receipt.citation_summary),
    );
    const expectedWarnings = [...new Set(parsedSummary.warningIds)].sort();
    if (
      expectedWarnings.length === 0 ||
      expectedWarnings.length !== normalizedInputWarnings.length ||
      expectedWarnings.some(
        (expected, index) => expected !== normalizedInputWarnings[index],
      )
    ) {
      throw new ScienceCitationGateError('receipt_warning_mismatch');
    }

    const draftMeta = parsedSummary.draftDelivery;
    if (
      !receipt.draft_object_id ||
      !draftMeta ||
      !receipt.request_id.startsWith(draftMeta.requestPrefix)
    ) {
      throw new ScienceCitationGateError('receipt_draft_missing');
    }

    // A companion is immutable evidence, never a separately approvable result.
    if (draftMeta.companionManifest)
      throw new ScienceCitationGateError('receipt_not_found');
    const { revision } = draftMeta;
    const objectIds = revision
      ? [receipt.draft_object_id, revision.manifestObjectId]
      : [receipt.draft_object_id];
    // Lock both captured objects in primary-key order under the workspace mutex.
    const objects = await tx<
      { id: string; checksum: string; size_bytes: string }[]
    >`
      select id, checksum, size_bytes
      from allrice_storage_objects
      where id=any(${objectIds}::uuid[])
        and organization_id = ${organizationId}
        and workspace_id = ${workspaceId}
        and owner_id = ${ownerId}
        and category = 'exports'
        and state='ready' and visibility='private' and immutable
        and deleted_at is null
        and (retention_until is null or retention_until>clock_timestamp())
      order by id for update`;
    const draftObject = objects.find((o) => o.id === receipt.draft_object_id);
    if (
      !draftObject ||
      draftObject.checksum !== receipt.candidate_digest ||
      Number(draftObject.size_bytes) !== draftMeta.sizeBytes ||
      objects.length !== objectIds.length
    ) {
      throw new ScienceCitationGateError('receipt_draft_missing');
    }

    const scope = {
      organizationId,
      workspaceId,
      ownerId,
      threadId: receipt.thread_id,
    };
    const evidence = revision
      ? await readRevisionEvidence(tx, receipt, draftMeta, revision)
      : undefined;
    const heads = await nativeDeliveryHeads(
      tx,
      scope,
      draftMeta.requestPrefix,
      evidence,
    );
    const matched = heads.get(draftMeta.requestPrefix);
    const previous =
      revision && evidence
        ? await scienceRevisionParent(
            tx,
            {
              ...scope,
              prompt: { threadId: receipt.thread_id, employeeInstanceId },
              attempt: { sessionId: evidence.sessionId },
            },
            revision,
            true,
          )
        : matched;

    const fileName =
      matched?.file_name ??
      (await allocateWorkbenchFileName(
        tx,
        { organizationId, workspaceId, ownerId },
        draftObject.id,
        draftMeta.fileName,
      ));
    const versionId = randomUUID().toLowerCase();
    const seriesId = (previous?.series_id ?? randomUUID()).toLowerCase();
    const version = (previous?.version ?? 0) + 1;
    const overrideId = randomUUID().toLowerCase();

    await tx`
      insert into allrice_deliverable_versions (
        id,
        organization_id,
        workspace_id,
        owner_id,
        object_id,
        series_id,
        version,
        parent_version_id,
        session_id,
        file_name,
        format,
        change_summary
      )
      values (
        ${versionId},
        ${organizationId},
        ${workspaceId},
        ${ownerId},
        ${draftObject.id},
        ${seriesId},
        ${version},
        ${previous?.id ?? null},
        ${receipt.thread_id},
        ${fileName},
        ${draftMeta.format},
        ${'Science L1 citation warning human override'}
      )`;

    const requestDigest =
      'sha256:' +
      sha256(JSON.stringify([receipt.request_id, draftObject.checksum]));
    await tx`
      insert into allrice_workbench_artifacts (
        version_id,
        organization_id,
        workspace_id,
        owner_id,
        run_id,
        kind,
        provenance,
        request_id,
        request_digest
      )
      values (
        ${versionId},
        ${organizationId},
        ${workspaceId},
        ${ownerId},
        ${receipt.run_id},
        'file',
        ${tx.json({
          kind: 'tool_result',
          runId: receipt.run_id,
          operationId: null,
          stepId: draftMeta.executionId,
          scienceBundle: {
            packId: receipt.pack_id,
            packVersion: receipt.pack_version,
            manifestType: receipt.manifest_type,
            receiptId: receipt.id,
            overrideId,
            citationVerdict: 'warn',
            ...revision,
          },
        })},
        ${receipt.request_id},
        ${requestDigest}
      )`;

    if (revision) await addressScienceRevision(tx, scope, revision, versionId);

    // Targetless ON CONFLICT DO NOTHING + same-tx read-back check (D4.5).
    const [insertedOverride] = await tx<OverrideRow[]>`
      insert into allrice_science_gate_overrides (
        id,
        organization_id,
        workspace_id,
        receipt_id,
        candidate_digest,
        receipt_citation_verdict,
        actor_id,
        warning_ids,
        reason,
        published_version_id
      )
      values (
        ${overrideId},
        ${organizationId},
        ${workspaceId},
        ${receipt.id},
        ${receipt.candidate_digest},
        'warn',
        ${ownerId},
        ${tx.json(normalizedInputWarnings)},
        ${input.reason},
        ${versionId}
      )
      on conflict do nothing
      returning
        id,
        organization_id,
        workspace_id,
        receipt_id,
        candidate_digest,
        actor_id,
        warning_ids,
        reason,
        published_version_id,
        created_at`;

    if (!insertedOverride) {
      throw new ScienceCitationGateError('override_conflict');
    }

    // Atomic CAS link on receipt row: only succeeds if deliverable_version_id is still NULL
    // and citation_verdict is still 'warn'.
    const [linkedReceipt] = await tx<
      { id: string; deliverable_version_id: string | null }[]
    >`
      update allrice_science_delivery_receipts
      set deliverable_version_id = ${versionId}
      where id = ${receipt.id}
        and organization_id = ${organizationId}
        and workspace_id = ${workspaceId}
        and owner_id = ${ownerId}
        and citation_verdict = 'warn'
        and candidate_digest = ${receipt.candidate_digest}
        and deliverable_version_id is null
      returning id, deliverable_version_id`;
    if (!linkedReceipt || linkedReceipt.deliverable_version_id !== versionId) {
      throw new ScienceCitationGateError('override_conflict');
    }

    await tx`
      insert into allrice_audit_events (
        organization_id,
        workspace_id,
        actor_id,
        action,
        resource_type,
        resource_id,
        decision,
        reason,
        request_id,
        metadata
      )
      values (
        ${organizationId},
        ${workspaceId},
        ${ownerId},
        'science.citation_gate.override_published',
        'science_delivery_receipt',
        ${receipt.id},
        'allowed',
        ${input.reason},
        ${context.requestId},
        ${tx.json({
          overrideId: insertedOverride.id,
          receiptId: receipt.id,
          employeeInstanceId,
          publishedVersionId: versionId,
          seriesId,
          version,
          candidateDigest: receipt.candidate_digest,
          warningIds: normalizedInputWarnings,
        })}
      )`;

    return ScienceGateOverrideResultSchema.parse({
      overrideId: insertedOverride.id,
      receiptId: receipt.id,
      organizationId,
      workspaceId,
      publishedVersionId: versionId,
      seriesId,
      version,
      fileName,
      candidateDigest: receipt.candidate_digest,
      actorId: ownerId,
      warningIds: normalizedInputWarnings,
      reason: input.reason,
      createdAt: insertedOverride.created_at.toISOString(),
    });
  });
}
