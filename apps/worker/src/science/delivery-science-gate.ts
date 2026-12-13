import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import {
  ScienceManifestTypeSchema,
  type ScienceManifestType,
} from '@allrice/contracts';
import {
  readEmployeeMaterialsSciencePackState,
  type CapturedDEntryDeliveryFile,
  type DEntryNativeRunCandidate,
  type DEntryNativeRunJournalOwner,
  type getDatabase,
  type ScienceGateEvaluation,
} from '@allrice/database';
import { FileArchiveError, readFileArchive } from '@allrice/file-archives';
import {
  createCitationL1Verifier,
  normalizeDoi,
  type CitationL1Verifier,
  type CitationVerificationInput,
} from './citation-l1-verifier.js';

const MAX_ENV_LOCK_JSON_BYTES = 16_384;
const MAX_TEXT_SCAN_BYTES = 2 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 64;
const SHA256_DIGEST = /^sha256:[a-f0-9]{64}$/;
const SECRET_KEY_PATTERN =
  /(?:api[_-]?key|secret|token|password|passwd|auth|credential)/i;

// Technical DOI identifier extraction for structured reports/manifests only (R6).
// Allow balanced parentheses inside DOIs (e.g. Wiley SICI DOIs); normalizeDoi trims
// unmatched trailing ')' from Markdown links `[text](https://doi.org/...)`.
const REPORT_DOI_URL_PATTERN =
  /https?:\/\/(?:dx\.)?doi\.org\/(10\.\d{4,9}\/[^\s\]}>,"'`*~\u3000-\u303f\uff00-\uffef]+)/gi;
const REPORT_DOI_PREFIX_PATTERN =
  /\bdoi:\s*(10\.\d{4,9}\/[^\s\]}>,"'`*~\u3000-\u303f\uff00-\uffef]+)/gi;
const STRUCTURAL_DOI_STRING =
  /^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)?10\.\d{4,9}\//i;
const DEDICATED_CITATION_JSON_FILES = new Set([
  'citations.json',
  'references.json',
  'bibliography.json',
]);

const sha256 = (input: string | Uint8Array) =>
  createHash('sha256').update(input).digest('hex');

export type DeliveryScienceGateMetricEvent =
  | {
      readonly name: 'science.citation_l1.verdict';
      readonly organizationId: string;
      readonly workspaceId: string;
      readonly runId: string;
      readonly manifestType: ScienceManifestType;
      readonly verdict: ScienceGateEvaluation['verdict'];
      readonly totalCitations: number;
      readonly verifiedCount: number;
      readonly warnCount: number;
      readonly blockedCount: number;
      readonly retractedCount: number;
      readonly fabricatedCount: number;
      readonly cacheHits: number;
      readonly elapsedMs: number;
      readonly providerSkipped?: Record<string, string>;
    }
  | {
      readonly name:
        | 'science.citation_l1.upstream_429'
        | 'science.citation_l1.local_limiter_rejected';
      readonly organizationId: string;
      readonly workspaceId: string;
      readonly runId: string;
      readonly sources: readonly string[];
      readonly count: number;
    };

export interface DeliveryScienceGateOptions {
  readonly verifier?: CitationL1Verifier;
  readonly onMetric?: (event: DeliveryScienceGateMetricEvent) => void;
  readonly readPackState?: typeof readEmployeeMaterialsSciencePackState;
}

export type DeliveryScienceGateEvaluator = (input: {
  candidate: DEntryNativeRunCandidate;
  scope: DEntryNativeRunJournalOwner;
  files: readonly CapturedDEntryDeliveryFile[];
  sql: ReturnType<typeof getDatabase>;
  signal: AbortSignal;
}) => Promise<ScienceGateEvaluation | null>;

function defaultEmitGateMetric(event: DeliveryScienceGateMetricEvent): void {
  console.info(`[${event.name}]`, event);
}

function sanitizeEnvLockValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated]';
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number' ||
    typeof value === 'string'
  ) {
    return typeof value === 'string' ? value.slice(0, 500) : value;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 64)
      .map((item) => sanitizeEnvLockValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(
      value as Record<string, unknown>,
    )) {
      if (SECRET_KEY_PATTERN.test(key)) continue;
      out[key.slice(0, 120)] = sanitizeEnvLockValue(entry, depth + 1);
    }
    return out;
  }
  return undefined;
}

