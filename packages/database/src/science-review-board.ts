/**
 * 4.2.5 PR-2B Materials Science Review Board database layer.
 *
 * Strictly O(1) SQL reads & short-transaction annotation writes:
 *   - `listScienceBundles`: <= 3 SQL queries inside `REPEATABLE READ READ ONLY`
 *     (zero explicit row locks), cursor pagination LIMIT 20.
 *   - `readScienceBundleSeries`: <= 3 SQL queries inside `REPEATABLE READ READ ONLY`
 *     (zero explicit row locks), versions LIMIT 20 + annotations batch read.
 *   - `addScienceBundleAnnotation`: short transaction (lock_timeout='500ms',
 *     statement_timeout='2000ms'), canonical top-down lock order, checksum guard,
 *     targetless ON CONFLICT DO NOTHING + same-transaction read-back (D4.5).
 *   - `markScienceBundleAnnotationAddressed`: short transaction linking a newer
 *     deliverable version (`result.version > original.version`) to a submitted
 *     annotation in `allrice_artifact_feedback` (`state = 'addressed'`).
 *   - `createScienceRevisionDraft`: `REPEATABLE READ READ ONLY` verification of
 *     live member authority + owned bundle version + readable feedback anchors;
 *     returns deterministic signed coordinate prompt payload (zero auto-send,
 *     zero deliverable mutation).
 *
 * Canonical lock order on writes (D4.1 / D4.2, aligned with science-pack.ts):
 *   1. readContentPrincipal(FOR SHARE): organizations -> workspaces -> users ->
 *      sessions -> memberships -> organization_people
 *   2. allrice_organization_industry_packs (FOR SHARE)
 *   3. allrice_employee_instances (FOR SHARE)
 *   4. allrice_employee_module_bindings (FOR SHARE)
 *   5. allrice_deliverable_versions (FOR UPDATE on addAnnotation; single-statement ORDER BY id FOR SHARE on markAddressed)
 *   6. allrice_artifact_feedback (FOR UPDATE on patch / targetless INSERT on create)
 */
import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type postgres from 'postgres';
import { z } from 'zod';
import {
  MATERIALS_SCIENCE_PACK_ID,
  ScienceAnnotationAnchorSchema,
  ScienceCitationVerdictSchema,
  ScienceManifestTypeSchema,
  TimestampSchema,
  UuidSchema,
  makeObjectKey,
  type RequestContext,
  type ScienceAnnotationAnchor,
  type ScienceManifestType,
  type StorageObject,
  type StoragePort,
} from '@allrice/contracts';
import { installationAllows } from '@allrice/contracts/deployment';
import { createAuthorizedFileResource } from './authorized-file-resource.ts';
import { getDatabase, withQueuedDatabaseRead } from './core/client.ts';
import {
  dEntryOrganizationReleaseQuery,
  readDEntryOrganizationRelease,
  resolveDEntryOrganizationRelease,
} from './d-entry-release-policy.ts';
import { readContentPrincipal } from './content-maintenance.ts';
import { DataAccessError } from './data.ts';
import { EmployeeWorkspaceAccessLost } from './employees/employee-instances.ts';
import { CreateScienceRevisionDraftInputSchema } from './native-delivery-lineage.ts';
import {
  ScienceCitationSummarySchema,
  ScienceGateDraftDeliveryMetaSchema,
} from './science-citation-gate.ts';

type Db = ReturnType<typeof getDatabase>;
type Sql = Db | postgres.TransactionSql;

const MAX_LIST_LIMIT = 20;
const MAX_SERIES_VERSIONS = 20;
const DigestSchema = z.hash('sha256', { enc: 'hex' });
const CandidateDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const MAX_ANNOTATIONS_PER_VERSION = 100;
const MAX_SERIES_ANNOTATIONS = 200;

import { ScienceReviewBoardError } from './science-review-board-error.ts';
import {
  ScienceBundlePreviewSchema,
  ScienceCharacterizationPreviewSchema,
  ScienceComputationPreviewSchema,
  ScienceFigurePreviewSchema,
  SciencePlotAxesSchema,
  hasScienceCurves,
  newerScienceVisualVersionExists,
  scienceVisualCondition,
  type ScienceBundlePreview,
} from './science-visual.ts';
export {
  ScienceBundlePreviewSchema,
  ScienceCharacterizationPreviewSchema,
  ScienceComputationPreviewSchema,
  ScienceCurveSeriesSchema,
  ScienceFigurePreviewSchema,
  SciencePeakItemSchema,
  SciencePlotAxesSchema,
  SciencePointSchema,
  hasScienceCurves,
  isScienceRaster,
  type ScienceBundlePreview,
  type ScienceCharacterizationPreview,
  type ScienceComputationPreview,
  type ScienceCurveSeries,
  type ScienceFigurePreview,
  type SciencePeakItem,
  type SciencePlotAxes,
  type SciencePoint,
} from './science-visual.ts';

export {
  ScienceReviewBoardError,
  type ScienceReviewBoardErrorCode,
} from './science-review-board-error.ts';

export const ScienceCitationItemSchema = z
  .object({
    doi: z.string().min(1).max(256),
    entryIndex: z.int().nonnegative().optional(),
    title: z.string().min(1).max(400).optional(),
    verdict: z.enum([
      'verified',
      'warn_unverified',
      'blocked_retracted',
      'blocked_fabricated',
    ]),
    source: z.string().min(1).max(160),
    detail: z.string().max(400).optional(),
    warningId: z.string().min(1).max(120).optional(),
    retractedAt: z.string().max(64).optional(),
  })
  .strict();
export type ScienceCitationItem = z.infer<typeof ScienceCitationItemSchema>;

export const ScienceCitationSummaryViewSchema = z
  .object({
    total: z.number().int().nonnegative(),
    verified: z.number().int().nonnegative(),
    warn: z.number().int().nonnegative(),
    blocked: z.number().int().nonnegative(),
    warningIds: z.array(z.string().min(1).max(120)).max(50).optional(),
    items: z.array(ScienceCitationItemSchema).max(200),
    archiveWarningCount: z.number().int().nonnegative().optional(),
  })
  .strict();
export type ScienceCitationSummaryView = z.infer<
  typeof ScienceCitationSummaryViewSchema
>;

export const ScienceReceiptOverrideViewSchema = z
  .object({
    id: UuidSchema,
    actorId: UuidSchema,
    reason: z.string().min(1).max(500),
    warningIds: z.array(z.string().min(1).max(120)),
    createdAt: TimestampSchema,
  })
  .strict();
export type ScienceReceiptOverrideView = z.infer<
  typeof ScienceReceiptOverrideViewSchema
>;

export const ScienceReceiptDetailSchema = z
  .object({
    id: UuidSchema,
    runId: UuidSchema,
    requestId: z.string().min(1).max(255),
    packVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
    manifestType: ScienceManifestTypeSchema,
    candidateDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    inputTreeDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    outputTreeDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    deliverableVersionId: UuidSchema.nullable(),
    draftObjectId: UuidSchema.nullable(),
    citationVerdict: ScienceCitationVerdictSchema,
    citationSummary: ScienceCitationSummaryViewSchema,
    envLock: z.record(z.string(), z.unknown()),
    override: ScienceReceiptOverrideViewSchema.nullable(),
    createdAt: TimestampSchema,
  })
  .strict();
export type ScienceReceiptDetail = z.infer<typeof ScienceReceiptDetailSchema>;

export const ScienceStoredCommentSchema = z
  .object({
    kind: z.literal('science_annotation_v1'),
    id: UuidSchema,
    anchor: ScienceAnnotationAnchorSchema,
    body: z.string().trim().min(1).max(2000),
    axisLabel: z.string().trim().max(200).optional(),
    createdAt: TimestampSchema,
  })
  .strict();

export const ScienceBundleAnnotationSchema = z
  .object({
    id: UuidSchema,
    versionId: UuidSchema,
    actorId: UuidSchema,
    checksum: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    revision: z.number().int().positive(),
    state: z.enum(['draft', 'submitted', 'addressed']),
    anchor: ScienceAnnotationAnchorSchema,
    body: z.string().min(1).max(2000),
    axisLabel: z.string().max(200).nullable(),
    resultVersionId: UuidSchema.nullable(),
    resolution: z.string().max(4000).nullable(),
    createdAt: TimestampSchema,
    submittedAt: TimestampSchema.nullable(),
    updatedAt: TimestampSchema,
  })
  .strict();
export type ScienceBundleAnnotation = z.infer<
  typeof ScienceBundleAnnotationSchema
>;

