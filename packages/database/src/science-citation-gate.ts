import { installationAllows } from '@allrice/contracts/deployment';
/**
 * 4.2.5 L1 Science Citation Gate storage ledger and historical warning recovery.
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
 *   8. allrice_deliverable_versions / allrice_workbench_artifacts / receipt link
 *
 * Transaction discipline (D3):
 *   - External citation verification & StoragePort byte I/O ALWAYS happen outside PG transactions.
 *   - Write transactions enforce local lock_timeout='500ms' and statement_timeout='2000ms'.
 *   - Read paths run in REPEATABLE READ READ ONLY with zero row/advisory locks.
 *   - Idempotent inserts use targetless ON CONFLICT DO NOTHING + same-tx read-back verification (D4.5).
 */
import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type postgres from 'postgres';
import { z } from 'zod';
import {
  DeliveryFormatSchema,
  IndustryPackIdSchema,
  MATERIALS_SCIENCE_PACK_ID,
  makeObjectKey,
  ScienceCitationVerdictSchema,
  ScienceDeliveryReceiptSummarySchema,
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
import {
  isScienceRaster,
  ScienceBundlePreviewSchema,
} from './science-visual.ts';
import { ScienceReviewBoardError } from './science-review-board-error.ts';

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

export const ScienceCitationDeclarationSchema = z.strictObject({
  title: z.string().max(500).optional(),
  firstAuthor: z.string().max(200).optional(),
  year: z.number().int().min(1600).max(2200).optional(),
});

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
    declaration: ScienceCitationDeclarationSchema.optional(),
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
    archiveWarnings: z
      .array(
        z.strictObject({
          path: z.string().min(1).max(1024),
          code: z.string().min(1).max(120),
        }),
      )
      .max(8)
      .optional(),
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
    visualFiles: z
      .array(
        z.strictObject({
          objectId: UuidSchema,
          checksum: DigestSchema,
          manifestType: ScienceManifestTypeSchema,
          preview: ScienceBundlePreviewSchema.optional(),
        }),
      )
      .max(8)
      .optional(),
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
      if (
        summary.blockedCount !== 0 ||
        (!summary.warningIds.length && !summary.archiveWarnings?.length)
      ) {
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
  if (!installationAllows('materialsScience')) return false;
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
export async function readEmployeeMaterialsSciencePackAuthority(
  scope: {
    organizationId: string;
    workspaceId: string;
    ownerId: string;
    employeeInstanceId: string;
  },
  sql: Sql = getDatabase(),
  lockForWrite: boolean | 'nowait' = false,
  signal?: AbortSignal,
): Promise<
  | Extract<EmployeeMaterialsSciencePackState, { enabled: true }>
  | {
      enabled: false;
      reason:
        'pack_not_enabled' | 'employee_unavailable' | 'authority_unavailable';
    }
> {
  if (!installationAllows('materialsScience'))
    return { enabled: false, reason: 'pack_not_enabled' };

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
    // Publication holds pack and employee share locks before checking the
    // optional binding. The pack writer takes the employee row exclusively
    // so even the first opt-out cannot bypass a missing binding row.
    const lock =
      lockForWrite === 'nowait' ? sql`for share nowait` : sql`for share`;
    const [authority] = await runAbortable(sql<
      {
        pack: Omit<Row, 'revoked_at'> | null;
        read_committed: boolean;
      }[]
    >`
      select current_setting('transaction_isolation') = 'read committed' as read_committed,
        (select row_to_json(pinned) from (
          select pack_version, release_digest, memory_tier_mib, revision
          from allrice_organization_industry_packs
          where organization_id = ${organizationId}
            and pack_id = ${MATERIALS_SCIENCE_PACK_ID}
            and enabled = true
            and current_setting('transaction_isolation') = 'read committed'
          ${lock}
        ) pinned) as pack`);
    if (!authority?.read_committed)
      return { enabled: false, reason: 'authority_unavailable' };
    const { pack } = authority;
    if (!pack) return { enabled: false, reason: 'pack_not_enabled' };
    const [employee] = await runAbortable(sql<{ id: string }[]>`
      select id from allrice_employee_instances
      where id=${employeeInstanceId} and organization_id=${organizationId}
        and workspace_id=${workspaceId} and owner_id=${ownerId} and archived_at is null
      ${lock}`);
    if (!employee) return { enabled: false, reason: 'employee_unavailable' };
    const [binding] = await runAbortable(sql<{ revoked_at: Date | null }[]>`
      select revoked_at
      from allrice_employee_module_bindings
      where organization_id = ${organizationId}
        and workspace_id = ${workspaceId}
        and owner_id = ${ownerId}
        and instance_id = ${employeeInstanceId}
        and module_id = ${MATERIALS_SCIENCE_PACK_ID}
      ${lock}`);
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

  if (!row || row.revoked_at !== null)
    return { enabled: false, reason: 'pack_not_enabled' };
  return {
    enabled: true,
    packId: MATERIALS_SCIENCE_PACK_ID,
    packVersion: row.pack_version,
    releaseDigest: row.release_digest,
    memoryTierMiB: row.memory_tier_mib,
    revision: row.revision,
  };
}

export async function readEmployeeMaterialsSciencePackState(
  ...args: Parameters<typeof readEmployeeMaterialsSciencePackAuthority>
): Promise<EmployeeMaterialsSciencePackState> {
  const authority = await readEmployeeMaterialsSciencePackAuthority(...args);
  return authority.enabled ? authority : { enabled: false };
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

function receiptInsertRecord(rawInput: RecordScienceDeliveryReceiptInput) {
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
  if (
    (citationVerdict === 'blocked' ||
      (citationVerdict === 'warn' && deliverableVersionId === null)) &&
    draftObjectId === null
  ) {
    throw new ScienceCitationGateError('receipt_draft_missing');
  }

  return {
    id,
    organization_id: organizationId,
    workspace_id: workspaceId,
    owner_id: ownerId,
    thread_id: threadId,
    run_id: runId,
    request_id: requestId,
    pack_id: packId,
    pack_version: packVersion,
    manifest_type: manifestType,
    candidate_digest: candidateDigest,
    input_tree_digest: inputTreeDigest,
    output_tree_digest: outputTreeDigest,
    deliverable_version_id: deliverableVersionId,
    draft_object_id: draftObjectId,
    citation_verdict: citationVerdict,
    citation_summary: citationSummary,
    env_lock: envLock,
  };
}

/** Atomically record a batch of receipts under the caller's workspace lock.
 * A targetless conflict is resolved by an exact scoped read-back. */
export async function recordScienceDeliveryReceipts(
  tx: postgres.TransactionSql,
  input: readonly RecordScienceDeliveryReceiptInput[],
): Promise<ScienceDeliveryReceiptDetail[]> {
  if (!input.length) return [];
  const records = input.map(receiptInsertRecord);
  const json = (data: typeof records) =>
    tx.json(data as unknown as postgres.JSONValue);
  const inserted = await tx<ReceiptRow[]>`
    insert into allrice_science_delivery_receipts (
      id, organization_id, workspace_id, owner_id, thread_id, run_id,
      request_id, pack_id, pack_version, manifest_type, candidate_digest,
      input_tree_digest, output_tree_digest, deliverable_version_id,
      draft_object_id, citation_verdict, citation_summary, env_lock
    )
    select id, organization_id, workspace_id, owner_id, thread_id, run_id,
      request_id, pack_id, pack_version, manifest_type, candidate_digest,
      input_tree_digest, output_tree_digest, deliverable_version_id,
      draft_object_id, citation_verdict, citation_summary, env_lock
    from jsonb_populate_recordset(null::allrice_science_delivery_receipts, ${json(records)}::jsonb)
    order by id on conflict do nothing returning *`;
  const byId = new Map(
    inserted.map((row) => [row.id, toReceiptDetail(row, null)]),
  );
  const unresolved = records.filter(({ id }) => !byId.has(id));
  if (unresolved.length) {
    const existing = await tx<
      (ReceiptWithOverrideRow & { attempted_id: string })[]
    >`
      select r.*, attempted.id as attempted_id,
        o.id as override_id, o.actor_id as override_actor_id,
        o.warning_ids as override_warning_ids, o.reason as override_reason,
        o.published_version_id as override_published_version_id,
        o.created_at as override_created_at
      from jsonb_populate_recordset(null::allrice_science_delivery_receipts, ${json(unresolved)}::jsonb) attempted
      join allrice_science_delivery_receipts r
        on r.organization_id=attempted.organization_id and r.workspace_id=attempted.workspace_id
        and r.owner_id=attempted.owner_id and r.thread_id=attempted.thread_id
        and r.run_id=attempted.run_id and r.request_id=attempted.request_id
        and r.pack_id=attempted.pack_id and r.pack_version=attempted.pack_version
        and r.manifest_type=attempted.manifest_type and r.candidate_digest=attempted.candidate_digest
        and r.citation_verdict=attempted.citation_verdict
        and (attempted.draft_object_id is null or r.draft_object_id=attempted.draft_object_id)
        and (attempted.deliverable_version_id is null or r.deliverable_version_id=attempted.deliverable_version_id)
      left join allrice_science_gate_overrides o
        on o.organization_id=r.organization_id and o.workspace_id=r.workspace_id
        and o.receipt_id=r.id and o.candidate_digest=r.candidate_digest`;
    if (existing.length !== unresolved.length)
      throw new ScienceCitationGateError('override_conflict');
    for (const row of existing)
      byId.set(row.attempted_id, toReceiptDetailFromJoined(row));
  }
  return records.map(({ id }) => byId.get(id)!);
}

export async function recordScienceDeliveryReceipt(
  tx: postgres.TransactionSql,
  input: RecordScienceDeliveryReceiptInput,
): Promise<ScienceDeliveryReceiptDetail> {
  return (await recordScienceDeliveryReceipts(tx, [input]))[0]!;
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
  if (!installationAllows('materialsScience'))
    throw new ScienceCitationGateError('pack_not_enabled');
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
  if (!installationAllows('materialsScience'))
    throw new ScienceCitationGateError('pack_not_enabled');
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
      and r.citation_verdict='warn'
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

// Under the workspace quota lock, decline an older occurrence only if a
// later warning still has its original visual bytes and matching manifest.
async function hasNewerArchivedScienceRevision(
  tx: postgres.TransactionSql,
  receipt: ReceiptRow & { captured_at: string },
  draft: ScienceGateDraftDeliveryMeta,
  revision: z.infer<typeof ScienceRevisionSchema>,
  nativeSessionId: string,
) {
  const [newer] = await tx`
    select later.id
    from allrice_science_delivery_receipts later
    join allrice_run_events step on step.run_id=later.run_id
      and step.organization_id=later.organization_id and step.workspace_id=later.workspace_id
      and step.id::text=later.citation_summary #>> '{draftDelivery,executionId}'
      and step.event_type='step.started' and step.payload->>'sessionId'=${nativeSessionId}
    join allrice_storage_objects raster on raster.id=later.draft_object_id
      and raster.organization_id=later.organization_id and raster.workspace_id=later.workspace_id
      and raster.owner_id=later.owner_id and raster.category='exports' and raster.visibility='private'
      and raster.immutable and raster.state='ready' and raster.deleted_at is null
      and (raster.retention_until is null or raster.retention_until>clock_timestamp())
      and raster.checksum=later.candidate_digest and raster.media_type=${draft.mediaType}
      and raster.size_bytes::text=later.citation_summary #>> '{draftDelivery,sizeBytes}'
    join allrice_science_delivery_receipts manifest
      on manifest.organization_id=later.organization_id and manifest.workspace_id=later.workspace_id
      and manifest.owner_id=later.owner_id and manifest.thread_id=later.thread_id and manifest.run_id=later.run_id
      and manifest.draft_object_id::text=later.citation_summary #>> '{draftDelivery,revision,manifestObjectId}'
      and manifest.candidate_digest=later.citation_summary #>> '{draftDelivery,revision,manifestChecksum}'
      and manifest.citation_verdict='warn'
      and manifest.citation_summary #>> '{draftDelivery,companionManifest}'='true'
      and manifest.citation_summary #>> '{draftDelivery,executionId}'=later.citation_summary #>> '{draftDelivery,executionId}'
    join allrice_storage_objects companion on companion.id=manifest.draft_object_id
      and companion.organization_id=later.organization_id and companion.workspace_id=later.workspace_id
      and companion.owner_id=later.owner_id and companion.category='exports' and companion.visibility='private'
      and companion.immutable and companion.state='ready' and companion.deleted_at is null
      and (companion.retention_until is null or companion.retention_until>clock_timestamp())
      and companion.checksum=manifest.candidate_digest and companion.media_type='application/json'
    join allrice_deliverable_versions parent on parent.id=${revision.parentVersionId}
      and parent.organization_id=later.organization_id and parent.workspace_id=later.workspace_id
      and parent.owner_id=later.owner_id and parent.session_id=later.thread_id
    join allrice_storage_objects parent_object on parent_object.id=parent.object_id
    cross join lateral (
      select case
        when jsonb_typeof(later.citation_summary #> '{draftDelivery,revision,replacesFeedbackIds}')='array'
        then later.citation_summary #> '{draftDelivery,revision,replacesFeedbackIds}'
        else '[]'::jsonb
      end as ids
    ) feedback
    where later.organization_id=${receipt.organization_id} and later.workspace_id=${receipt.workspace_id}
      and later.owner_id=${receipt.owner_id} and later.thread_id=${receipt.thread_id}
      and later.pack_id=${receipt.pack_id} and later.citation_verdict='warn'
      and later.deliverable_version_id is null
      and (later.created_at,later.id)>(${receipt.captured_at}::text::timestamptz,${receipt.id}::uuid)
      and left(later.request_id,${draft.requestPrefix.length})=${draft.requestPrefix}
      and later.citation_summary #>> '{draftDelivery,requestPrefix}'=${draft.requestPrefix}
      and later.citation_summary #>> '{draftDelivery,path}'=${draft.path}
      and later.citation_summary #>> '{draftDelivery,format}'=${draft.format}
      and later.citation_summary #>> '{draftDelivery,mediaType}'=${draft.mediaType}
      and later.citation_summary #>> '{draftDelivery,revision,seriesId}'=${revision.seriesId}
      and later.citation_summary #>> '{draftDelivery,revision,parentVersionId}'=${revision.parentVersionId}
      and jsonb_array_length(feedback.ids) between 1 and 20
      and jsonb_array_length(feedback.ids)=(
        select count(*) from allrice_artifact_feedback submitted
        where submitted.organization_id=parent.organization_id and submitted.workspace_id=parent.workspace_id
          and submitted.artifact_id=parent.id and submitted.actor_id=parent.owner_id
          and submitted.checksum=parent_object.checksum and submitted.state='submitted'
          and submitted.comments->0->>'kind'='science_annotation_v1'
          and submitted.comments->0->>'id'=submitted.id::text
          and feedback.ids ? submitted.id::text
      )
      and later.citation_summary->>'blockedCount'='0'
      and not (later.citation_summary ? 'blockedError')
      and not jsonb_path_exists(later.citation_summary,
        '$.entries[*] ? (@.status == "blocked_retracted" || @.status == "blocked_fabricated")')
    limit 1`;
  return Boolean(newer);
}

/** Link an archived warning to its original delivery occurrence on first open.
 * The original receipt is retained and no human approval is manufactured.
 */
export async function restoreScienceWarningDelivery(
  context: RequestContext,
  selection: {
    workspaceId: string;
    employeeInstanceId: string;
    threadId?: string;
  },
  coordinate: string,
  occurrence: string,
  database: Db = getDatabase(),
  signal?: AbortSignal,
): Promise<void> {
  const ownerId = requireUserActorId(context);
  if (!installationAllows('materialsScience'))
    throw new ScienceCitationGateError('pack_not_enabled');
  const organizationId = UuidSchema.parse(context.organizationId).toLowerCase();
  const employeeInstanceId = UuidSchema.parse(
    selection.employeeInstanceId,
  ).toLowerCase();
  const workspaceId = UuidSchema.parse(selection.workspaceId).toLowerCase();
  const threadId = UuidSchema.parse(selection.threadId).toLowerCase();
  const requestPrefix = `dsh-delivery:${z.hash('sha256').parse(coordinate)}:`;
  const requestId = requestPrefix + z.hash('sha256').parse(occurrence);

  return database.begin(async (tx) => {
    signal?.throwIfAborted();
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
    const receipts = await tx<(ReceiptRow & { captured_at: string })[]>`
      select *, to_char(created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as captured_at
      from allrice_science_delivery_receipts
      where organization_id = ${organizationId}
        and workspace_id = ${workspaceId}
        and owner_id = ${ownerId}
        and thread_id = ${threadId}
        and request_id = ${requestId}
        and citation_verdict = 'warn'
      order by id limit 2 for update`;
    const [receipt] = receipts;
    if (receipts.length !== 1 || !receipt)
      throw new DataAccessError('not_found');
    if (receipt.deliverable_version_id !== null) return;

    const [session] = await tx<{ id: string }[]>`
      select s.id
      from allrice_chat_sessions s
      where s.id = ${threadId}
        and s.organization_id = ${organizationId}
        and s.workspace_id = ${workspaceId}
        and s.owner_id = ${ownerId}
        and coalesce(s.employee_instance_id, s.employee_assignment_id) = ${employeeInstanceId}
        and s.execution_generation = '4.0'
        and s.archived_at is null
        and (s.d_entry_native_root is not null or exists (
          select 1 from allrice_d_entry_employee_sessions root
          where root.thread_id=s.id and root.parent_native_session_id is null
            and root.organization_id=s.organization_id and root.workspace_id=s.workspace_id
            and root.person_id=s.owner_id and root.employee_instance_id=s.employee_instance_id
        ))
      for share of s`;
    if (!session) throw new DataAccessError('not_found');

    const parsedSummary = ScienceCitationSummarySchema.parse(
      parseJsonObject(receipt.citation_summary),
    );
    if (
      parsedSummary.blockedError ||
      parsedSummary.blockedCount ||
      parsedSummary.entries.some(({ status }) => status.startsWith('blocked_'))
    )
      throw new DataAccessError('not_found');
    const draftMeta = parsedSummary.draftDelivery;
    if (
      !receipt.draft_object_id ||
      !draftMeta ||
      draftMeta.requestPrefix !== requestPrefix ||
      !draftMeta.path.startsWith('/work/') ||
      posix.basename(draftMeta.path) !== draftMeta.fileName
    ) {
      throw new DataAccessError('not_found');
    }

    const { revision } = draftMeta;
    const visualRevision =
      revision && isScienceRaster(draftMeta.format, draftMeta.mediaType)
        ? revision
        : undefined;
    const objectIds = visualRevision
      ? [receipt.draft_object_id, visualRevision.manifestObjectId]
      : [receipt.draft_object_id];
    // Lock both captured objects in primary-key order under the workspace mutex.
    const objects = await tx<
      {
        id: string;
        checksum: string;
        size_bytes: string;
        media_type: string;
        object_key: string;
      }[]
    >`
      select id, checksum, size_bytes, media_type, object_key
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
      draftObject.media_type !== draftMeta.mediaType ||
      draftObject.object_key !==
        makeObjectKey({
          organizationId,
          workspaceId,
          ownerId,
          category: 'exports',
          objectId: draftObject.id,
        }) ||
      Number(draftObject.size_bytes) !== draftMeta.sizeBytes
    ) {
      throw new DataAccessError('not_found');
    }

    const scope = {
      organizationId,
      workspaceId,
      ownerId,
      threadId: receipt.thread_id,
    };
    let previous: Awaited<ReturnType<typeof scienceRevisionParent>> | undefined;
    let previousFileName: string | undefined;
    let attachedRevision: typeof revision;
    let detachedHistory = Boolean(revision);
    if (!revision) {
      const matched = (await nativeDeliveryHeads(tx, scope, requestPrefix)).get(
        requestPrefix,
      );
      if (matched && matched.captured_at < receipt.captured_at) {
        previous = matched;
        previousFileName = matched.file_name;
      } else {
        detachedHistory = Boolean(matched);
      }
    } else if (visualRevision && objects.length === objectIds.length) {
      try {
        const evidence = await readRevisionEvidence(
          tx,
          receipt,
          draftMeta,
          visualRevision,
        );
        if (
          !(await hasNewerArchivedScienceRevision(
            tx,
            receipt,
            draftMeta,
            visualRevision,
            evidence.sessionId,
          ))
        ) {
          const heads = await nativeDeliveryHeads(
            tx,
            scope,
            requestPrefix,
            evidence,
          );
          previous = await scienceRevisionParent(
            tx,
            {
              ...scope,
              prompt: { threadId, employeeInstanceId },
              attempt: { sessionId: evidence.sessionId },
            },
            visualRevision,
            true,
            true,
          );
          previousFileName = heads.get(requestPrefix)?.file_name;
          attachedRevision = visualRevision;
          detachedHistory = false;
        }
      } catch (error) {
        if (
          !(
            error instanceof ScienceReviewBoardError &&
            error.code === 'invalid_annotation_state'
          ) &&
          !(
            error instanceof ScienceCitationGateError &&
            error.code === 'receipt_draft_missing'
          )
        )
          throw error;
      }
    }

    // Keep a stale occurrence readable by its exact coordinate. It must not
    // become the head of another delivery or address annotations in that series.
    const fileName =
      previousFileName ??
      (await allocateWorkbenchFileName(
        tx,
        { organizationId, workspaceId, ownerId },
        draftObject.id,
        draftMeta.fileName,
      ));
    const versionId = randomUUID().toLowerCase();
    const seriesId = (previous?.series_id ?? randomUUID()).toLowerCase();
    const version = (previous?.version ?? 0) + 1;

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
        created_at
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
        ${receipt.captured_at}::text::timestamptz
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
            citationVerdict: 'warn',
            ...(draftMeta.companionManifest && { companionManifest: true }),
            ...(detachedHistory && { detachedHistory: true }),
            ...attachedRevision,
          },
        })},
        ${receipt.request_id},
        ${requestDigest}
      )`;

    if (attachedRevision)
      await addressScienceRevision(tx, scope, attachedRevision, versionId);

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
        'science.citation_gate.warning_restored',
        'science_delivery_receipt',
        ${receipt.id},
        'allowed',
        'historical_citation_warning',
        ${context.requestId},
        ${tx.json({
          employeeInstanceId,
          publishedVersionId: versionId,
          seriesId,
          version,
          candidateDigest: receipt.candidate_digest,
        })}
      )`;
    signal?.throwIfAborted();
  });
}