function sanitizeEnvLockObject(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const cleaned = sanitizeEnvLockValue(raw) as Record<string, unknown>;
  const serialized = JSON.stringify(cleaned);
  if (Buffer.byteLength(serialized, 'utf8') <= MAX_ENV_LOCK_JSON_BYTES) {
    return cleaned;
  }
  return { truncated: true, digest: `sha256:${sha256(serialized)}` };
}

function parseJsonSafe(bytes: Uint8Array): unknown {
  if (bytes.byteLength > MAX_TEXT_SCAN_BYTES) return null;
  try {
    return JSON.parse(Buffer.from(bytes).toString('utf8')) as unknown;
  } catch {
    return null;
  }
}

function parseYear(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isInteger(raw)) {
    return raw >= 1600 && raw <= 2200 ? raw : undefined;
  }
  if (typeof raw === 'string') {
    const match = /\b(1[6-9]\d{2}|2[0-2]\d{2})\b/.exec(raw);
    if (match) return Number(match[1]);
  }
  return undefined;
}

function parseFirstAuthor(record: Record<string, unknown>): string | undefined {
  if (typeof record.firstAuthor === 'string' && record.firstAuthor.trim()) {
    return record.firstAuthor.trim().slice(0, 200);
  }
  if (typeof record.author === 'string' && record.author.trim()) {
    const first = record.author.split(/\s+and\s+|;/i)[0]?.trim();
    return first ? first.slice(0, 200) : undefined;
  }
  if (Array.isArray(record.authors) && record.authors.length > 0) {
    const first = record.authors[0];
    if (typeof first === 'string' && first.trim())
      return first.trim().slice(0, 200);
    if (first && typeof first === 'object') {
      const a = first as Record<string, unknown>;
      const name =
        typeof a.name === 'string'
          ? a.name
          : typeof a.family === 'string'
            ? a.family
            : undefined;
      if (name?.trim()) return name.trim().slice(0, 200);
    }
  }
  return undefined;
}

function extractStructuredCitationsFromJson(
  data: unknown,
  sourceFile: string,
  options: { allowRootArray: boolean },
): CitationVerificationInput[] {
  if (!data || typeof data !== 'object') return [];
  let list: unknown[];
  if (Array.isArray(data)) {
    if (!options.allowRootArray) return [];
    list = data;
  } else {
    const obj = data as Record<string, unknown>;
    const candidate = obj.citations ?? obj.references ?? obj.bibliography;
    if (!Array.isArray(candidate)) return [];
    list = candidate;
  }

  const extracted: CitationVerificationInput[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed && STRUCTURAL_DOI_STRING.test(trimmed)) {
        extracted.push({
          id: `${sourceFile}#${i + 1}`,
          doi: trimmed,
          sourceFile,
        });
      }
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawDoi =
      typeof rec.doi === 'string'
        ? rec.doi
        : typeof rec.DOI === 'string'
          ? rec.DOI
          : undefined;
    if (!rawDoi || !rawDoi.trim()) continue;
    const id =
      typeof rec.id === 'string' && rec.id.trim()
        ? rec.id.trim()
        : typeof rec.key === 'string' && rec.key.trim()
          ? rec.key.trim()
          : `${sourceFile}#${i + 1}`;
    const title =
      typeof rec.title === 'string' && rec.title.trim()
        ? rec.title.trim().slice(0, 500)
        : undefined;
    const firstAuthor = parseFirstAuthor(rec);
    const year = parseYear(rec.year ?? rec.publishedYear);
    extracted.push({
      id,
      doi: rawDoi.trim(),
      ...(title ? { title } : {}),
      ...(firstAuthor ? { firstAuthor } : {}),
      ...(year !== undefined ? { year } : {}),
      sourceFile,
    });
  }
  return extracted;
}