export const ScienceBundleListItemSchema = z
  .object({
    seriesId: UuidSchema,
    latestVersionId: UuidSchema,
    latestVersion: z.number().int().positive(),
    versionCount: z.number().int().positive(),
    threadId: UuidSchema,
    objectId: UuidSchema,
    fileName: z.string().min(1).max(255),
    title: z.string().min(1).max(255),
    format: z.string().min(1).max(40),
    mediaType: z.string().min(1).max(160),
    sizeBytes: z.number().int().nonnegative(),
    checksum: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    manifestType: ScienceManifestTypeSchema,
    citationVerdict: ScienceCitationVerdictSchema.nullable(),
    citationCounts: z
      .object({
        total: z.number().int().nonnegative(),
        verified: z.number().int().nonnegative(),
        warn: z.number().int().nonnegative(),
        blocked: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
    receiptId: UuidSchema.nullable(),
    openAnnotationCount: z.number().int().nonnegative(),
    addressedAnnotationCount: z.number().int().nonnegative(),
    createdAt: TimestampSchema,
  })
  .strict();
export type ScienceBundleListItem = z.infer<typeof ScienceBundleListItemSchema>;

export const ScienceDraftReceiptListItemSchema = z
  .object({
    receiptId: UuidSchema,
    requestId: z.string().min(1).max(255).optional(),
    preview: z
      .strictObject({
        fileName: z.string().min(1).max(255),
        mediaType: z.enum(['image/png', 'text/markdown', 'text/csv']),
      })
      .optional(),
    threadId: UuidSchema,
    runId: UuidSchema,
    packVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
    manifestType: ScienceManifestTypeSchema,
    title: z.string().min(1).max(255),
    candidateDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    draftObjectId: UuidSchema.nullable(),
    citationVerdict: ScienceCitationVerdictSchema,
    citationSummary: ScienceCitationSummaryViewSchema,
    envLock: z.record(z.string(), z.unknown()),
    override: z
      .object({
        id: UuidSchema,
        actorId: UuidSchema,
        reason: z.string().min(1).max(500),
        warningIds: z.array(z.string().min(1).max(120)),
        createdAt: TimestampSchema,
      })
      .strict()
      .nullable(),
    createdAt: TimestampSchema,
  })
  .strict();
export type ScienceDraftReceiptListItem = z.infer<
  typeof ScienceDraftReceiptListItemSchema
>;

export const ScienceBundleCursorSchema = z
  .object({
    createdAt: TimestampSchema,
    seriesId: UuidSchema,
  })
  .strict();
export type ScienceBundleCursor = z.infer<typeof ScienceBundleCursorSchema>;

export const ScienceDraftCursorSchema = z.strictObject({
  createdAt: TimestampSchema,
  receiptId: UuidSchema.toLowerCase(),
});

export const ListScienceBundlesQuerySchema = z
  .object({
    workspaceId: UuidSchema.transform((v) => v.toLowerCase()),
    threadId: UuidSchema.transform((v) => v.toLowerCase()).optional(),
    manifestType: ScienceManifestTypeSchema.optional(),
    limit: z.number().int().min(1).max(MAX_LIST_LIMIT).optional(),
    cursor: ScienceBundleCursorSchema.optional(),
    partition: z.enum(['published', 'warn', 'blocked']).optional(),
    draftCursor: ScienceDraftCursorSchema.optional(),
    requestId: z.string().min(1).max(255).optional(),
  })
  .strict()
  .refine((query) =>
    query.requestId !== undefined
      ? !!query.threadId &&
        !query.cursor &&
        !query.draftCursor &&
        !query.partition
      : query.partition === 'warn' || query.partition === 'blocked'
        ? !query.cursor
        : !query.draftCursor,
  );
export type ListScienceBundlesQuery = z.infer<
  typeof ListScienceBundlesQuerySchema
>;

export const ListScienceBundlesResponseSchema = z
  .object({
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    viewerId: UuidSchema,
    employeeInstanceId: UuidSchema,
    canWrite: z.boolean(),
    bundles: z.array(ScienceBundleListItemSchema),
    draftReceipts: z.array(ScienceDraftReceiptListItemSchema),
    nextCursor: ScienceBundleCursorSchema.nullable(),
    nextDraftCursor: ScienceDraftCursorSchema.nullable().optional(),
  })
  .strict();
export type ListScienceBundlesResponse = z.infer<
  typeof ListScienceBundlesResponseSchema
>;

export const ScienceBundleVersionViewSchema = z
  .object({
    versionId: UuidSchema,
    seriesId: UuidSchema,
    version: z.number().int().positive(),
    parentVersionId: UuidSchema.nullable(),
    threadId: UuidSchema,
    objectId: UuidSchema,
    fileName: z.string().min(1).max(255),
    title: z.string().min(1).max(255),
    format: z.string().min(1).max(40),
    mediaType: z.string().min(1).max(160),
    sizeBytes: z.number().int().nonnegative(),
    checksum: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    changeSummary: z.string().nullable(),
    manifestType: ScienceManifestTypeSchema,
    replacesFeedbackIds: z.array(UuidSchema),
    preview: ScienceBundlePreviewSchema,
    receipt: ScienceReceiptDetailSchema.nullable(),
    annotations: z.array(ScienceBundleAnnotationSchema),
    createdAt: TimestampSchema,
  })
  .strict();
export type ScienceBundleVersionView = z.infer<
  typeof ScienceBundleVersionViewSchema
>;

export const ReadScienceBundleSeriesResponseSchema = z
  .object({
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    viewerId: UuidSchema,
    employeeInstanceId: UuidSchema,
    canWrite: z.boolean(),
    seriesId: UuidSchema,
    manifestType: ScienceManifestTypeSchema,
    title: z.string().min(1).max(255),
    versions: z.array(ScienceBundleVersionViewSchema).min(1),
  })
  .strict();
export type ReadScienceBundleSeriesResponse = z.infer<
  typeof ReadScienceBundleSeriesResponseSchema
>;

export const AddScienceBundleAnnotationInputSchema = z
  .object({
    workspaceId: UuidSchema.transform((v) => v.toLowerCase()),
    checksum: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    anchor: ScienceAnnotationAnchorSchema,
    body: z.string().trim().min(1).max(2000),
    axisLabel: z
      .string()
      .trim()
      .max(200)
      .transform((v) => (v.length > 0 ? v : undefined))
      .optional(),
    annotationId: UuidSchema.transform((v) => v.toLowerCase()).optional(),
  })
  .strict();
export type AddScienceBundleAnnotationInput = z.infer<
  typeof AddScienceBundleAnnotationInputSchema
>;

export const AddScienceBundleAnnotationResponseSchema = z
  .object({
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    viewerId: UuidSchema,
    employeeInstanceId: UuidSchema,
    seriesId: UuidSchema,
    annotation: ScienceBundleAnnotationSchema,
    idempotentReplay: z.boolean(),
  })
  .strict();
export type AddScienceBundleAnnotationResponse = z.infer<
  typeof AddScienceBundleAnnotationResponseSchema
>;

export const MarkScienceAnnotationAddressedInputSchema = z
  .object({
    workspaceId: UuidSchema.transform((v) => v.toLowerCase()),
    annotationId: UuidSchema.transform((v) => v.toLowerCase()),
    resultVersionId: UuidSchema.transform((v) => v.toLowerCase()),
    resolution: z.string().trim().min(1).max(4000),
  })
  .strict();
export type MarkScienceAnnotationAddressedInput = z.infer<
  typeof MarkScienceAnnotationAddressedInputSchema
>;

export const MarkScienceAnnotationAddressedResponseSchema = z
  .object({
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    viewerId: UuidSchema,
    employeeInstanceId: UuidSchema,
    seriesId: UuidSchema,
    annotation: ScienceBundleAnnotationSchema,
  })
  .strict();
export type MarkScienceAnnotationAddressedResponse = z.infer<
  typeof MarkScienceAnnotationAddressedResponseSchema
>;

export { CreateScienceRevisionDraftInputSchema };
export type CreateScienceRevisionDraftInput = z.infer<
  typeof CreateScienceRevisionDraftInputSchema
>;

export const CreateScienceRevisionDraftResponseSchema = z
  .object({
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    viewerId: UuidSchema,
    employeeInstanceId: UuidSchema,
    seriesId: UuidSchema,
    sourceVersionId: UuidSchema,
    sourceVersion: z.number().int().positive(),
    targetVersion: z.number().int().positive(),
    manifestType: ScienceManifestTypeSchema,
    checksum: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    annotationIds: z.array(UuidSchema).min(1),
    draftDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    draftText: z.string().min(1).max(16_000),
    referenceMetadata: z
      .object({
        packId: z.literal(MATERIALS_SCIENCE_PACK_ID),
        seriesId: UuidSchema,
        sourceVersionId: UuidSchema,
        sourceVersion: z.number().int().positive(),
        checksum: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        manifestType: ScienceManifestTypeSchema,
        annotationIds: z.array(UuidSchema).min(1),
      })
      .strict(),
  })
  .strict();
export type CreateScienceRevisionDraftResponse = z.infer<
  typeof CreateScienceRevisionDraftResponseSchema
>;

type ReadAuthorityRow = {
  session_id: string;
  workspace_authorized: boolean;
  writable: boolean;
  instance_id: string | null;
  org_pack_enabled: boolean;
  employee_opted_out: boolean;
  resources_available: boolean;
};

type BundleListRow = {
  version_id: string;
  series_id: string;
  version: number;
  parent_version_id: string | null;
  thread_id: string;
  file_name: string;
  format: string;
  change_summary: string | null;
  created_at: Date;
  cursor_created_at: string;
  object_id: string;
  object_checksum: string;
  media_type: string;
  size_bytes: string | number;
  provenance: unknown;
  receipt_id: string | null;
  receipt_manifest_type: string | null;
  receipt_pack_version: string | null;
  receipt_candidate_digest: string | null;
  citation_verdict: string | null;
  citation_summary: unknown;
  env_lock: unknown;
  version_count: number;
  open_annotation_count: number;
  addressed_annotation_count: number;
};

type DraftReceiptRow = {
  receipt_id: string;
  request_id: string;
  cursor_created_at: string;
  thread_id: string;
  run_id: string;
  pack_version: string;
  manifest_type: string;
  candidate_digest: string;
  draft_object_id: string | null;
  citation_verdict: string;
  citation_summary: unknown;
  env_lock: unknown;
  override_id: string | null;
  override_actor_id: string | null;
  override_reason: string | null;
  override_warning_ids: unknown;
  override_created_at: Date | null;
  created_at: Date;
};

type SeriesVersionRow = {
  version_id: string;
  series_id: string;
  version: number;
  parent_version_id: string | null;
  thread_id: string;
  file_name: string;
  format: string;
  change_summary: string | null;
  created_at: Date;
  object_id: string;
  object_checksum: string;
  media_type: string;
  size_bytes: string | number;
  provenance: unknown;
  receipt_id: string | null;
  receipt_run_id: string | null;
  receipt_request_id: string | null;
  receipt_pack_version: string | null;
  receipt_manifest_type: string | null;
  receipt_candidate_digest: string | null;
  receipt_input_tree_digest: string | null;
  receipt_output_tree_digest: string | null;
  receipt_draft_object_id: string | null;
  citation_verdict: string | null;
  citation_summary: unknown;
  env_lock: unknown;
  receipt_created_at: Date | null;
  override_id: string | null;
  override_actor_id: string | null;
  override_reason: string | null;
  override_warning_ids: unknown;
  override_created_at: Date | null;
};

type FeedbackRow = {
  id: string;
  organization_id: string;
  workspace_id: string;
  actor_id: string;
  artifact_id: string;
  checksum: string;
  revision: number;
  comments: unknown;
  state: 'draft' | 'submitted' | 'addressed';
  result_artifact_id: string | null;
  resolution: string | null;
  created_at: Date;
  submitted_at: Date | null;
  updated_at: Date;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function readScienceBundleProvenance(
  provenance: unknown,
): Record<string, unknown> {
  const root = asRecord(provenance);
  return asRecord(root.scienceBundle);
}

function resolveManifestType(
  receiptManifestType: string | null | undefined,
  provenance: unknown,
): ScienceManifestType | null {
  const bundle = readScienceBundleProvenance(provenance);
  const parsed = ScienceManifestTypeSchema.safeParse(
    bundle.manifestType ?? receiptManifestType,
  );
  return parsed.success ? parsed.data : null;
}

function resolveBundleTitle(
  provenance: unknown,
  envLock: unknown,
  fallback: string,
): string {
  const bundle = readScienceBundleProvenance(provenance);
  if (typeof bundle.title === 'string' && bundle.title.trim()) {
    return bundle.title.trim().slice(0, 255);
  }
  const lock = asRecord(envLock);
  if (typeof lock.title === 'string' && lock.title.trim()) {
    return lock.title.trim().slice(0, 255);
  }
  return fallback.slice(0, 255);
}

const citationSources = Object.entries({
  crossref: 'Crossref',
  openalex: 'OpenAlex',
  retractionWatch: 'Retraction Watch',
  semanticScholar: 'Semantic Scholar',
});

const titleEntities: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  minus: '−',
  times: '×',
};

function citationTitleText(value: string) {
  return value
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, key: string) => {
      if (key[0] !== '#')
        return Object.hasOwn(titleEntities, key) ? titleEntities[key]! : entity;
      const hex = key[1]?.toLowerCase() === 'x';
      const code = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code)
        : entity;
    })
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(
      /<(script|style|(?:mml:)?annotation(?:-xml)?)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi,
      '',
    )
    .replace(
      /<(sub|sup)\b[^>]*>([0-9+−-]+)<\/\1\s*>/gi,
      (_, tag: string, text: string) => {
        const digits =
          tag.toLowerCase() === 'sub' ? '₀₁₂₃₄₅₆₇₈₉₊₋₋' : '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁻';
        return Array.from(
          text,
          (char) => digits['0123456789+−-'.indexOf(char)],
        ).join('');
      },
    )
    .replace(
      /<\/?[a-z][\w.:-]*(?:\s+(?:"[^"]*"|'[^']*'|[^'"<>])*)?\s*\/?>/gi,
      '',
    )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
}

function parseCitationSummary(raw: unknown): ScienceCitationSummaryView {
  const obj = asRecord(raw);
  const rawItems =
    [obj.entries, obj.items, obj.citations].find(Array.isArray) ?? [];
  const warningIds =
    ScienceCitationSummaryViewSchema.shape.warningIds.safeParse(obj.warningIds);
  const items: ScienceCitationItem[] = [];
  let legacyArchiveWarnings = 0;
  for (const [entryIndex, entry] of rawItems.entries()) {
    if (!isRecord(entry)) continue;
    if (
      typeof entry.id === 'string' &&
      entry.id.startsWith('warn:archive:') &&
      typeof entry.doi === 'string' &&
      entry.doi.startsWith('archive:')
    ) {
      legacyArchiveWarnings += 1;
      continue;
    }
    const rawDoi = typeof entry.doi === 'string' ? entry.doi.trim() : '';
    if (!rawDoi) continue;
    const verdictRaw = entry.verdict ?? entry.status;
    const verdict =
      verdictRaw === 'verified' || verdictRaw === 'pass'
        ? 'verified'
        : verdictRaw === 'blocked_retracted' || verdictRaw === 'retracted'
          ? 'blocked_retracted'
          : verdictRaw === 'blocked_fabricated' || verdictRaw === 'fabricated'
            ? 'blocked_fabricated'
            : 'warn_unverified';
    const sources = asRecord(entry.sources);
    const sourceNames = citationSources
      .filter(
        ([key]) =>
          typeof sources[key] === 'string' &&
          sources[key] !== 'skipped' &&
          sources[key] !== 'not_configured',
      )
      .map(([, label]) => label);
    const detail =
      typeof entry.detail === 'string' && entry.detail.trim()
        ? entry.detail.trim()
        : Array.isArray(entry.reasons)
          ? entry.reasons
              .filter((r): r is string => typeof r === 'string')
              .map((reason) => reason.trim())
              .filter(Boolean)
              .join(' · ')
          : '';
    const retractedAt = entry.retractedAt ?? entry.retractionDate;
    const title =
      typeof entry.title === 'string' ? citationTitleText(entry.title) : '';
    const parsed = ScienceCitationItemSchema.safeParse({
      doi: rawDoi.slice(0, 256),
      entryIndex,
      ...(title ? { title } : {}),
      verdict,
      source:
        typeof entry.source === 'string' && entry.source.trim()
          ? entry.source.trim().slice(0, 160)
          : sourceNames.join(' / ') || (entry.sources ? '—' : 'CrossRef'),
      ...(detail ? { detail: detail.slice(0, 400) } : {}),
      ...(typeof entry.warningId === 'string' && entry.warningId.trim()
        ? { warningId: entry.warningId.trim().slice(0, 120) }
        : {}),
      ...(typeof retractedAt === 'string' && retractedAt.trim()
        ? { retractedAt: retractedAt.trim().slice(0, 64) }
        : {}),
    });
    if (parsed.success) items.push(parsed.data);
  }

  // Gate counts cover the entire receipt, including entries beyond the 100-row view.
  const count = (value: unknown, legacy: unknown) =>
    [value, legacy].find(
      (n): n is number =>
        typeof n === 'number' && Number.isSafeInteger(n) && n >= 0,
    );
  const verifiedCount =
    count(obj.verifiedCount, obj.verified) ??
    items.filter((item) => item.verdict === 'verified').length;
  const historicalWarnCount = count(obj.warnCount, obj.warn);
  const warnCount =
    historicalWarnCount === undefined
      ? items.filter((item) => item.verdict === 'warn_unverified').length
      : Math.max(0, historicalWarnCount - legacyArchiveWarnings);
  const blockedCount =
    count(obj.blockedCount, obj.blocked) ??
    items.filter(
      (item) =>
        item.verdict === 'blocked_retracted' ||
        item.verdict === 'blocked_fabricated',
    ).length;
  const historicalTotal = count(obj.totalCitations, obj.total);
  const totalCount = Math.max(
    items.length,
    historicalTotal === undefined
      ? verifiedCount + warnCount + blockedCount
      : historicalTotal - legacyArchiveWarnings,
  );
  const archiveWarningCount =
    legacyArchiveWarnings +
    (Array.isArray(obj.archiveWarnings) ? obj.archiveWarnings.length : 0);

  return ScienceCitationSummaryViewSchema.parse({
    total: totalCount,
    verified: verifiedCount,
    warn: warnCount,
    blocked: blockedCount,
    ...(warningIds.success && warningIds.data?.length
      ? { warningIds: warningIds.data }
      : {}),
    items: [
      ...items.filter(({ verdict }) => verdict !== 'verified'),
      ...items.filter(({ verdict }) => verdict === 'verified'),
    ].slice(0, 200),
    ...(archiveWarningCount && { archiveWarningCount }),
  });
}

function parseBundlePreview(
  provenance: unknown,
  objectId: string,
  mediaType: string,
): ScienceBundlePreview {
  const bundle = readScienceBundleProvenance(provenance);
  const rawPreview = asRecord(bundle.preview);
  const panelId =
    typeof rawPreview.panelId === 'string' && rawPreview.panelId.trim()
      ? rawPreview.panelId.trim().slice(0, 120)
      : typeof bundle.panelId === 'string' && bundle.panelId.trim()
        ? bundle.panelId.trim().slice(0, 120)
        : 'main';

  const axesParsed = SciencePlotAxesSchema.safeParse(rawPreview.axes);
  const figureParsed = ScienceFigurePreviewSchema.safeParse(rawPreview.figure);
  const compParsed = ScienceComputationPreviewSchema.safeParse(
    rawPreview.computation,
  );
  const charParsed = ScienceCharacterizationPreviewSchema.safeParse(
    rawPreview.characterization,
  );

  const safeRasterMediaType =
    mediaType === 'image/png' ||
    mediaType === 'image/jpeg' ||
    mediaType === 'image/webp'
      ? mediaType
      : undefined;

  return ScienceBundlePreviewSchema.parse({
    panelId,
    ...(axesParsed.success ? { axes: axesParsed.data } : {}),
    ...(safeRasterMediaType
      ? { rasterObjectId: objectId, rasterMediaType: safeRasterMediaType }
      : {}),
    ...(figureParsed.success ? { figure: figureParsed.data } : {}),
    ...(compParsed.success ? { computation: compParsed.data } : {}),
    ...(charParsed.success ? { characterization: charParsed.data } : {}),
  });
}

function parseReplacesFeedbackIds(provenance: unknown): string[] {
  const bundle = readScienceBundleProvenance(provenance);
  if (!Array.isArray(bundle.replacesFeedbackIds)) return [];
  const ids: string[] = [];
  for (const item of bundle.replacesFeedbackIds) {
    const parsed = UuidSchema.safeParse(item);
    if (parsed.success) ids.push(parsed.data.toLowerCase());
  }
  return [...new Set(ids)];
}