function readBibtexValue(
  text: string,
  start: number,
): { value: string; nextIndex: number } {
  let i = start;
  while (i < text.length && /\s/.test(text[i]!)) i += 1;
  if (i >= text.length) return { value: '', nextIndex: i };
  const opener = text[i]!;
  if (opener === '{') {
    let depth = 0;
    let out = '';
    for (; i < text.length; i += 1) {
      const ch = text[i]!;
      if (ch === '{') {
        depth += 1;
        if (depth > 1) out += ch;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return { value: out.trim(), nextIndex: i + 1 };
        out += ch;
      } else {
        out += ch;
      }
    }
    return { value: out.trim(), nextIndex: i };
  }
  if (opener === '"') {
    i += 1;
    let out = '';
    for (; i < text.length; i += 1) {
      const ch = text[i]!;
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1]!;
        i += 1;
      } else if (ch === '"') {
        return { value: out.trim(), nextIndex: i + 1 };
      } else {
        out += ch;
      }
    }
    return { value: out.trim(), nextIndex: i };
  }
  let out = '';
  while (i < text.length && !/[,}\r\n]/.test(text[i]!)) {
    out += text[i]!;
    i += 1;
  }
  return { value: out.trim(), nextIndex: i };
}

/** Deterministic BibTeX parser extracting DOI, title, first author, and year. */
export function parseBibtexCitations(
  content: string,
  sourceFile = 'references.bib',
): CitationVerificationInput[] {
  const results: CitationVerificationInput[] = [];
  const entryHeader = /@[a-zA-Z]+\s*\{\s*([^,\s]+)\s*,/g;
  let match: RegExpExecArray | null;
  while ((match = entryHeader.exec(content)) !== null) {
    const key = match[1]!.trim();
    let idx = match.index + match[0].length;
    let depth = 1;
    const bodyStart = idx;
    while (idx < content.length && depth > 0) {
      const ch = content[idx]!;
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      idx += 1;
    }
    const body = content.slice(bodyStart, Math.max(bodyStart, idx - 1));
    const fields: Record<string, string> = {};
    let pos = 0;
    while (pos < body.length) {
      while (pos < body.length && /[\s,]/.test(body[pos]!)) pos += 1;
      const nameStart = pos;
      while (pos < body.length && /[a-zA-Z0-9_-]/.test(body[pos]!)) pos += 1;
      const fieldName = body.slice(nameStart, pos).toLowerCase();
      while (pos < body.length && /\s/.test(body[pos]!)) pos += 1;
      if (!fieldName || body[pos] !== '=') {
        while (pos < body.length && body[pos] !== ',') pos += 1;
        pos += 1;
        continue;
      }
      pos += 1;
      const { value, nextIndex } = readBibtexValue(body, pos);
      fields[fieldName] = value
        .replace(/[{}]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      pos = nextIndex;
    }

    if (!fields.doi) continue;
    const firstAuthor = fields.author
      ? fields.author
          .split(/\s+and\s+/i)[0]
          ?.trim()
          .slice(0, 200)
      : undefined;
    const year = parseYear(fields.year);
    results.push({
      id: key.slice(0, 120),
      doi: fields.doi,
      ...(fields.title ? { title: fields.title.slice(0, 500) } : {}),
      ...(firstAuthor ? { firstAuthor } : {}),
      ...(year !== undefined ? { year } : {}),
      sourceFile,
    });
  }
  return results;
}

function extractReportTextDois(
  text: string,
  sourceFile: string,
): CitationVerificationInput[] {
  const results: CitationVerificationInput[] = [];
  const seen = new Set<string>();
  for (const pattern of [REPORT_DOI_URL_PATTERN, REPORT_DOI_PREFIX_PATTERN]) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const candidate = match[0];
      if (!candidate) continue;
      const parsed = normalizeDoi(candidate);
      if (!parsed.valid || seen.has(parsed.doi)) continue;
      seen.add(parsed.doi);
      results.push({
        id: `${sourceFile}:doi:${results.length + 1}`,
        doi: parsed.doi,
        sourceFile,
      });
    }
  }
  return results;
}

function mergeDeduplicatedCitations(
  structured: readonly CitationVerificationInput[],
  fallbackText: readonly CitationVerificationInput[],
): CitationVerificationInput[] {
  const merged: CitationVerificationInput[] = [];
  const structuredDois = new Set<string>();
  const seenStructuredKeys = new Set<string>();

  for (const item of structured) {
    const norm = normalizeDoi(item.doi);
    const canonicalDoi = norm.valid ? norm.doi : item.doi.trim().toLowerCase();
    const dedupKey = JSON.stringify([
      canonicalDoi,
      item.title ?? '',
      item.firstAuthor ?? '',
      item.year ?? '',
    ]);
    if (seenStructuredKeys.has(dedupKey)) continue;
    seenStructuredKeys.add(dedupKey);
    if (norm.valid) structuredDois.add(norm.doi);
    merged.push(item);
  }

  for (const item of fallbackText) {
    const norm = normalizeDoi(item.doi);
    if (norm.valid && structuredDois.has(norm.doi)) continue;
    const key = norm.valid ? norm.doi : item.doi.trim().toLowerCase();
    if (structuredDois.has(key)) continue;
    structuredDois.add(key);
    merged.push(item);
  }

  return merged;
}