function parseFeedbackRow(row: FeedbackRow): ScienceBundleAnnotation | null {
  if (!Array.isArray(row.comments) || row.comments.length === 0) return null;
  const first = ScienceStoredCommentSchema.safeParse(row.comments[0]);
  if (!first.success) return null;
  return ScienceBundleAnnotationSchema.parse({
    id: row.id.toLowerCase(),
    versionId: row.artifact_id.toLowerCase(),
    actorId: row.actor_id.toLowerCase(),
    checksum: row.checksum,
    revision: row.revision,
    state: row.state,
    anchor: first.data.anchor,
    body: first.data.body,
    axisLabel: first.data.axisLabel ?? null,
    resultVersionId: row.result_artifact_id?.toLowerCase() ?? null,
    resolution: row.resolution ?? null,
    createdAt: row.created_at.toISOString(),
    submittedAt: row.submitted_at?.toISOString() ?? null,
    updatedAt: row.updated_at.toISOString(),
  });
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys
      .filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function formatAnchorForPrompt(anchor: ScienceAnnotationAnchor): string {
  switch (anchor.kind) {
    case 'rect': {
      const base = `rect(${anchor.panelId}) [${anchor.x0.toFixed(4)}, ${anchor.y0.toFixed(4)} -> ${anchor.x1.toFixed(4)}, ${anchor.y1.toFixed(4)}]`;
      if (anchor.axisBounds) {
        const b = anchor.axisBounds;
        return `${base} (axis x:[${b.xMin}, ${b.xMax}], y:[${b.yMin}, ${b.yMax}])`;
      }
      return base;
    }
    case 'ellipse':
      return `ellipse(${anchor.panelId}) center=(${anchor.cx.toFixed(4)}, ${anchor.cy.toFixed(4)}) r=(${anchor.rx.toFixed(4)}, ${anchor.ry.toFixed(4)})`;
    case 'axis_range':
      return `axis_range(${anchor.panelId}) [${anchor.xWindow[0]}, ${anchor.xWindow[1]}] ${anchor.unit}${anchor.peakId ? ` peak=${anchor.peakId}` : ''}`;
    case 'peak':
      return `peak(${anchor.spectrumId}) @ ${anchor.position} ${anchor.unit}${anchor.peakId ? ` (${anchor.peakId})` : ''}`;
  }
}

/**
 * Single-SQL read-only authority check (0 row locks): verifies live session,
 * active user, org/workspace membership, employee instance ownership, and
 * materials-science whole-pack enablement (org enabled && employee not opted out).
 */
function assertBoardInstalled() {
  if (!installationAllows('materialsScience'))
    throw new ScienceReviewBoardError('pack_not_enabled');
}

function boardReadScope(
  context: RequestContext,
  workspaceId: string,
  employeeInstanceId: string,
) {
  if (context.actor.type !== 'user' || !context.sessionId)
    throw new DataAccessError('authentication_required');
  if (
    context.workspaceId !== null &&
    context.workspaceId.toLowerCase() !== workspaceId.toLowerCase()
  )
    throw new DataAccessError('authorization_denied');

  assertBoardInstalled();
  return {
    organizationId: UuidSchema.parse(context.organizationId).toLowerCase(),
    viewerId: UuidSchema.parse(context.actor.id).toLowerCase(),
    sessionId: UuidSchema.parse(context.sessionId).toLowerCase(),
    workspaceId,
    employeeInstanceId,
  };
}

type BoardReadScope = ReturnType<typeof boardReadScope>;

function readBoardAuthorityQuery(
  sql: Sql,
  {
    organizationId,
    viewerId,
    sessionId,
    workspaceId,
    employeeInstanceId,
  }: BoardReadScope,
  versionIds: readonly string[] = [],
  receiptIds: readonly string[] = [],
) {
  const versionsAvailable = versionIds.length
    ? sql`not exists (
    select 1 from unnest(${versionIds}::uuid[]) as requested(id)
    where not exists (
      select 1 from allrice_deliverable_versions v
      join allrice_chat_sessions c on c.id=v.session_id
        and c.organization_id=v.organization_id and c.workspace_id=v.workspace_id and c.owner_id=v.owner_id
        and coalesce(c.employee_instance_id,c.employee_assignment_id)=${employeeInstanceId}
        and c.archived_at is null
      join allrice_storage_objects o on o.id=v.object_id
        and o.organization_id=v.organization_id and o.workspace_id=v.workspace_id
        and o.state='ready' and o.deleted_at is null
        and (o.retention_until is null or o.retention_until>clock_timestamp())
      where v.id=requested.id and v.organization_id=${organizationId}
        and v.workspace_id=${workspaceId} and v.owner_id=${viewerId}
    )
  )`
    : sql`true`;
  const receiptsAvailable = receiptIds.length
    ? sql`not exists (
      select 1 from unnest(${receiptIds}::uuid[]) as requested(id)
      where not exists (
        select 1 from allrice_science_delivery_receipts r
        join allrice_chat_sessions c on c.id=r.thread_id
          and c.organization_id=r.organization_id and c.workspace_id=r.workspace_id and c.owner_id=r.owner_id
          and coalesce(c.employee_instance_id,c.employee_assignment_id)=${employeeInstanceId}
          and c.archived_at is null
        where r.id=requested.id and r.organization_id=${organizationId}
          and r.workspace_id=${workspaceId} and r.owner_id=${viewerId}
          and r.deliverable_version_id is null and r.citation_verdict in ('warn','blocked')
          and (r.draft_object_id is null or exists (
            select 1 from allrice_storage_objects o where o.id=r.draft_object_id
              and o.organization_id=r.organization_id and o.workspace_id=r.workspace_id and o.owner_id=r.owner_id
              and o.checksum=r.candidate_digest and o.state='ready' and o.deleted_at is null
              and (o.retention_until is null or o.retention_until>clock_timestamp())
          ))
      )
    )`
    : sql`true`;
  return sql<ReadAuthorityRow[]>`
    select
      s.id as session_id,
      (${versionsAvailable} and ${receiptsAvailable}) as resources_available,
      (o.id is not null and w.id is not null and exists (
        select 1
        from allrice_memberships m
        where m.organization_id = o.id
          and m.user_id = u.id
          and m.active
          and (m.workspace_id is null or m.workspace_id = w.id)
      )) as workspace_authorized,
      (o.id is not null and w.id is not null and exists (
        select 1
        from allrice_memberships m
        where m.organization_id = o.id
          and m.user_id = u.id
          and m.active
          and m.role in ('admin', 'member')
          and (m.workspace_id is null or m.workspace_id = w.id)
      )) as writable,
      i.id as instance_id,
      coalesce(op.enabled, false) as org_pack_enabled,
      coalesce(b.revoked_at is not null, false) as employee_opted_out
    from allrice_sessions s
    join allrice_users u
      on u.id = s.user_id
      and u.status = 'active'
    left join allrice_organizations o
      on o.id = ${organizationId}
      and o.archived_at is null
    left join allrice_workspaces w
      on w.id = ${workspaceId}
      and w.organization_id = o.id
      and w.archived_at is null
    left join allrice_employee_instances i
      on i.id = ${employeeInstanceId}
      and i.organization_id = o.id
      and i.workspace_id = w.id
      and i.owner_id = u.id
      and i.archived_at is null
      and exists (
        select 1
        from allrice_employee_assignments a
        join allrice_employees e
          on e.id = a.employee_id
          and e.organization_id = a.organization_id
          and e.workspace_id = a.workspace_id
          and e.status = 'active'
        where a.id = i.assignment_id
          and a.active
          and a.organization_id = i.organization_id
          and a.workspace_id = i.workspace_id
          and a.user_id = i.owner_id
          and not exists (
            select 1
            from allrice_platform_employee_tenant_assignments d
            where d.organization_id = a.organization_id
              and d.workspace_id = a.workspace_id
              and d.tenant_employee_id = a.employee_id
              and not d.active
          )
      )
    left join allrice_organization_industry_packs op
      on op.organization_id = o.id
      and op.pack_id = ${MATERIALS_SCIENCE_PACK_ID}
    left join allrice_employee_module_bindings b
      on b.organization_id = o.id
      and b.workspace_id = w.id
      and b.owner_id = u.id
      and b.instance_id = i.id
      and b.module_id = ${MATERIALS_SCIENCE_PACK_ID}
    where s.id = ${sessionId}
      and s.user_id = ${viewerId}
      and s.revoked_at is null
      and s.expires_at > clock_timestamp()
    limit 1`;
}

function assertReadBoardAuthority(row: ReadAuthorityRow | undefined) {
  if (!row) throw new DataAccessError('authentication_required');
  if (!row.workspace_authorized) throw new EmployeeWorkspaceAccessLost();
  if (!row.instance_id) throw new DataAccessError('not_found');
  assertBoardInstalled();
  if (!row.org_pack_enabled || row.employee_opted_out)
    throw new ScienceReviewBoardError('pack_not_enabled');
  if (!row.resources_available)
    throw new ScienceReviewBoardError('bundle_not_found');
  return row;
}

async function requireReadBoardAuthority(
  sql: Sql,
  context: RequestContext,
  workspaceId: string,
  employeeInstanceId: string,
  versionIds?: readonly string[],
) {
  const { sessionId, ...scope } = boardReadScope(
    context,
    workspaceId,
    employeeInstanceId,
  );
  const [row] = await readBoardAuthorityQuery(
    sql,
    { ...scope, sessionId },
    versionIds,
  );
  return { ...scope, writable: assertReadBoardAuthority(row).writable };
}

/** Requalify at the response boundary, outside the board snapshot. */
export async function reauthorizeScienceBoard(
  context: RequestContext,
  input: {
    workspaceId: string;
    employeeInstanceId: string;
    requireRelease?: boolean;
    versionIds?: readonly string[];
    receiptIds?: readonly string[];
  },
  signal: AbortSignal,
  database: Db = getDatabase(),
) {
  const scope = boardReadScope(
    context,
    input.workspaceId,
    input.employeeInstanceId,
  );
  return withQueuedDatabaseRead(signal, async () => {
    const authority = readBoardAuthorityQuery(
      database,
      scope,
      input.versionIds,
      input.receiptIds,
    );
    if (!input.requireRelease) {
      const [row] = await authority;
      return assertReadBoardAuthority(row).writable;
    }
    const [row] = await database<
      (ReadAuthorityRow & { value: string | null; eligible: boolean })[]
    >`
      with authority as (${authority}),
      release as (${dEntryOrganizationReleaseQuery(database, scope.organizationId, false)})
      select authority.*, release.* from authority cross join release`;
    const authorized = assertReadBoardAuthority(row);
    if (
      !resolveDEntryOrganizationRelease(row, {
        organizationId: scope.organizationId,
        personId: scope.viewerId,
      }).released
    )
      throw new DataAccessError('authorization_denied');
    return authorized.writable;
  });
}

const MAX_SCIENCE_RASTER_BYTES = 8_000_000;

/** Qualify and verify the exact immutable board image before serving bytes. */
export async function openScienceRasterPreview(
  context: RequestContext,
  input: { workspaceId: string; employeeInstanceId: string; objectId: string },
  storage: Pick<StoragePort, 'get'>,
  signal: AbortSignal,
  database: Db = getDatabase(),
) {
  const scope = boardReadScope(
    context,
    input.workspaceId,
    input.employeeInstanceId,
  );
  const { organizationId, workspaceId, viewerId, employeeInstanceId } = scope;
  const objectId = UuidSchema.parse(input.objectId).toLowerCase();
  const read = (active: AbortSignal) =>
    withQueuedDatabaseRead(active, async () => {
      const [row] = await database<
        (ReadAuthorityRow & {
          value: string | null;
          eligible: boolean;
          file_name: string | null;
          object_key: string | null;
          media_type: string | null;
          checksum: string | null;
          size_bytes: string | null;
          retention_until: Date | null;
        })[]
      >`
      with authority as (${readBoardAuthorityQuery(database, scope)}),
      release as (${dEntryOrganizationReleaseQuery(database, organizationId, false)})
      select authority.*, release.*, image.*
      from authority cross join release
      left join lateral (
        select d.file_name, o.object_key, o.media_type, o.checksum, o.size_bytes, o.retention_until
        from allrice_deliverable_versions d
        join allrice_storage_objects o on o.id=d.object_id and o.organization_id=d.organization_id
          and o.workspace_id=d.workspace_id and o.owner_id=d.owner_id
          and o.state='ready' and o.deleted_at is null and o.immutable and o.visibility='private'
          and (o.retention_until is null or o.retention_until>clock_timestamp())
        join allrice_chat_sessions s on s.id=d.session_id and s.organization_id=d.organization_id
          and s.workspace_id=d.workspace_id and s.owner_id=d.owner_id and s.archived_at is null
          and coalesce(s.employee_instance_id,s.employee_assignment_id)=${employeeInstanceId}
        left join allrice_workbench_artifacts a on a.version_id=d.id
        left join lateral (
          select r0.manifest_type from allrice_science_delivery_receipts r0
          where r0.organization_id=d.organization_id and r0.workspace_id=d.workspace_id
            and r0.owner_id=d.owner_id and r0.thread_id=d.session_id and r0.deliverable_version_id=d.id
            and r0.candidate_digest=o.checksum
          order by r0.created_at desc, r0.id desc limit 1
        ) r on true
        where d.object_id=${objectId} and d.organization_id=${organizationId}
          and d.workspace_id=${workspaceId} and d.owner_id=${viewerId}
          and o.media_type in ('image/png','image/jpeg','image/webp')
          and o.size_bytes <= ${MAX_SCIENCE_RASTER_BYTES}
          and ${scienceVisualCondition(database)}
      ) image on authority.workspace_authorized and authority.instance_id is not null
        and authority.org_pack_enabled and not authority.employee_opted_out and release.eligible`;
      assertReadBoardAuthority(row);
      if (
        !row ||
        !resolveDEntryOrganizationRelease(row, {
          organizationId,
          personId: viewerId,
        }).released
      )
        throw new DataAccessError('authorization_denied');
      if (!row.object_key || !row.media_type || !row.checksum || !row.file_name)
        throw new ScienceReviewBoardError('bundle_not_found');
      const object: StorageObject = {
        id: objectId,
        organizationId,
        workspaceId,
        ownerId: viewerId,
        key: row.object_key,
        mediaType: row.media_type,
        checksum: row.checksum,
        sizeBytes: Number(row.size_bytes),
        retentionUntil: row.retention_until?.toISOString() ?? null,
        immutable: true,
        deletedAt: null,
      };
      return { object, fileName: row.file_name };
    });
  const initial = await read(signal);
  const { object } = initial;
  const reauthorize = async (active: AbortSignal) => {
    const current = (await read(active)).object;
    if (
      current.key !== object.key ||
      current.checksum !== object.checksum ||
      current.sizeBytes !== object.sizeBytes ||
      current.mediaType !== object.mediaType
    )
      throw new ScienceReviewBoardError('bundle_not_found');
    return current;
  };
  let opening = true;
  return {
    fileName: initial.fileName,
    mediaType: object.mediaType,
    sizeBytes: object.sizeBytes,
    maximum: MAX_SCIENCE_RASTER_BYTES,
    reauthorize,
    open: createAuthorizedFileResource({
      checksum: object.checksum,
      sizeBytes: object.sizeBytes,
      signal,
      recheck(active) {
        if (!opening) return reauthorize(active);
        opening = false;
        return Promise.resolve(object);
      },
      openSource: (_active, current) => storage.get(current),
      changed: () => new ScienceReviewBoardError('bundle_not_found'),
    }),
  };
}

const DraftPreviewInputSchema = z.strictObject({
  workspaceId: UuidSchema.toLowerCase(),
  employeeInstanceId: UuidSchema.toLowerCase(),
  threadId: UuidSchema.toLowerCase(),
  receiptId: UuidSchema.toLowerCase(),
  candidateDigest: CandidateDigestSchema,
});

const draftPreviewFormats = {
  '.png': { format: 'png', mediaType: 'image/png', maximum: 8_000_000 },
  '.md': {
    format: 'markdown',
    mediaType: 'text/markdown',
    maximum: 2 * 1024 * 1024,
  },
  '.markdown': {
    format: 'markdown',
    mediaType: 'text/markdown',
    maximum: 2 * 1024 * 1024,
  },
  '.csv': { format: 'text', mediaType: 'text/csv', maximum: 2 * 1024 * 1024 },
} as const;

function draftPreviewMetadata(summary: unknown) {
  const parsed = ScienceGateDraftDeliveryMetaSchema.safeParse(
    asRecord(summary).draftDelivery,
  );
  if (!parsed.success || parsed.data.companionManifest) return;
  const draft = parsed.data;
  const ext = posix.extname(draft.fileName).toLowerCase();
  const allowed = draftPreviewFormats[ext as keyof typeof draftPreviewFormats];
  if (
    !allowed ||
    draft.mediaType !== allowed.mediaType ||
    draft.format !== allowed.format ||
    draft.sizeBytes > allowed.maximum ||
    !draft.path.startsWith('/work/') ||
    posix.basename(draft.path) !== draft.fileName ||
    Array.from(draft.fileName).some(
      (char) => char < ' ' || char === '\u007f' || char === '\\',
    )
  )
    return;
  return { ...draft, mediaType: allowed.mediaType, maximum: allowed.maximum };
}

function draftPreviewMissing(): never {
  throw new ScienceReviewBoardError('bundle_not_found');
}

/** A candidate is scoped to the exact receipt/digest. Each qualification is
 * one SQL statement with the same policy facts and parser as the lock-free
 * readDEntryOrganizationRelease. Storage never runs inside that transaction. */
export async function openScienceDraftPreview(
  context: RequestContext,
  rawInput: unknown,
  storage: Pick<StoragePort, 'get'>,
  signal: AbortSignal,
  database: Db = getDatabase(),
) {
  const input = DraftPreviewInputSchema.parse(rawInput);
  const { threadId, receiptId, candidateDigest } = input;
  const scope = boardReadScope(
    context,
    input.workspaceId,
    input.employeeInstanceId,
  );
  const { organizationId, workspaceId, viewerId, employeeInstanceId } = scope;
  const target = { organizationId, personId: viewerId };

  async function readSnapshot(active: AbortSignal) {
    return withQueuedDatabaseRead(active, () =>
      database.begin(
        'isolation level repeatable read read only',
        async (tx) => {
          const [row] = await tx<
            (ReadAuthorityRow & {
              value: string | null;
              eligible: boolean;
              request_id: string | null;
              citation_summary: unknown;
              object_id: string | null;
              object_key: string | null;
              media_type: string | null;
              size_bytes: string | null;
              retention_until: Date | null;
            })[]
          >`
          with authority as (${readBoardAuthorityQuery(tx, scope)}),
          release as (${dEntryOrganizationReleaseQuery(tx, organizationId, false)})
          select a.*, release.*, candidate.*
          from authority a
          cross join release
          left join lateral (
            select r.request_id, r.citation_summary, o.id as object_id, o.object_key,
                   o.media_type, o.size_bytes, o.retention_until
            from allrice_science_delivery_receipts r
            join allrice_chat_sessions cs
              on cs.id = r.thread_id
              and cs.organization_id = r.organization_id
              and cs.workspace_id = r.workspace_id
              and cs.owner_id = r.owner_id
              and coalesce(cs.employee_instance_id, cs.employee_assignment_id) = ${employeeInstanceId}
              and cs.execution_generation = '4.0'
              and cs.archived_at is null
            join allrice_storage_objects o
              on o.id = r.draft_object_id
              and o.organization_id = r.organization_id
              and o.workspace_id = r.workspace_id
              and o.owner_id = r.owner_id
              and o.category = 'exports'
              and o.state = 'ready' and o.visibility = 'private' and o.immutable
              and o.deleted_at is null
              and (o.retention_until is null or o.retention_until > clock_timestamp())
              and o.checksum = r.candidate_digest
            where r.id = ${receiptId}
              and r.organization_id = ${organizationId}
              and r.workspace_id = ${workspaceId}
              and r.owner_id = ${viewerId}
              and r.thread_id = ${threadId}
              and r.pack_id = ${MATERIALS_SCIENCE_PACK_ID}
              and r.citation_verdict = 'warn'
              and r.candidate_digest = ${candidateDigest}
              and r.deliverable_version_id is null
              and r.citation_summary #>> '{draftDelivery,companionManifest}' is distinct from 'true'
              and not exists (
                select 1 from allrice_science_gate_overrides ov
                where ov.organization_id = r.organization_id and ov.workspace_id = r.workspace_id
                  and ov.receipt_id = r.id and ov.candidate_digest = r.candidate_digest
              )
              and not exists (
                select 1 from allrice_deliverable_versions v where v.object_id = o.id
              )
              and (
                not (r.citation_summary->'draftDelivery' ? 'revision')
                or exists (
                  select 1
                  from allrice_storage_objects m
                  join allrice_science_delivery_receipts mr
                    on mr.organization_id = m.organization_id and mr.workspace_id = m.workspace_id
                    and mr.draft_object_id = m.id and mr.candidate_digest = m.checksum
                  where m.id = case
                    when pg_input_is_valid(r.citation_summary #>> '{draftDelivery,revision,manifestObjectId}', 'uuid')
                    then (r.citation_summary #>> '{draftDelivery,revision,manifestObjectId}')::uuid
                  end
                    and m.organization_id = r.organization_id and m.workspace_id = r.workspace_id
                    and m.owner_id = r.owner_id and m.category = 'exports'
                    and m.state = 'ready' and m.visibility = 'private' and m.immutable
                    and m.deleted_at is null
                    and (m.retention_until is null or m.retention_until > clock_timestamp())
                    and m.checksum = r.citation_summary #>> '{draftDelivery,revision,manifestChecksum}'
                    and mr.owner_id = r.owner_id and mr.thread_id = r.thread_id and mr.run_id = r.run_id
                    and mr.citation_verdict = 'warn' and mr.deliverable_version_id is null
                    and mr.citation_summary #>> '{draftDelivery,companionManifest}' = 'true'
                    and mr.citation_summary #>> '{draftDelivery,executionId}' =
                        r.citation_summary #>> '{draftDelivery,executionId}'
                )
              )
          ) candidate on a.writable and a.instance_id is not null
            and a.org_pack_enabled and not a.employee_opted_out and release.eligible`;
          const auth = assertReadBoardAuthority(row);
          if (
            !auth.writable ||
            !resolveDEntryOrganizationRelease(row, target).released
          )
            throw new DataAccessError('authorization_denied');
          if (!row?.object_id || !row.object_key || !row.request_id)
            draftPreviewMissing();
          const summary = ScienceCitationSummarySchema.safeParse(
            row.citation_summary,
          );
          const draft = draftPreviewMetadata(row.citation_summary);
          const sizeBytes = Number(row.size_bytes);
          if (
            !summary.success ||
            summary.data.blockedError ||
            summary.data.blockedCount !== 0 ||
            summary.data.entries.some(({ status }) =>
              status.startsWith('blocked_'),
            ) ||
            !summary.data.warningIds.length ||
            !draft ||
            draft.mediaType !== row.media_type ||
            draft.sizeBytes !== sizeBytes ||
            !row.request_id.startsWith(draft.requestPrefix) ||
            !/^dsh-delivery:[a-f0-9]{64}:$/.test(draft.requestPrefix) ||
            !DigestSchema.safeParse(
              row.request_id.slice(draft.requestPrefix.length),
            ).success ||
            row.object_key !==
              makeObjectKey({
                organizationId,
                workspaceId,
                ownerId: viewerId,
                category: 'exports',
                objectId: row.object_id,
              })
          )
            draftPreviewMissing();
          const object: StorageObject = {
            id: row.object_id,
            organizationId,
            workspaceId,
            ownerId: viewerId,
            key: row.object_key,
            checksum: candidateDigest,
            mediaType: draft.mediaType,
            sizeBytes,
            immutable: true,
            retentionUntil: row.retention_until?.toISOString() ?? null,
            deletedAt: null,
          };
          return {
            object,
            fileName: draft.fileName,
            maximum: draft.maximum,
            requestId: row.request_id,
          };
        },
      ),
    );
  }

  const initial = await readSnapshot(signal);
  async function reauthorize(active: AbortSignal) {
    const current = await readSnapshot(active);
    if (
      current.object.id !== initial.object.id ||
      current.object.key !== initial.object.key ||
      current.object.sizeBytes !== initial.object.sizeBytes ||
      current.object.mediaType !== initial.object.mediaType ||
      current.fileName !== initial.fileName ||
      current.requestId !== initial.requestId
    )
      draftPreviewMissing();
    return current.object;
  }
  let opening = true;
  const stream = await createAuthorizedFileResource({
    checksum: candidateDigest,
    sizeBytes: initial.object.sizeBytes,
    signal,
    recheck(active) {
      if (!opening) return reauthorize(active);
      // The first snapshot is the open admission. Recheck after storage opens,
      // at verified EOF, and immediately before the HTTP response.
      opening = false;
      return Promise.resolve(initial.object);
    },
    openSource: (_active, object) => storage.get(object),
    changed: () => new ScienceReviewBoardError('bundle_not_found'),
  })(signal);
  return {
    fileName: initial.fileName,
    mediaType: initial.object.mediaType,
    sizeBytes: initial.object.sizeBytes,
    maximum: initial.maximum,
    open: async () => stream,
    reauthorize,
  };
}

/**
 * Write-path authority locks following canonical top-down lock order (D4.1/D4.2).
 */
async function lockWriteBoardAuthority(
  tx: postgres.TransactionSql,
  context: RequestContext,
  workspaceId: string,
  employeeInstanceId: string,
): Promise<{
  organizationId: string;
  workspaceId: string;
  viewerId: string;
  employeeInstanceId: string;
}> {
  if (context.actor.type !== 'user' || !context.sessionId)
    throw new DataAccessError('authentication_required');
  if (
    context.workspaceId !== null &&
    context.workspaceId.toLowerCase() !== workspaceId.toLowerCase()
  )
    throw new DataAccessError('authorization_denied');

  const organizationId = UuidSchema.parse(context.organizationId).toLowerCase();
  const viewerId = UuidSchema.parse(context.actor.id).toLowerCase();
  assertBoardInstalled();

  // Lock 1: org -> workspace -> user -> session -> memberships -> organization_people (FOR SHARE).
  const principal = await readContentPrincipal(
    { ...context, workspaceId },
    tx,
    true,
  );
  if (!principal) {
    const [login] = await tx<{ id: string }[]>`
      select s.id
      from allrice_sessions s
      join allrice_users u on u.id = s.user_id and u.status = 'active'
      where s.id = ${context.sessionId}
        and s.user_id = ${viewerId}
        and s.revoked_at is null
        and s.expires_at > clock_timestamp()
      limit 1`;
    if (!login) throw new DataAccessError('authentication_required');
    throw new DataAccessError('authorization_denied');
  }
  if (!principal.writable) throw new DataAccessError('authorization_denied');

  // Lock 2: organization industry pack row (FOR SHARE).
  const [orgPack] = await tx<{ enabled: boolean }[]>`
    select enabled
    from allrice_organization_industry_packs
    where organization_id = ${organizationId}
      and pack_id = ${MATERIALS_SCIENCE_PACK_ID}
    for share`;
  if (!orgPack || !orgPack.enabled)
    throw new ScienceReviewBoardError('pack_not_enabled');

  // Lock 3: employee instance (FOR SHARE).
  const [instance] = await tx<{ id: string }[]>`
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
      and i.owner_id = ${viewerId}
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
  if (!instance) throw new DataAccessError('not_found');

  // Lock 4: employee opt-out binding row if present (FOR SHARE).
  const [binding] = await tx<{ revoked_at: Date | null }[]>`
    select revoked_at
    from allrice_employee_module_bindings
    where organization_id = ${organizationId}
      and workspace_id = ${workspaceId}
      and owner_id = ${viewerId}
      and instance_id = ${employeeInstanceId}
      and module_id = ${MATERIALS_SCIENCE_PACK_ID}
    for share`;
  if (binding && binding.revoked_at !== null)
    throw new ScienceReviewBoardError('pack_not_enabled');

  return { organizationId, workspaceId, viewerId, employeeInstanceId };
}

/**
 * List science bundle series for an employee (and optional thread) with cursor pagination.
 * Strictly <= 3 SQL queries inside `REPEATABLE READ READ ONLY` (0 row locks).
 * Safely returns results even when `allrice_science_delivery_receipts` has 0 rows.
 */
export async function listScienceBundles(
  context: RequestContext,
  employeeInstanceInput: string,
  rawQuery: unknown,
  database: Db = getDatabase(),
): Promise<ListScienceBundlesResponse> {
  const employeeInstanceId = UuidSchema.parse(
    employeeInstanceInput,
  ).toLowerCase();
  const query = ListScienceBundlesQuerySchema.parse(rawQuery);
  const limit = query.limit ?? MAX_LIST_LIMIT;
  const threadId = query.threadId ?? null;
  const manifestType = query.manifestType ?? null;
  const cursorCreatedAt = query.cursor?.createdAt ?? null;
  const cursorSeriesId = query.cursor?.seriesId.toLowerCase() ?? null;
  const draftCursorAt = query.draftCursor?.createdAt ?? null;
  const draftCursorId = query.draftCursor?.receiptId ?? null;
  const requestId = query.requestId ?? null;
  const readPublished =
    !requestId && (!query.partition || query.partition === 'published');
  const readDrafts = query.partition !== 'published' && !query.cursor;
  const draftVerdict = query.partition === 'blocked' ? 'blocked' : 'warn';

  const { auth, bundleRows, draftRows } = await database.begin(
    'isolation level repeatable read read only',
    async (tx) => {
      // SQL 1: Live member principal + employee ownership + pack enablement.
      const auth = await requireReadBoardAuthority(
        tx,
        context,
        query.workspaceId,
        employeeInstanceId,
      );

      if (
        requestId &&
        !(
          await readDEntryOrganizationRelease(
            { organizationId: auth.organizationId, personId: auth.viewerId },
            tx,
            false,
          )
        ).released
      )
        throw new DataAccessError('authorization_denied');

      // Cursor-paginated formal series (LIMIT limit + 1) + lateral feedback counts.
      const bundleRows = readPublished
        ? await tx<BundleListRow[]>`
        with science_versions as (
          select
            d.id as version_id,
            d.series_id,
            d.version,
            d.parent_version_id,
            d.session_id as thread_id,
            d.file_name,
            d.format,
            d.change_summary,
            d.created_at,
            d.object_id,
            o.checksum as object_checksum,
            o.media_type,
            o.size_bytes,
            a.provenance,
            r.id as receipt_id,
            r.manifest_type as receipt_manifest_type,
            r.pack_version as receipt_pack_version,
            r.candidate_digest as receipt_candidate_digest,
            r.citation_verdict,
            r.citation_summary,
            r.env_lock
          from allrice_deliverable_versions d
          join allrice_chat_sessions cs
            on cs.id = d.session_id
            and cs.organization_id = d.organization_id
            and cs.workspace_id = d.workspace_id
            and cs.owner_id = d.owner_id
            and coalesce(cs.employee_instance_id, cs.employee_assignment_id) = ${employeeInstanceId}
            and cs.archived_at is null
          join allrice_storage_objects o
            on o.id = d.object_id
            and o.organization_id = d.organization_id
            and o.workspace_id = d.workspace_id
            and o.state = 'ready'
            and o.deleted_at is null
            and (o.retention_until is null or o.retention_until > clock_timestamp())
          left join allrice_workbench_artifacts a
            on a.version_id = d.id
            and a.organization_id = d.organization_id
            and a.workspace_id = d.workspace_id
          left join lateral (
            select
              r0.id,
              r0.manifest_type,
              r0.pack_version,
              r0.candidate_digest,
              r0.citation_verdict,
              r0.citation_summary,
              r0.env_lock
            from allrice_science_delivery_receipts r0
            where r0.organization_id = d.organization_id
              and r0.workspace_id = d.workspace_id
              and r0.deliverable_version_id = d.id
              and r0.owner_id = d.owner_id and r0.thread_id = d.session_id
              and r0.candidate_digest = o.checksum
            order by r0.created_at desc, r0.id desc
            limit 1
          ) r on true
          where d.organization_id = ${auth.organizationId}
            and d.workspace_id = ${auth.workspaceId}
            and d.owner_id = ${auth.viewerId}
            and (${threadId}::uuid is null or d.session_id = ${threadId})
            and ${scienceVisualCondition(tx)}
        ),
        ranked_series as (
          select
            sv.*,
            row_number() over (
              partition by sv.series_id
              order by sv.version desc, sv.version_id desc
            ) as rn,
            count(*) over (partition by sv.series_id)::int as version_count
          from science_versions sv
        ),
        latest_series as (
          select *
          from ranked_series
          where rn = 1
            and (
              ${manifestType}::text is null
              or coalesce(provenance->'scienceBundle'->>'manifestType', receipt_manifest_type) = ${manifestType}
            )
            and (
              ${cursorCreatedAt}::text is null
              or (created_at, series_id) < (${cursorCreatedAt}::text::timestamptz, ${cursorSeriesId}::uuid)
            )
          order by created_at desc, series_id desc
          limit ${limit + 1}
        ), feedback_counts as (
          select
            sv.series_id,
            count(*) filter (where f.state <> 'addressed')::int as open_count,
            count(*) filter (where f.state = 'addressed')::int as addressed_count
          from latest_series ls
          join science_versions sv on sv.series_id = ls.series_id
          join allrice_artifact_feedback f
            on f.organization_id = ${auth.organizationId}
            and f.workspace_id = ${auth.workspaceId}
            and f.artifact_id = sv.version_id
            and f.actor_id = ${auth.viewerId}
          group by sv.series_id
        )
        select
          ls.*,
          to_char(ls.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_created_at,
          coalesce(fb.open_count, 0)::int as open_annotation_count,
          coalesce(fb.addressed_count, 0)::int as addressed_annotation_count
        from latest_series ls
        left join feedback_counts fb on fb.series_id = ls.series_id
        order by ls.created_at desc, ls.series_id desc`
        : [];

      // Pending warnings and blocked history advance independent cursors.
      const draftRows = readDrafts
        ? await tx<DraftReceiptRow[]>`
            select
              r.id as receipt_id,
              r.request_id,
              to_char(r.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_created_at,
              r.thread_id,
              r.run_id,
              r.pack_version,
              r.manifest_type,
              r.candidate_digest,
              r.draft_object_id,
              r.citation_verdict,
              r.citation_summary,
              r.env_lock,
              ov.id as override_id,
              ov.actor_id as override_actor_id,
              ov.reason as override_reason,
              ov.warning_ids as override_warning_ids,
              ov.created_at as override_created_at,
              r.created_at
            from allrice_science_delivery_receipts r
            join allrice_chat_sessions cs
              on cs.id = r.thread_id
              and cs.organization_id = r.organization_id
              and cs.workspace_id = r.workspace_id
              and cs.owner_id = r.owner_id
              and coalesce(cs.employee_instance_id, cs.employee_assignment_id) = ${employeeInstanceId}
              and cs.archived_at is null
            left join lateral (
              select
                ov0.id,
                ov0.actor_id,
                ov0.reason,
                ov0.warning_ids,
                ov0.created_at
              from allrice_science_gate_overrides ov0
              where ov0.organization_id = r.organization_id
                and ov0.workspace_id = r.workspace_id
                and ov0.receipt_id = r.id
                and ov0.candidate_digest = r.candidate_digest
              order by ov0.created_at desc, ov0.id desc
              limit 1
            ) ov on true
            where r.organization_id = ${auth.organizationId}
              and r.workspace_id = ${auth.workspaceId}
              and r.owner_id = ${auth.viewerId}
              and r.deliverable_version_id is null
              and r.citation_verdict = ${draftVerdict}
              and r.citation_summary #>> '{draftDelivery,companionManifest}' is distinct from 'true'
              and (${threadId}::uuid is null or r.thread_id = ${threadId})
              and (${manifestType}::text is null or r.manifest_type = ${manifestType})
              and (${draftCursorAt}::text is null
                or (r.created_at, r.id) < (${draftCursorAt}::text::timestamptz, ${draftCursorId}::uuid))
              ${
                requestId
                  ? tx`and r.request_id = ${requestId}
                and cs.execution_generation = '4.0' and ov.id is null`
                  : tx``
              }
            order by r.created_at desc, r.id desc
            limit ${requestId ? 2 : limit + 1}`
        : [];

      // Request IDs are unique within a Run. Ambiguous retained rows never
      // select one candidate from multiple Runs.
      if (requestId && draftRows.length > 1)
        throw new ScienceReviewBoardError('bundle_not_found');

      return { auth, bundleRows, draftRows };
    },
  );

  const hasMore = bundleRows.length > limit;
  const pageRows = hasMore ? bundleRows.slice(0, limit) : bundleRows;
  const bundles: ScienceBundleListItem[] = [];
  for (const row of pageRows) {
    const resolvedType = resolveManifestType(
      row.receipt_manifest_type,
      row.provenance,
    );
    if (!resolvedType) continue;
    const verdictParsed = ScienceCitationVerdictSchema.safeParse(
      row.citation_verdict,
    );
    const summary = row.receipt_id
      ? parseCitationSummary(row.citation_summary)
      : null;
    bundles.push(
      ScienceBundleListItemSchema.parse({
        seriesId: row.series_id.toLowerCase(),
        latestVersionId: row.version_id.toLowerCase(),
        latestVersion: row.version,
        versionCount: row.version_count,
        threadId: row.thread_id.toLowerCase(),
        objectId: row.object_id.toLowerCase(),
        fileName: row.file_name,
        title: resolveBundleTitle(row.provenance, row.env_lock, row.file_name),
        format: row.format,
        mediaType: row.media_type,
        sizeBytes: Number(row.size_bytes),
        checksum: row.object_checksum,
        manifestType: resolvedType,
        citationVerdict: verdictParsed.success ? verdictParsed.data : null,
        citationCounts: summary
          ? {
              total: summary.total,
              verified: summary.verified,
              warn: summary.warn,
              blocked: summary.blocked,
            }
          : null,
        receiptId: row.receipt_id?.toLowerCase() ?? null,
        openAnnotationCount: row.open_annotation_count,
        addressedAnnotationCount: row.addressed_annotation_count,
        createdAt: row.created_at.toISOString(),
      }),
    );
  }

  const lastRow = pageRows.at(-1);
  const nextCursor =
    hasMore && lastRow
      ? {
          createdAt: lastRow.cursor_created_at,
          seriesId: lastRow.series_id.toLowerCase(),
        }
      : null;

  const draftPage = draftRows.slice(0, limit);
  const draftTail = draftPage.at(-1);
  const nextDraftCursor =
    !requestId && draftRows.length > limit && draftTail
      ? {
          createdAt: draftTail.cursor_created_at,
          receiptId: draftTail.receipt_id,
        }
      : null;
  const draftReceipts: ScienceDraftReceiptListItem[] = draftPage.map((row) => {
    const manifestTypeValue = ScienceManifestTypeSchema.parse(
      row.manifest_type,
    );
    const citationVerdict = ScienceCitationVerdictSchema.parse(
      row.citation_verdict,
    );
    const summaryObj = asRecord(row.citation_summary);
    const summaryTitle =
      typeof summaryObj.title === 'string' && summaryObj.title.trim()
        ? summaryObj.title.trim()
        : manifestTypeValue;
    const preview =
      citationVerdict === 'warn' &&
      !row.override_id &&
      row.draft_object_id &&
      auth.writable
        ? draftPreviewMetadata(row.citation_summary)
        : undefined;
    return ScienceDraftReceiptListItemSchema.parse({
      receiptId: row.receipt_id.toLowerCase(),
      requestId: row.request_id,
      ...(preview && {
        preview: { fileName: preview.fileName, mediaType: preview.mediaType },
      }),
      threadId: row.thread_id.toLowerCase(),
      runId: row.run_id.toLowerCase(),
      packVersion: row.pack_version,
      manifestType: manifestTypeValue,
      title: resolveBundleTitle(null, row.env_lock, summaryTitle),
      candidateDigest: row.candidate_digest,
      draftObjectId: row.draft_object_id?.toLowerCase() ?? null,
      citationVerdict,
      citationSummary: parseCitationSummary(row.citation_summary),
      envLock: asRecord(row.env_lock),
      override:
        row.override_id &&
        row.override_actor_id &&
        row.override_reason &&
        row.override_created_at
          ? {
              id: row.override_id.toLowerCase(),
              actorId: row.override_actor_id.toLowerCase(),
              reason: row.override_reason,
              warningIds: Array.isArray(row.override_warning_ids)
                ? row.override_warning_ids.filter(
                    (value): value is string =>
                      typeof value === 'string' && value.length > 0,
                  )
                : [],
              createdAt: row.override_created_at.toISOString(),
            }
          : null,
      createdAt: row.created_at.toISOString(),
    });
  });

  return ListScienceBundlesResponseSchema.parse({
    organizationId: auth.organizationId,
    workspaceId: auth.workspaceId,
    viewerId: auth.viewerId,
    employeeInstanceId: auth.employeeInstanceId,
    canWrite: auth.writable,
    bundles,
    draftReceipts,
    nextCursor,
    nextDraftCursor,
  });
}

/**
 * Read immutable version lineage (v1..vN, LIMIT 20), L1 delivery receipts,
 * and normalized coordinate annotations for a single science bundle series.
 * Strictly <= 3 SQL queries inside `REPEATABLE READ READ ONLY` (0 row locks).
 */
export async function readScienceBundleSeries(
  context: RequestContext,
  employeeInstanceInput: string,
  seriesIdInput: string,
  options: { workspaceId: string; threadId?: string; versionId?: string },
  database: Db = getDatabase(),
): Promise<ReadScienceBundleSeriesResponse> {
  const employeeInstanceId = UuidSchema.parse(
    employeeInstanceInput,
  ).toLowerCase();
  const seriesId = UuidSchema.parse(seriesIdInput).toLowerCase();
  const workspaceId = UuidSchema.parse(options.workspaceId).toLowerCase();
  const threadId = options.threadId
    ? UuidSchema.parse(options.threadId).toLowerCase()
    : null;

  const requestedVersion = options.versionId
    ? UuidSchema.parse(options.versionId).toLowerCase()
    : null;
  const { auth, versionRows, feedbackRows } = await database.begin(
    'isolation level repeatable read read only',
    async (tx) => {
      // SQL 1: Live member principal + employee ownership + pack enablement.
      const auth = await requireReadBoardAuthority(
        tx,
        context,
        workspaceId,
        employeeInstanceId,
      );

      // SQL 2: Ordered immutable version lineage (LIMIT 20) + LEFT JOIN receipt + override.
      const versionRows = await tx<SeriesVersionRow[]>`
        select
          d.id as version_id,
          d.series_id,
          d.version,
          d.parent_version_id,
          d.session_id as thread_id,
          d.file_name,
          d.format,
          d.change_summary,
          d.created_at,
          d.object_id,
          o.checksum as object_checksum,
          o.media_type,
          o.size_bytes,
          a.provenance,
          r.id as receipt_id,
          r.run_id as receipt_run_id,
          r.request_id as receipt_request_id,
          r.pack_version as receipt_pack_version,
          r.manifest_type as receipt_manifest_type,
          r.candidate_digest as receipt_candidate_digest,
          r.input_tree_digest as receipt_input_tree_digest,
          r.output_tree_digest as receipt_output_tree_digest,
          r.draft_object_id as receipt_draft_object_id,
          r.citation_verdict,
          r.citation_summary,
          r.env_lock,
          r.created_at as receipt_created_at,
          ov.id as override_id,
          ov.actor_id as override_actor_id,
          ov.reason as override_reason,
          ov.warning_ids as override_warning_ids,
          ov.created_at as override_created_at
        from allrice_deliverable_versions d
        join allrice_chat_sessions cs
          on cs.id = d.session_id
          and cs.organization_id = d.organization_id
          and cs.workspace_id = d.workspace_id
          and cs.owner_id = d.owner_id
          and coalesce(cs.employee_instance_id, cs.employee_assignment_id) = ${employeeInstanceId}
          and cs.archived_at is null
        join allrice_storage_objects o
          on o.id = d.object_id
          and o.organization_id = d.organization_id
          and o.workspace_id = d.workspace_id
          and o.state = 'ready'
          and o.deleted_at is null
          and (o.retention_until is null or o.retention_until > clock_timestamp())
        left join allrice_workbench_artifacts a
          on a.version_id = d.id
          and a.organization_id = d.organization_id
          and a.workspace_id = d.workspace_id
        left join lateral (
          select
            r0.id,
            r0.run_id,
            r0.request_id,
            r0.pack_version,
            r0.manifest_type,
            r0.candidate_digest,
            r0.input_tree_digest,
            r0.output_tree_digest,
            r0.draft_object_id,
            r0.citation_verdict,
            r0.citation_summary,
            r0.env_lock,
            r0.created_at,
            r0.organization_id,
            r0.workspace_id
          from allrice_science_delivery_receipts r0
          where r0.organization_id = d.organization_id
            and r0.workspace_id = d.workspace_id
            and r0.deliverable_version_id = d.id
              and r0.owner_id = d.owner_id and r0.thread_id = d.session_id
              and r0.candidate_digest = o.checksum
          order by r0.created_at desc, r0.id desc
          limit 1
        ) r on true
        left join lateral (
          select
            ov0.id,
            ov0.actor_id,
            ov0.reason,
            ov0.warning_ids,
            ov0.created_at
          from allrice_science_gate_overrides ov0
          where ov0.organization_id = r.organization_id
            and ov0.workspace_id = r.workspace_id
            and ov0.receipt_id = r.id
            and ov0.candidate_digest = r.candidate_digest
          order by ov0.created_at desc, ov0.id desc
          limit 1
        ) ov on true
        where d.organization_id = ${auth.organizationId}
          and d.workspace_id = ${auth.workspaceId}
          and d.owner_id = ${auth.viewerId}
          and d.series_id = ${seriesId}
          and (${threadId}::uuid is null or d.session_id = ${threadId})
          and ${scienceVisualCondition(tx)}
        order by (d.id = ${requestedVersion}::uuid) desc nulls last, d.version desc, d.id desc
        limit ${MAX_SERIES_VERSIONS}`;

      if (
        !versionRows.length ||
        (requestedVersion && versionRows[0]?.version_id !== requestedVersion)
      ) {
        throw new ScienceReviewBoardError('bundle_not_found');
      }
      versionRows.sort((left, right) => right.version - left.version);
      const versionIds = versionRows.map((row) => row.version_id);

      // SQL 3: Batch read all normalized annotations for the loaded versions.
      const feedbackRows = await tx<FeedbackRow[]>`
        select
          id,
          organization_id,
          workspace_id,
          actor_id,
          artifact_id,
          checksum,
          revision,
          comments,
          state,
          result_artifact_id,
          resolution,
          created_at,
          submitted_at,
          updated_at
        from allrice_artifact_feedback
        where organization_id = ${auth.organizationId}
          and workspace_id = ${auth.workspaceId}
          and actor_id = ${auth.viewerId}
          and artifact_id = any(${versionIds}::uuid[])
        order by created_at asc, id asc
        limit ${MAX_SERIES_ANNOTATIONS}`;

      return { auth, versionRows, feedbackRows };
    },
  );

  const annotationsByVersion = new Map<string, ScienceBundleAnnotation[]>();
  for (const row of feedbackRows) {
    const parsed = parseFeedbackRow(row);
    if (!parsed) continue;
    const list = annotationsByVersion.get(parsed.versionId) ?? [];
    list.push(parsed);
    annotationsByVersion.set(parsed.versionId, list);
  }

  const versions: ScienceBundleVersionView[] = [];
  for (const row of versionRows) {
    const manifestType = resolveManifestType(
      row.receipt_manifest_type,
      row.provenance,
    );
    if (!manifestType) continue;
    const override =
      row.override_id &&
      row.override_actor_id &&
      row.override_reason &&
      row.override_created_at
        ? ScienceReceiptOverrideViewSchema.parse({
            id: row.override_id.toLowerCase(),
            actorId: row.override_actor_id.toLowerCase(),
            reason: row.override_reason,
            warningIds: Array.isArray(row.override_warning_ids)
              ? row.override_warning_ids.filter(
                  (w): w is string => typeof w === 'string' && w.length > 0,
                )
              : [],
            createdAt: row.override_created_at.toISOString(),
          })
        : null;

    const receipt: ScienceReceiptDetail | null =
      row.receipt_id &&
      row.receipt_run_id &&
      row.receipt_request_id &&
      row.receipt_pack_version &&
      row.receipt_candidate_digest &&
      row.receipt_input_tree_digest &&
      row.receipt_output_tree_digest &&
      row.citation_verdict &&
      row.receipt_created_at
        ? ScienceReceiptDetailSchema.parse({
            id: row.receipt_id.toLowerCase(),
            runId: row.receipt_run_id.toLowerCase(),
            requestId: row.receipt_request_id,
            packVersion: row.receipt_pack_version,
            manifestType,
            candidateDigest: row.receipt_candidate_digest,
            inputTreeDigest: row.receipt_input_tree_digest,
            outputTreeDigest: row.receipt_output_tree_digest,
            deliverableVersionId: row.version_id.toLowerCase(),
            draftObjectId: row.receipt_draft_object_id?.toLowerCase() ?? null,
            citationVerdict: ScienceCitationVerdictSchema.parse(
              row.citation_verdict,
            ),
            citationSummary: parseCitationSummary(row.citation_summary),
            envLock: asRecord(row.env_lock),
            override,
            createdAt: row.receipt_created_at.toISOString(),
          })
        : null;

    const versionId = row.version_id.toLowerCase();
    versions.push(
      ScienceBundleVersionViewSchema.parse({
        versionId,
        seriesId: row.series_id.toLowerCase(),
        version: row.version,
        parentVersionId: row.parent_version_id?.toLowerCase() ?? null,
        threadId: row.thread_id.toLowerCase(),
        objectId: row.object_id.toLowerCase(),
        fileName: row.file_name,
        title: resolveBundleTitle(row.provenance, row.env_lock, row.file_name),
        format: row.format,
        mediaType: row.media_type,
        sizeBytes: Number(row.size_bytes),
        checksum: row.object_checksum,
        changeSummary: row.change_summary,
        manifestType,
        replacesFeedbackIds: parseReplacesFeedbackIds(row.provenance),
        preview: parseBundlePreview(
          row.provenance,
          row.object_id.toLowerCase(),
          row.media_type,
        ),
        receipt,
        annotations: annotationsByVersion.get(versionId) ?? [],
        createdAt: row.created_at.toISOString(),
      }),
    );
  }

  if (!versions.length) {
    throw new ScienceReviewBoardError('bundle_not_found');
  }

  // Versions are ordered newest-first from SQL; latest version sets series title/type.
  const latest = versions[0]!;
  return ReadScienceBundleSeriesResponseSchema.parse({
    organizationId: auth.organizationId,
    workspaceId: auth.workspaceId,
    viewerId: auth.viewerId,
    employeeInstanceId: auth.employeeInstanceId,
    canWrite: auth.writable,
    seriesId: latest.seriesId,
    manifestType: latest.manifestType,
    title: latest.title,
    versions,
  });
}

/**
 * Append a normalized ScienceAnnotationAnchor into existing `allrice_artifact_feedback`.
 * Short write transaction with checksum guard and targetless ON CONFLICT DO NOTHING
 * + same-transaction read-back verification (D4.5). Zero deliverable mutation.
 */
export async function addScienceBundleAnnotation(
  context: RequestContext,
  employeeInstanceInput: string,
  versionIdInput: string,
  rawInput: unknown,
  database: Db = getDatabase(),
): Promise<AddScienceBundleAnnotationResponse> {
  const employeeInstanceId = UuidSchema.parse(
    employeeInstanceInput,
  ).toLowerCase();
  const versionId = UuidSchema.parse(versionIdInput).toLowerCase();
  const input = AddScienceBundleAnnotationInputSchema.parse(rawInput);
  const annotationId = input.annotationId ?? randomUUID().toLowerCase();

  return database.begin(async (tx) => {
    await tx`set local lock_timeout = '500ms'`;
    await tx`set local statement_timeout = '2000ms'`;

    // Locks 1..4: canonical principal + pack + employee + opt-out binding locks.
    const auth = await lockWriteBoardAuthority(
      tx,
      context,
      input.workspaceId,
      employeeInstanceId,
    );

    // Lock 5: target deliverable version (FOR UPDATE) + ownership + checksum check.
    const [target] = await tx<
      {
        version_id: string;
        series_id: string;
        object_checksum: string;
        object_id: string;
        media_type: string;
        provenance: unknown;
        receipt_manifest_type: string | null;
      }[]
    >`
      select
        d.id as version_id,
        d.series_id,
        o.checksum as object_checksum,
        o.id as object_id,
        o.media_type,
        a.provenance,
        r.manifest_type as receipt_manifest_type
      from allrice_deliverable_versions d
      join allrice_chat_sessions cs
        on cs.id = d.session_id
        and cs.organization_id = d.organization_id
        and cs.workspace_id = d.workspace_id
        and cs.owner_id = d.owner_id
        and coalesce(cs.employee_instance_id, cs.employee_assignment_id) = ${employeeInstanceId}
        and cs.archived_at is null
      join allrice_storage_objects o
        on o.id = d.object_id
        and o.organization_id = d.organization_id
        and o.workspace_id = d.workspace_id
        and o.state = 'ready'
        and o.deleted_at is null
        and (o.retention_until is null or o.retention_until > clock_timestamp())
      left join allrice_workbench_artifacts a
        on a.version_id = d.id
        and a.organization_id = d.organization_id
        and a.workspace_id = d.workspace_id
      left join lateral (
        select r0.id, r0.manifest_type
        from allrice_science_delivery_receipts r0
        where r0.organization_id = d.organization_id
          and r0.workspace_id = d.workspace_id
          and r0.deliverable_version_id = d.id
              and r0.owner_id = d.owner_id and r0.thread_id = d.session_id
              and r0.candidate_digest = o.checksum
        order by r0.created_at desc, r0.id desc
        limit 1
      ) r on true
      where d.id = ${versionId}
        and d.organization_id = ${auth.organizationId}
        and d.workspace_id = ${auth.workspaceId}
        and d.owner_id = ${auth.viewerId}
        and ${scienceVisualCondition(tx)}
      for update of d`;

    if (!target) throw new ScienceReviewBoardError('bundle_not_found');
    const manifestType = resolveManifestType(
      target.receipt_manifest_type,
      target.provenance,
    );
    if (!manifestType) throw new ScienceReviewBoardError('bundle_not_found');
    if (input.anchor.kind === 'axis_range' || input.anchor.kind === 'peak') {
      const preview = parseBundlePreview(
        target.provenance,
        target.object_id,
        target.media_type,
      );
      if (!hasScienceCurves(manifestType, preview))
        throw new ScienceReviewBoardError('invalid_annotation_state');
    }

    if (target.object_checksum !== input.checksum) {
      throw new ScienceReviewBoardError('checksum_mismatch');
    }

    const [countRow] = await tx<{ total: string }[]>`
      select count(*)::text as total
      from allrice_artifact_feedback
      where organization_id = ${auth.organizationId}
        and workspace_id = ${auth.workspaceId}
        and artifact_id = ${versionId}
        and actor_id = ${auth.viewerId}`;
    if (Number(countRow?.total ?? 0) >= MAX_ANNOTATIONS_PER_VERSION) {
      // Allow scoped idempotent replay even if at cap; reject brand-new rows without foreign UUID probing.
      const [existingAtCap] = await tx<FeedbackRow[]>`
        select
          id, organization_id, workspace_id, actor_id, artifact_id, checksum,
          revision, comments, state, result_artifact_id, resolution,
          created_at, submitted_at, updated_at
        from allrice_artifact_feedback
        where id = ${annotationId}
          and organization_id = ${auth.organizationId}
          and workspace_id = ${auth.workspaceId}
          and actor_id = ${auth.viewerId}
          and artifact_id = ${versionId}`;
      if (!existingAtCap) {
        throw new ScienceReviewBoardError('annotation_limit');
      }
    }

    const nowIso = new Date().toISOString();
    const commentEntry = ScienceStoredCommentSchema.parse({
      kind: 'science_annotation_v1',
      id: annotationId,
      anchor: input.anchor,
      body: input.body,
      ...(input.axisLabel ? { axisLabel: input.axisLabel } : {}),
      createdAt: nowIso,
    });

    // Lock 6 / D4.5: targetless ON CONFLICT DO NOTHING + same-tx read-back check.
    const [inserted] = await tx<FeedbackRow[]>`
      insert into allrice_artifact_feedback (
        id,
        organization_id,
        workspace_id,
        actor_id,
        artifact_id,
        checksum,
        revision,
        comments,
        state,
        submitted_at
      )
      values (
        ${annotationId},
        ${auth.organizationId},
        ${auth.workspaceId},
        ${auth.viewerId},
        ${versionId},
        ${input.checksum},
        1,
        ${tx.json([commentEntry])},
        'submitted',
        clock_timestamp()
      )
      on conflict do nothing
      returning
        id, organization_id, workspace_id, actor_id, artifact_id, checksum,
        revision, comments, state, result_artifact_id, resolution,
        created_at, submitted_at, updated_at`;

    let saved: FeedbackRow;
    let idempotentReplay = false;
    if (inserted) {
      saved = inserted;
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
          ${auth.organizationId},
          ${auth.workspaceId},
          ${auth.viewerId},
          'science.annotation.created',
          'artifact_feedback',
          ${annotationId},
          'recorded',
          'science_review_board_annotation',
          ${context.requestId},
          ${tx.json({
            seriesId: target.series_id.toLowerCase(),
            versionId,
            anchorKind: input.anchor.kind,
            checksum: input.checksum,
          })}
        )`;
    } else {
      const [existing] = await tx<FeedbackRow[]>`
        select
          id, organization_id, workspace_id, actor_id, artifact_id, checksum,
          revision, comments, state, result_artifact_id, resolution,
          created_at, submitted_at, updated_at
        from allrice_artifact_feedback
        where id = ${annotationId}`;
      if (!existing) throw new ScienceReviewBoardError('annotation_conflict');
      const existingParsed = parseFeedbackRow(existing);
      if (
        !existingParsed ||
        existing.organization_id.toLowerCase() !== auth.organizationId ||
        existing.workspace_id.toLowerCase() !== auth.workspaceId ||
        existing.actor_id.toLowerCase() !== auth.viewerId ||
        existing.artifact_id.toLowerCase() !== versionId ||
        existing.checksum !== input.checksum ||
        existingParsed.body !== input.body ||
        (existingParsed.axisLabel ?? undefined) !== input.axisLabel ||
        canonicalJson(existingParsed.anchor) !== canonicalJson(input.anchor)
      ) {
        throw new ScienceReviewBoardError('annotation_conflict');
      }
      saved = existing;
      idempotentReplay = true;
    }

    const parsed = parseFeedbackRow(saved);
    if (!parsed) throw new ScienceReviewBoardError('annotation_conflict');

    return AddScienceBundleAnnotationResponseSchema.parse({
      organizationId: auth.organizationId,
      workspaceId: auth.workspaceId,
      viewerId: auth.viewerId,
      employeeInstanceId: auth.employeeInstanceId,
      seriesId: target.series_id.toLowerCase(),
      annotation: parsed,
      idempotentReplay,
    });
  });
}