interface ExtractedDeliveryArtifacts {
  readonly manifestType: ScienceManifestType;
  readonly inputTreeDigest: string;
  readonly outputTreeDigest: string;
  readonly envLock: Record<string, unknown>;
  readonly citations: readonly CitationVerificationInput[];
  readonly archiveWarnings: readonly {
    readonly path: string;
    readonly code: string;
  }[];
}

function normalizedArchivePath(entryPath: string): string {
  return entryPath.replace(/^\/+/, '').toLowerCase();
}

export async function extractScienceDeliveryArtifacts(
  files: readonly CapturedDEntryDeliveryFile[],
  signal: AbortSignal,
): Promise<ExtractedDeliveryArtifacts> {
  let manifestType: ScienceManifestType = 'research-report-delivery';
  let declaredInputDigest: string | undefined;
  let envLock: Record<string, unknown> = {};
  const structuredCitations: CitationVerificationInput[] = [];
  const fallbackTextCitations: CitationVerificationInput[] = [];
  const archiveWarnings: { path: string; code: string }[] = [];
  const inputHashes: [string, string][] = [];
  const outputHashes: [string, string][] = [];

  for (const file of files) {
    signal.throwIfAborted();
    outputHashes.push([file.path, file.object.checksum]);
    const base = posix.basename(file.path).toLowerCase();
    const ext = posix.extname(file.path).toLowerCase();

    if (ext === '.zip') {
      let members: Awaited<ReturnType<typeof readFileArchive>>;
      try {
        members = await readFileArchive(file.bytes, {
          signal,
          maximumFiles: MAX_ZIP_ENTRIES,
        });
      } catch (error) {
        if (error instanceof FileArchiveError) {
          archiveWarnings.push({ path: file.path, code: error.code });
          continue;
        }
        throw error;
      }
      for (const member of members) {
        signal.throwIfAborted();
        const rel = normalizedArchivePath(member.path);
        const memberHash = `sha256:${sha256(member.bytes)}`;
        outputHashes.push([`${file.path}!${member.path}`, memberHash]);
        if (rel.startsWith('inputs/') || rel.includes('/inputs/')) {
          inputHashes.push([`${file.path}!${member.path}`, memberHash]);
        }

        const memberBase = posix.basename(rel);
        if (memberBase === 'manifest.json') {
          const parsed = parseJsonSafe(member.bytes);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const obj = parsed as Record<string, unknown>;
            const rawType = obj.type ?? obj.manifestType;
            const parsedType = ScienceManifestTypeSchema.safeParse(rawType);
            if (parsedType.success) manifestType = parsedType.data;
            if (
              typeof obj.inputTreeDigest === 'string' &&
              SHA256_DIGEST.test(obj.inputTreeDigest)
            ) {
              declaredInputDigest = obj.inputTreeDigest;
            }
            if (obj.envLock || obj.environment) {
              envLock = {
                ...envLock,
                ...sanitizeEnvLockObject(obj.envLock ?? obj.environment),
              };
            }
            structuredCitations.push(
              ...extractStructuredCitationsFromJson(parsed, member.path, {
                allowRootArray: false,
              }),
            );
          }
        } else if (
          rel.endsWith('environment/lock.json') ||
          memberBase === 'lock.json'
        ) {
          const parsed = parseJsonSafe(member.bytes);
          envLock = { ...envLock, ...sanitizeEnvLockObject(parsed) };
        } else if (DEDICATED_CITATION_JSON_FILES.has(memberBase)) {
          const parsed = parseJsonSafe(member.bytes);
          structuredCitations.push(
            ...extractStructuredCitationsFromJson(parsed, member.path, {
              allowRootArray: true,
            }),
          );
        } else if (memberBase.endsWith('.json')) {
          const parsed = parseJsonSafe(member.bytes);
          structuredCitations.push(
            ...extractStructuredCitationsFromJson(parsed, member.path, {
              allowRootArray: false,
            }),
          );
        } else if (memberBase.endsWith('.bib')) {
          if (member.bytes.byteLength <= MAX_TEXT_SCAN_BYTES) {
            structuredCitations.push(
              ...parseBibtexCitations(
                Buffer.from(member.bytes).toString('utf8'),
                member.path,
              ),
            );
          }
        } else if (
          (memberBase.endsWith('.md') ||
            memberBase.endsWith('.markdown') ||
            memberBase.endsWith('.txt')) &&
          member.bytes.byteLength <= MAX_TEXT_SCAN_BYTES
        ) {
          fallbackTextCitations.push(
            ...extractReportTextDois(
              Buffer.from(member.bytes).toString('utf8'),
              member.path,
            ),
          );
        }
      }
      continue;
    }

    if (ext === '.json') {
      const parsed = parseJsonSafe(file.bytes);
      if (
        base === 'manifest.json' &&
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed)
      ) {
        const obj = parsed as Record<string, unknown>;
        const parsedType = ScienceManifestTypeSchema.safeParse(
          obj.type ?? obj.manifestType,
        );
        if (parsedType.success) manifestType = parsedType.data;
        if (
          typeof obj.inputTreeDigest === 'string' &&
          SHA256_DIGEST.test(obj.inputTreeDigest)
        ) {
          declaredInputDigest = obj.inputTreeDigest;
        }
        if (obj.envLock || obj.environment) {
          envLock = {
            ...envLock,
            ...sanitizeEnvLockObject(obj.envLock ?? obj.environment),
          };
        }
        structuredCitations.push(
          ...extractStructuredCitationsFromJson(parsed, file.path, {
            allowRootArray: false,
          }),
        );
      } else if (base === 'lock.json') {
        envLock = { ...envLock, ...sanitizeEnvLockObject(parsed) };
      } else if (DEDICATED_CITATION_JSON_FILES.has(base)) {
        structuredCitations.push(
          ...extractStructuredCitationsFromJson(parsed, file.path, {
            allowRootArray: true,
          }),
        );
      } else {
        structuredCitations.push(
          ...extractStructuredCitationsFromJson(parsed, file.path, {
            allowRootArray: false,
          }),
        );
      }
      continue;
    }

    if (
      (ext === '.md' || ext === '.markdown' || ext === '.txt') &&
      file.bytes.byteLength <= MAX_TEXT_SCAN_BYTES
    ) {
      fallbackTextCitations.push(
        ...extractReportTextDois(file.bytes.toString('utf8'), file.path),
      );
    }
  }

  outputHashes.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  inputHashes.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const fallbackInputs: [string, number][] = files.map((file) => [
    file.path,
    file.object.sizeBytes,
  ]);
  fallbackInputs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const outputTreeDigest = `sha256:${sha256(JSON.stringify(outputHashes))}`;
  const inputTreeDigest =
    declaredInputDigest ??
    `sha256:${sha256(
      JSON.stringify(inputHashes.length > 0 ? inputHashes : fallbackInputs),
    )}`;

  return {
    manifestType,
    inputTreeDigest,
    outputTreeDigest,
    envLock,
    citations: mergeDeduplicatedCitations(
      structuredCitations,
      fallbackTextCitations,
    ),
    archiveWarnings,
  };
}

/**
 * Out-of-transaction pre-publication L1 delivery science gate.
 *
 * - Runs ONE fast read-only lookup to check whether `allrice.materials-science`
 *   is enabled for this org & employee. Returns `null` immediately when disabled
 *   (zero overhead on non-science orgs/employees).
 * - When enabled, unpacks candidate bundles safely, verifies citations via the
 *   host CitationL1Verifier strictly OUTSIDE any PG transaction (D3), and emits
 *   sanitized structured metrics.
 */
export function createDeliveryScienceGateEvaluator(
  options: DeliveryScienceGateOptions = {},
): DeliveryScienceGateEvaluator {
  const verifier = options.verifier ?? createCitationL1Verifier();
  const emitMetric = options.onMetric ?? defaultEmitGateMetric;
  const readPackState =
    options.readPackState ?? readEmployeeMaterialsSciencePackState;

  return async function evaluateDeliveryScienceGate({
    candidate,
    scope,
    files,
    sql,
    signal,
  }) {
    signal.throwIfAborted();
    const packState = await readPackState(
      {
        organizationId: candidate.organizationId,
        workspaceId: candidate.workspaceId,
        ownerId: candidate.ownerId,
        employeeInstanceId: scope.employeeInstanceId,
      },
      sql,
      false,
    );
    if (!packState.enabled) {
      return null;
    }

    const extracted = await extractScienceDeliveryArtifacts(files, signal);
    const verified = await verifier.verifyBatch(extracted.citations, signal);

    let finalVerdict = verified.verdict;
    let finalSummary = verified.summary;
    if (extracted.archiveWarnings.length > 0) {
      const extraEntries = [...verified.summary.entries];
      const extraWarningIds = new Set(verified.summary.warningIds);
      let verifiedCount = verified.summary.verifiedCount;
      let warnCount = verified.summary.warnCount;
      for (const archiveWarning of extracted.archiveWarnings) {
        const warnId =
          `warn:archive:${sha256(archiveWarning.path).slice(0, 16)}`.slice(
            0,
            120,
          );
        extraWarningIds.add(warnId);
        const archiveEntry = {
          id: warnId,
          doi: `archive:${posix.basename(archiveWarning.path)}`.slice(0, 256),
          status: 'warn_unverified' as const,
          reasons: [`archive_inspection_failed:${archiveWarning.code}`],
          sources: {
            crossref: 'skipped' as const,
            openalex: 'skipped' as const,
            semanticScholar: 'skipped' as const,
          },
          url: null,
          title: `ZIP archive could not be unpacked for citation inspection (${archiveWarning.code})`,
        };
        if (extraEntries.length < 200) {
          extraEntries.push(archiveEntry);
          warnCount += 1;
        } else {
          // Preserve all blocked entries and stay strictly within schema max(200)
          // by replacing the last verified entry (if any) so warnCount >= 1 and
          // totalCitations === verifiedCount + warnCount + blockedCount holds.
          let replaceIdx = -1;
          for (let i = extraEntries.length - 1; i >= 0; i -= 1) {
            if (extraEntries[i]!.status === 'verified') {
              replaceIdx = i;
              break;
            }
          }
          if (replaceIdx >= 0) {
            extraEntries[replaceIdx] = archiveEntry;
            verifiedCount -= 1;
            warnCount += 1;
          }
        }
      }
      finalSummary = {
        ...verified.summary,
        totalCitations: extraEntries.length,
        verifiedCount,
        warnCount,
        warningIds: [...extraWarningIds].sort().slice(0, 50),
        entries: extraEntries,
      };
      if (finalVerdict !== 'blocked') {
        finalVerdict = 'warn';
      }
    }

    if (verified.upstream429Count > 0) {
      emitMetric({
        name: 'science.citation_l1.upstream_429',
        organizationId: candidate.organizationId,
        workspaceId: candidate.workspaceId,
        runId: candidate.runId,
        sources: verified.upstream429Sources,
        count: verified.upstream429Count,
      });
    }
    if (verified.localLimiterRejectedCount > 0) {
      emitMetric({
        name: 'science.citation_l1.local_limiter_rejected',
        organizationId: candidate.organizationId,
        workspaceId: candidate.workspaceId,
        runId: candidate.runId,
        sources: verified.localLimiterRejectedSources,
        count: verified.localLimiterRejectedCount,
      });
    }
    emitMetric({
      name: 'science.citation_l1.verdict',
      organizationId: candidate.organizationId,
      workspaceId: candidate.workspaceId,
      runId: candidate.runId,
      manifestType: extracted.manifestType,
      verdict: finalVerdict,
      totalCitations: finalSummary.totalCitations,
      verifiedCount: finalSummary.verifiedCount,
      warnCount: finalSummary.warnCount,
      blockedCount: finalSummary.blockedCount,
      retractedCount: finalSummary.retractedCount,
      fabricatedCount: finalSummary.fabricatedCount,
      cacheHits: verified.cacheHits,
      elapsedMs: verified.elapsedMs,
      ...(finalSummary.providerSkipped
        ? { providerSkipped: finalSummary.providerSkipped }
        : {}),
    });

    return {
      packId: packState.packId,
      packVersion: packState.packVersion,
      manifestType: extracted.manifestType,
      inputTreeDigest: extracted.inputTreeDigest,
      outputTreeDigest: extracted.outputTreeDigest,
      verdict: finalVerdict,
      citationSummary: finalSummary,
      envLock: extracted.envLock,
    };
  };
}