/**
 * Mark a submitted science bundle annotation as `addressed` after reviewer
 * visual confirmation of a newer immutable version in the same series.
 */
export async function markScienceBundleAnnotationAddressed(
  context: RequestContext,
  employeeInstanceInput: string,
  versionIdInput: string,
  rawInput: unknown,
  database: Db = getDatabase(),
): Promise<MarkScienceAnnotationAddressedResponse> {
  const employeeInstanceId = UuidSchema.parse(
    employeeInstanceInput,
  ).toLowerCase();
  const versionId = UuidSchema.parse(versionIdInput).toLowerCase();
  const input = MarkScienceAnnotationAddressedInputSchema.parse(rawInput);

  if (input.resultVersionId === versionId) {
    throw new ScienceReviewBoardError('invalid_annotation_state');
  }

  return database.begin(async (tx) => {
    await tx`set local lock_timeout = '500ms'`;
    await tx`set local statement_timeout = '2000ms'`;

    // Locks 1..4: canonical principal + pack + employee + opt-out binding locks.
    const auth = await lockWriteBoardAuthority(
      tx,
      context,
      input.workspaceId,
      employeeInstanceId,
    );

    // Lock 5: lock both source and result deliverable versions in a single sorted statement (D4.1).
    const sortedVersionIds = [versionId, input.resultVersionId].sort();
    const versionRows = await tx<
      {
        version_id: string;
        series_id: string;
        version: number;
      }[]
    >`
      select
        d.id as version_id,
        d.series_id,
        d.version
      from unnest(${sortedVersionIds}::uuid[]) as req(id)
      join allrice_deliverable_versions d on d.id = req.id
      join allrice_chat_sessions cs
        on cs.id = d.session_id
        and cs.organization_id = d.organization_id
        and cs.workspace_id = d.workspace_id
        and cs.owner_id = d.owner_id
        and coalesce(cs.employee_instance_id, cs.employee_assignment_id) = ${employeeInstanceId}
        and cs.archived_at is null
      join allrice_storage_objects o
        on o.id = d.object_id
        and o.organization_id = d.organization_id
        and o.workspace_id = d.workspace_id
        and o.state = 'ready'
        and o.deleted_at is null
        and (o.retention_until is null or o.retention_until > clock_timestamp())
      left join allrice_workbench_artifacts a
        on a.version_id = d.id
        and a.organization_id = d.organization_id
        and a.workspace_id = d.workspace_id
      left join lateral (
        select r0.id, r0.manifest_type
        from allrice_science_delivery_receipts r0
        where r0.organization_id = d.organization_id
          and r0.workspace_id = d.workspace_id
          and r0.deliverable_version_id = d.id
              and r0.owner_id = d.owner_id and r0.thread_id = d.session_id
              and r0.candidate_digest = o.checksum
        order by r0.created_at desc, r0.id desc
        limit 1
      ) r on true
      where d.organization_id = ${auth.organizationId}
        and d.workspace_id = ${auth.workspaceId}
        and d.owner_id = ${auth.viewerId}
        and ${scienceVisualCondition(tx)}
      order by d.id
      for share of d`;

    const sourceVersion = versionRows.find(
      (row) => row.version_id.toLowerCase() === versionId,
    );
    const resultVersion = versionRows.find(
      (row) => row.version_id.toLowerCase() === input.resultVersionId,
    );
    if (!sourceVersion || !resultVersion) {
      throw new ScienceReviewBoardError('bundle_not_found');
    }
    if (
      sourceVersion.series_id.toLowerCase() !==
        resultVersion.series_id.toLowerCase() ||
      resultVersion.version <= sourceVersion.version
    ) {
      throw new ScienceReviewBoardError('invalid_annotation_state');
    }

    // Lock 6: lock target annotation row (FOR UPDATE).
    const [existing] = await tx<FeedbackRow[]>`
      select
        id, organization_id, workspace_id, actor_id, artifact_id, checksum,
        revision, comments, state, result_artifact_id, resolution,
        created_at, submitted_at, updated_at
      from allrice_artifact_feedback
      where id = ${input.annotationId}
        and organization_id = ${auth.organizationId}
        and workspace_id = ${auth.workspaceId}
        and actor_id = ${auth.viewerId}
        and artifact_id = ${versionId}
      for update`;

    if (!existing) {
      throw new ScienceReviewBoardError('annotation_not_found');
    }

    if (existing.state === 'addressed') {
      if (
        existing.result_artifact_id?.toLowerCase() === input.resultVersionId &&
        existing.resolution === input.resolution
      ) {
        const parsed = parseFeedbackRow(existing);
        if (!parsed) throw new ScienceReviewBoardError('annotation_conflict');
        return MarkScienceAnnotationAddressedResponseSchema.parse({
          organizationId: auth.organizationId,
          workspaceId: auth.workspaceId,
          viewerId: auth.viewerId,
          employeeInstanceId: auth.employeeInstanceId,
          seriesId: sourceVersion.series_id.toLowerCase(),
          annotation: parsed,
        });
      }
      throw new ScienceReviewBoardError('annotation_conflict');
    }

    if (existing.state !== 'submitted') {
      throw new ScienceReviewBoardError('invalid_annotation_state');
    }

    const [updated] = await tx<FeedbackRow[]>`
      update allrice_artifact_feedback
      set
        state = 'addressed',
        result_artifact_id = ${input.resultVersionId},
        resolution = ${input.resolution},
        updated_at = clock_timestamp()
      where id = ${existing.id}
        and state = 'submitted'
      returning
        id, organization_id, workspace_id, actor_id, artifact_id, checksum,
        revision, comments, state, result_artifact_id, resolution,
        created_at, submitted_at, updated_at`;

    if (!updated) {
      throw new ScienceReviewBoardError('annotation_conflict');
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
        ${auth.organizationId},
        ${auth.workspaceId},
        ${auth.viewerId},
        'science.annotation.addressed',
        'artifact_feedback',
        ${existing.id},
        'recorded',
        'reviewer_confirmed_revision',
        ${context.requestId},
        ${tx.json({
          seriesId: sourceVersion.series_id.toLowerCase(),
          sourceVersionId: versionId,
          resultVersionId: input.resultVersionId,
        })}
      )`;

    const parsed = parseFeedbackRow(updated);
    if (!parsed) throw new ScienceReviewBoardError('annotation_conflict');

    return MarkScienceAnnotationAddressedResponseSchema.parse({
      organizationId: auth.organizationId,
      workspaceId: auth.workspaceId,
      viewerId: auth.viewerId,
      employeeInstanceId: auth.employeeInstanceId,
      seriesId: sourceVersion.series_id.toLowerCase(),
      annotation: parsed,
    });
  });
}

/**
 * Verify live member authority + readable feedback anchors and build a signed
 * structured coordinate revision prompt payload for Option A composer draft insertion.
 * Strictly read-only (0 deliverable mutations, 0 auto-send, <= 3 SQL queries).
 */
export async function createScienceRevisionDraft(
  context: RequestContext,
  employeeInstanceInput: string,
  versionIdInput: string,
  rawInput: unknown,
  database: Db = getDatabase(),
): Promise<CreateScienceRevisionDraftResponse> {
  const employeeInstanceId = UuidSchema.parse(
    employeeInstanceInput,
  ).toLowerCase();
  const versionId = UuidSchema.parse(versionIdInput).toLowerCase();
  const input = CreateScienceRevisionDraftInputSchema.parse(rawInput);
  const uniqueIds = [...new Set(input.annotationIds)];

  const { auth, versionRow, annotations } = await database.begin(
    'isolation level repeatable read read only',
    async (tx) => {
      // SQL 1: Live member authority + writable check + pack enablement.
      const auth = await requireReadBoardAuthority(
        tx,
        context,
        input.workspaceId,
        employeeInstanceId,
      );
      if (!auth.writable) throw new DataAccessError('authorization_denied');

      // SQL 2: Target bundle version verification.
      const [versionRow] = await tx<
        {
          version_id: string;
          series_id: string;
          version: number;
          next_version: number;
          is_superseded: boolean;
          file_name: string;
          object_checksum: string;
          provenance: unknown;
          receipt_manifest_type: string | null;
          env_lock: unknown;
        }[]
      >`
        select
          d.id as version_id,
          d.series_id,
          d.version,
          (select max(v.version) + 1 from allrice_deliverable_versions v
            where v.series_id = d.series_id) as next_version,
          ${newerScienceVisualVersionExists(tx, versionId)} as is_superseded,
          d.file_name,
          o.checksum as object_checksum,
          a.provenance,
          r.manifest_type as receipt_manifest_type,
          r.env_lock
        from allrice_deliverable_versions d
        join allrice_chat_sessions cs
          on cs.id = d.session_id
          and cs.organization_id = d.organization_id
          and cs.workspace_id = d.workspace_id
          and cs.owner_id = d.owner_id
          and coalesce(cs.employee_instance_id, cs.employee_assignment_id) = ${employeeInstanceId}
          and cs.archived_at is null
        join allrice_storage_objects o
          on o.id = d.object_id
          and o.organization_id = d.organization_id
          and o.workspace_id = d.workspace_id
          and o.state = 'ready'
          and o.deleted_at is null
          and (o.retention_until is null or o.retention_until > clock_timestamp())
        left join allrice_workbench_artifacts a
          on a.version_id = d.id
          and a.organization_id = d.organization_id
          and a.workspace_id = d.workspace_id
        left join lateral (
          select
            r0.id,
            r0.run_id,
            r0.request_id,
            r0.pack_version,
            r0.manifest_type,
            r0.candidate_digest,
            r0.input_tree_digest,
            r0.output_tree_digest,
            r0.draft_object_id,
            r0.citation_verdict,
            r0.citation_summary,
            r0.env_lock,
            r0.created_at,
            r0.organization_id,
            r0.workspace_id
          from allrice_science_delivery_receipts r0
          where r0.organization_id = d.organization_id
            and r0.workspace_id = d.workspace_id
            and r0.deliverable_version_id = d.id
              and r0.owner_id = d.owner_id and r0.thread_id = d.session_id
              and r0.candidate_digest = o.checksum
          order by r0.created_at desc, r0.id desc
          limit 1
        ) r on true
        where d.id = ${versionId}
          and d.organization_id = ${auth.organizationId}
          and d.workspace_id = ${auth.workspaceId}
          and d.owner_id = ${auth.viewerId}
          and ${scienceVisualCondition(tx)}
        limit 1`;

      if (!versionRow) throw new ScienceReviewBoardError('bundle_not_found');
      if (versionRow.is_superseded)
        throw new ScienceReviewBoardError('invalid_annotation_state');

      // SQL 3: Verify all requested annotation IDs exist and belong to this version & actor.
      const feedbackRows = await tx<FeedbackRow[]>`
        select
          id, organization_id, workspace_id, actor_id, artifact_id, checksum,
          revision, comments, state, result_artifact_id, resolution,
          created_at, submitted_at, updated_at
        from allrice_artifact_feedback
        where organization_id = ${auth.organizationId}
          and workspace_id = ${auth.workspaceId}
          and actor_id = ${auth.viewerId}
          and artifact_id = ${versionId}
          and id = any(${uniqueIds}::uuid[])
        order by created_at asc, id asc`;

      const parsed = feedbackRows
        .map(parseFeedbackRow)
        .filter((item): item is ScienceBundleAnnotation => item !== null);
      if (parsed.length !== uniqueIds.length) {
        throw new ScienceReviewBoardError('annotation_not_found');
      }

      return { auth, versionRow, annotations: parsed };
    },
  );

  const manifestType = resolveManifestType(
    versionRow.receipt_manifest_type,
    versionRow.provenance,
  );
  if (!manifestType) throw new ScienceReviewBoardError('bundle_not_found');

  const seriesId = versionRow.series_id.toLowerCase();
  const title = resolveBundleTitle(
    versionRow.provenance,
    versionRow.env_lock,
    versionRow.file_name,
  );
  const targetVersion = versionRow.next_version;
  const orderedIds = annotations.map((a) => a.id);

  const lines: string[] = [
    `请基于不可变版本 v${versionRow.version}（${title}，checksum=${versionRow.object_checksum.slice(0, 19)}…）按以下精确坐标批注修订，生成新版本 v${targetVersion}。`,
    `保留 v${versionRow.version} 原文件。将使用新文件名的新版图谱 PNG 与同目录的 manifest.json 一起作为顶层文件用一次 present 交付，这一批只包含这两个文件。`,
    '请将 ZIP、Word、CSV 和报告另批交付。ZIP 包不能替代图谱主件。',
    '将以下字段写入清单顶层，replacesFeedbackIds 中每个批注 ID 都要使用完整的 36 位 UUID。',
    JSON.stringify({
      type: manifestType,
      seriesId,
      parentVersionId: versionId,
      replacesFeedbackIds: orderedIds,
    }),
  ];

  annotations.forEach((annot, index) => {
    const coord = formatAnchorForPrompt(annot.anchor);
    const axisPart = annot.axisLabel ? ` · 物理区间: ${annot.axisLabel}` : '';
    lines.push(
      `${index + 1}. [批注 ${annot.id}] ${coord}${axisPart}：${annot.body}`,
    );
  });

  if (input.extraNote) {
    lines.push(`补充说明：${input.extraNote}`);
  }

  const draftText = lines.join('\n');
  const referenceMetadata = {
    packId: MATERIALS_SCIENCE_PACK_ID,
    seriesId,
    sourceVersionId: versionId,
    sourceVersion: versionRow.version,
    checksum: versionRow.object_checksum,
    manifestType,
    annotationIds: orderedIds,
  } as const;

  const draftDigest = `sha256:${sha256Hex(
    canonicalJson({
      organizationId: auth.organizationId,
      workspaceId: auth.workspaceId,
      viewerId: auth.viewerId,
      employeeInstanceId: auth.employeeInstanceId,
      referenceMetadata,
      draftText,
    }),
  )}`;

  return CreateScienceRevisionDraftResponseSchema.parse({
    organizationId: auth.organizationId,
    workspaceId: auth.workspaceId,
    viewerId: auth.viewerId,
    employeeInstanceId: auth.employeeInstanceId,
    seriesId,
    sourceVersionId: versionId,
    sourceVersion: versionRow.version,
    targetVersion,
    manifestType,
    checksum: versionRow.object_checksum,
    annotationIds: orderedIds,
    draftDigest,
    draftText,
    referenceMetadata,
  });
}
