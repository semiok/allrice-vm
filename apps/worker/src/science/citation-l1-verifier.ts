import { lstat, readFile, realpath } from 'node:fs/promises';
import { extname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as wait } from 'node:timers/promises';
import { LRUCache } from 'lru-cache';
import { createLinkedAbortSignal } from '@allrice/person-vm';
import {
  ScienceCitationDeclarationSchema,
  type ScienceCitationEntry,
  type ScienceCitationSourceOutcome,
  type ScienceCitationSummary,
  type ScienceGateBlockedCitation,
  type ScienceGateBlockedError,
} from '@allrice/database';
import type { ScienceCitationVerdict } from '@allrice/contracts';
import {
  SCIENCE_UPSTREAM_MAX_BODY_BYTES,
  SCIENCE_UPSTREAM_TIMEOUT_MS,
  fetchOwnedScienceJson,
  type OwnedHttpsJsonFetcher,
  type OwnedHttpsJsonResult,
} from './owned-https-json.js';

export const CROSSREF_ORIGIN = 'https://api.crossref.org';
export const OPENALEX_ORIGIN = 'https://api.openalex.org';
export const SEMANTIC_SCHOLAR_ORIGIN = 'https://api.semanticscholar.org';

const CROSSREF_MAX_RPS = 8;
const OPENALEX_MAX_RPS = 15;
const SEMANTIC_SCHOLAR_MAX_RPS = 5;
const DOI_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;
const DOI_CACHE_MAX_ENTRIES = 4_096;
const MAX_RETRACTION_CSV_BYTES = 64 * 1024 * 1024;
const MAX_CITATIONS_PER_BATCH = 200;
const DEFAULT_BATCH_CONCURRENCY = 6;
const DEFAULT_BATCH_BUDGET_MS = 30_000;
const RATE_LIMITER_MAX_QUEUED = 64;

const DOI_SYNTAX = /^10\.\d{4,9}\/[^\s"<>]+$/;
const DOI_TRAVERSAL_SEGMENT = /(?:^|\/)\.\.(?:\/|$)/;

export interface CitationVerificationInput {
  readonly id?: string;
  readonly doi: string;
  readonly title?: string;
  readonly firstAuthor?: string;
  readonly year?: number;
  readonly sourceFile?: string;
}

export interface RetractionWatchRecord {
  readonly doi: string;
  readonly retractionNoticeDoi?: string;
  readonly retractionDate?: string;
  readonly reason?: string;
  readonly nature?: string;
}

export type RetractionWatchLookupResult =
  | { readonly status: 'hit'; readonly record: RetractionWatchRecord }
  | { readonly status: 'clean' }
  | { readonly status: 'not_configured' }
  | { readonly status: 'error' };

export interface RetractionWatchReader {
  lookup(
    normalizedDoi: string,
    signal: AbortSignal,
  ): Promise<RetractionWatchLookupResult>;
}

export interface CitationL1VerifierOptions {
  readonly crossrefMailto?: string;
  readonly openAlexApiKey?: string;
  readonly semanticScholarApiKey?: string;
  readonly retractionWatchPath?: string;
  readonly retractionWatchReader?: RetractionWatchReader;
  readonly fetcher?: OwnedHttpsJsonFetcher;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly crossrefMaxRps?: number;
  readonly openAlexMaxRps?: number;
  readonly semanticScholarMaxRps?: number;
  readonly now?: () => number;
  readonly batchBudgetMs?: number;
  readonly batchConcurrency?: number;
  readonly onMetric?: (metric: ScienceCitationMetricEvent) => void;
}

export type ScienceCitationMetricEvent = {
  readonly name: 'science.citation_l1.upstream_429';
  readonly source: 'crossref' | 'openalex' | 'semantic_scholar';
  readonly retryAfterMs?: number;
};

export interface CitationBatchVerificationResult {
  readonly verdict: ScienceCitationVerdict;
  readonly summary: ScienceCitationSummary;
  readonly upstream429Count: number;
  readonly upstream429Sources: readonly string[];
  readonly localLimiterRejectedCount: number;
  readonly localLimiterRejectedSources: readonly string[];
  readonly cacheHits: number;
  readonly elapsedMs: number;
}

export type NormalizedDoiResult =
  | { readonly valid: true; readonly doi: string; readonly url: string }
  | { readonly valid: false; readonly raw: string };

/**
 * Technical DOI normalizer & syntax check (R6: applies strictly to structured
 * DOI fields/identifiers, never user natural-language intent).
 */
export function normalizeDoi(rawInput: string): NormalizedDoiResult {
  const raw = rawInput.trim();
  if (!raw || raw.length > 2048) return { valid: false, raw };
  const hadUrlPrefix = /^https?:\/\/(?:dx\.)?doi\.org\//i.test(raw);
  let cleaned = raw
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .trim();
  // Strip query string / fragment suffixes from doi.org URLs before decoding.
  if (hadUrlPrefix) {
    cleaned = cleaned.replace(/[?#].*$/, '').trim();
  }
  if (!cleaned || cleaned.length > 256) return { valid: false, raw };
  // Decode percent-encoded slashes/punctuation once so %2F is never double-encoded to %252f.
  if (cleaned.includes('%')) {
    try {
      cleaned = decodeURIComponent(cleaned).trim();
    } catch {
      return { valid: false, raw };
    }
  }
  // Strip trailing sentence, Markdown emphasis, and CJK punctuation plus
  // unmatched closing parentheses while preserving balanced chemistry/SICI
  // parentheses like 10.1002/(SICI)...(1999)...
  for (;;) {
    if (/[.,;:*_~。，；：、！？）】》」』”’]$/.test(cleaned)) {
      cleaned = cleaned.slice(0, -1);
      continue;
    }
    if (cleaned.endsWith(')')) {
      let openCount = 0;
      let closeCount = 0;
      for (const ch of cleaned) {
        if (ch === '(') openCount += 1;
        else if (ch === ')') closeCount += 1;
      }
      if (closeCount > openCount) {
        cleaned = cleaned.slice(0, -1);
        continue;
      }
    }
    break;
  }
  const normalized = cleaned.toLowerCase();
  if (
    !DOI_SYNTAX.test(normalized) ||
    DOI_TRAVERSAL_SEGMENT.test(normalized) ||
    Array.from(normalized).some((ch) => ch < ' ' || ch === '\u007f') ||
    normalized.length > 256
  ) {
    return { valid: false, raw };
  }
  const canonicalPath = normalized
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  const url = `https://doi.org/${canonicalPath}`;
  if (url.length > 512) {
    return { valid: false, raw };
  }
  return {
    valid: true,
    doi: normalized,
    url,
  };
}

class SlidingWindowRateLimiter {
  private readonly timestamps: number[] = [];
  private tail: Promise<void> = Promise.resolve();
  private queued = 0;

  constructor(
    private readonly maxPerSecond: number,
    private readonly now: () => number,
    private readonly maxQueued = RATE_LIMITER_MAX_QUEUED,
  ) {}

  acquire(signal: AbortSignal, maxWaitMs = 5_000): Promise<boolean> {
    signal.throwIfAborted();
    if (this.queued >= this.maxQueued) {
      return Promise.resolve(false);
    }
    // Fail fast when projected queue wait exceeds caller budget so one large
    // batch never starves peer tenants behind a long FIFO tail (P2-5).
    const projectedWaitMs =
      Math.floor(this.queued / Math.max(1, this.maxPerSecond)) * 1_000;
    if (projectedWaitMs > maxWaitMs) {
      return Promise.resolve(false);
    }
    const deadlineMs = this.now() + maxWaitMs;
    this.queued += 1;
    const run = this.tail.then(async () => {
      try {
        for (;;) {
          signal.throwIfAborted();
          const current = this.now();
          while (
            this.timestamps.length > 0 &&
            current - this.timestamps[0]! >= 1_000
          ) {
            this.timestamps.shift();
          }
          if (this.timestamps.length < this.maxPerSecond) {
            this.timestamps.push(current);
            return true;
          }
          const waitMs = Math.max(1, 1_000 - (current - this.timestamps[0]!));
          if (current + waitMs > deadlineMs) {
            return false;
          }
          await wait(waitMs, undefined, { signal });
        }
      } finally {
        this.queued = Math.max(0, this.queued - 1);
      }
    });
    this.tail = run.then(
      () => {},
      () => {},
    );
    return run;
  }
}

/** RFC-4180 compliant CSV line parser for Retraction Watch snapshots. */
export function parseCsvRows(content: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === ',') {
      row.push(field);
      field = '';
      continue;
    }
    if (ch === '\r') {
      if (content[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      continue;
    }
    if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      continue;
    }
    field += ch;
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function buildRetractionMapFromCsv(
  content: string,
): Map<string, RetractionWatchRecord> {
  const map = new Map<string, RetractionWatchRecord>();
  const rows = parseCsvRows(content);
  if (rows.length < 2) return map;

  const header = rows[0]!.map((col) =>
    col
      .replace(/^\uFEFF/, '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_'),
  );

  const doiCol = header.findIndex((name) =>
    ['originalpaperdoi', 'original_paper_doi', 'doi'].includes(name),
  );
  if (doiCol < 0) {
    throw new Error('Retraction Watch CSV missing DOI column');
  }
  const retractionDoiCol = header.findIndex((name) =>
    ['retractiondoi', 'retraction_doi', 'notice_doi'].includes(name),
  );
  const dateCol = header.findIndex((name) =>
    ['retractiondate', 'retraction_date'].includes(name),
  );
  const reasonCol = header.findIndex((name) =>
    ['reason', 'retraction_reason'].includes(name),
  );
  const natureCol = header.findIndex((name) =>
    ['retractionnature', 'retraction_nature', 'nature'].includes(name),
  );

  for (let i = 1; i < rows.length; i += 1) {
    const cells = rows[i]!;
    const rawDoi = cells[doiCol];
    if (!rawDoi) continue;
    const normalized = normalizeDoi(rawDoi);
    if (!normalized.valid) continue;

    const nature = natureCol >= 0 ? cells[natureCol]?.trim() : undefined;
    // Skip non-retraction correction/erratum/corrigendum rows consistently with SQLite.
    if (nature && /^(?:correction|erratum|corrigendum)$/i.test(nature))
      continue;
    // Never overwrite an already-recorded retraction with a later row for the same DOI.
    if (map.has(normalized.doi)) continue;

    const rawNotice =
      retractionDoiCol >= 0 ? cells[retractionDoiCol]?.trim() : undefined;
    const parsedNotice = rawNotice ? normalizeDoi(rawNotice) : undefined;
    map.set(normalized.doi, {
      doi: normalized.doi,
      ...(parsedNotice?.valid ? { retractionNoticeDoi: parsedNotice.doi } : {}),
      ...(dateCol >= 0 && cells[dateCol]?.trim()
        ? { retractionDate: cells[dateCol]!.trim().slice(0, 64) }
        : {}),
      ...(reasonCol >= 0 && cells[reasonCol]?.trim()
        ? { reason: cells[reasonCol]!.trim().slice(0, 500) }
        : {}),
      ...(nature ? { nature: nature.slice(0, 120) } : {}),
    });
  }
  return map;
}

/**
 * In-memory deterministic O(1) Retraction Watch reader (0ms offline CI fixture).
 */
export function createInMemoryRetractionWatchReader(
  entries: readonly RetractionWatchRecord[],
): RetractionWatchReader {
  const index = new Map<string, RetractionWatchRecord>();
  for (const entry of entries) {
    const normalized = normalizeDoi(entry.doi);
    if (!normalized.valid) continue;
    index.set(normalized.doi, { ...entry, doi: normalized.doi });
  }
  return {
    async lookup(normalizedDoi, signal) {
      signal.throwIfAborted();
      const hit = index.get(normalizedDoi.toLowerCase());
      return hit ? { status: 'hit', record: hit } : { status: 'clean' };
    },
  };
}

/**
 * Configurable offline Retraction Watch snapshot reader supporting CSV (cached
 * O(1) Map keyed by normalized lowercase DOI) and read-only SQLite snapshots.
 */
export function createFileRetractionWatchReader(
  snapshotPath: string | undefined,
): RetractionWatchReader {
  const trimmedPath = snapshotPath?.trim();
  if (!trimmedPath) {
    return {
      async lookup(_normalizedDoi, signal) {
        signal.throwIfAborted();
        return { status: 'not_configured' };
      },
    };
  }

  let cachedCsv:
    | {
        resolvedPath: string;
        mtimeMs: number;
        size: number;
        index: Map<string, RetractionWatchRecord>;
      }
    | undefined;

  async function lookupCsv(
    resolvedPath: string,
    mtimeMs: number,
    size: number,
    normalizedDoi: string,
    signal: AbortSignal,
  ): Promise<RetractionWatchLookupResult> {
    if (size > MAX_RETRACTION_CSV_BYTES) return { status: 'error' };
    if (
      !cachedCsv ||
      cachedCsv.resolvedPath !== resolvedPath ||
      cachedCsv.mtimeMs !== mtimeMs ||
      cachedCsv.size !== size
    ) {
      signal.throwIfAborted();
      const content = await readFile(resolvedPath, 'utf8');
      signal.throwIfAborted();
      const index = buildRetractionMapFromCsv(content);
      cachedCsv = { resolvedPath, mtimeMs, size, index };
    }
    const hit = cachedCsv.index.get(normalizedDoi);
    return hit ? { status: 'hit', record: hit } : { status: 'clean' };
  }

  interface CachedSqliteReader {
    resolvedPath: string;
    mtimeMs: number;
    size: number;
    db: { close(): void };
    queryRows(normalizedDoi: string): {
      doi?: string;
      notice_doi?: string | null;
      retraction_date?: string | null;
      reason?: string | null;
      nature?: string | null;
    }[];
  }
  let cachedSqlite: CachedSqliteReader | undefined;
  let pendingSqliteInit: Promise<CachedSqliteReader | null> | undefined;

  async function ensureSqliteReader(
    resolvedPath: string,
    mtimeMs: number,
    size: number,
  ): Promise<CachedSqliteReader | null> {
    if (
      cachedSqlite &&
      cachedSqlite.resolvedPath === resolvedPath &&
      cachedSqlite.mtimeMs === mtimeMs &&
      cachedSqlite.size === size
    ) {
      return cachedSqlite;
    }
    if (pendingSqliteInit) {
      const existing = await pendingSqliteInit;
      if (
        existing &&
        existing.resolvedPath === resolvedPath &&
        existing.mtimeMs === mtimeMs &&
        existing.size === size
      ) {
        return existing;
      }
    }
    const init = (async (): Promise<CachedSqliteReader | null> => {
      if (cachedSqlite) {
        try {
          cachedSqlite.db.close();
        } catch {
          // Ignore close error on invalidated handle.
        }
        cachedSqlite = undefined;
      }
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(resolvedPath, { readOnly: true });
      try {
        const tableRow = db
          .prepare(
            "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by case when lower(name) = 'retractions' then 0 else 1 end, name limit 1",
          )
          .get() as { name?: string } | undefined;
        if (
          !tableRow?.name ||
          !/^[A-Za-z_][A-Za-z0-9_]*$/.test(tableRow.name)
        ) {
          db.close();
          return null;
        }
        const columns = db
          .prepare(`pragma table_info("${tableRow.name}")`)
          .all() as { name: string }[];
        const findCol = (candidates: readonly string[]) =>
          columns.find((col) =>
            candidates.includes(
              col.name.toLowerCase().replace(/[^a-z0-9]+/g, '_'),
            ),
          )?.name;
        const doiCol = findCol([
          'originalpaperdoi',
          'original_paper_doi',
          'doi',
        ]);
        if (!doiCol || !/^[A-Za-z_][A-Za-z0-9_ ]*$/.test(doiCol)) {
          db.close();
          return null;
        }
        const noticeCol = findCol([
          'retractiondoi',
          'retraction_doi',
          'notice_doi',
        ]);
        const dateCol = findCol(['retractiondate', 'retraction_date']);
        const reasonCol = findCol(['reason', 'retraction_reason']);
        const natureCol = findCol([
          'retractionnature',
          'retraction_nature',
          'nature',
        ]);

        const safeCol = (name: string) => `"${name.replaceAll('"', '""')}"`;
        const selectCols = [
          `${safeCol(doiCol)} as doi`,
          noticeCol
            ? `${safeCol(noticeCol)} as notice_doi`
            : 'null as notice_doi',
          dateCol
            ? `${safeCol(dateCol)} as retraction_date`
            : 'null as retraction_date',
          reasonCol ? `${safeCol(reasonCol)} as reason` : 'null as reason',
          natureCol ? `${safeCol(natureCol)} as nature` : 'null as nature',
        ].join(', ');
        // Scan up to 50 matching rows for this DOI (never limit 1!) so a
        // Correction row before a Retraction row can never hide a retraction.
        const stmt = db.prepare(
          `select ${selectCols} from "${tableRow.name}" where ${safeCol(doiCol)} = ? collate nocase limit 50`,
        );
        const reader: CachedSqliteReader = {
          resolvedPath,
          mtimeMs,
          size,
          db,
          queryRows: (doi) =>
            stmt.all(doi) as {
              doi?: string;
              notice_doi?: string | null;
              retraction_date?: string | null;
              reason?: string | null;
              nature?: string | null;
            }[],
        };
        cachedSqlite = reader;
        return reader;
      } catch (error) {
        try {
          db.close();
        } catch {
          // Ignore close error on failed init.
        }
        throw error;
      }
    })();
    pendingSqliteInit = init;
    try {
      return await init;
    } finally {
      if (pendingSqliteInit === init) pendingSqliteInit = undefined;
    }
  }

  async function lookupSqlite(
    resolvedPath: string,
    mtimeMs: number,
    size: number,
    normalizedDoi: string,
    signal: AbortSignal,
  ): Promise<RetractionWatchLookupResult> {
    signal.throwIfAborted();
    const reader = await ensureSqliteReader(resolvedPath, mtimeMs, size);
    signal.throwIfAborted();
    if (!reader) return { status: 'error' };
    const rows = reader.queryRows(normalizedDoi);
    if (rows.length === 0) return { status: 'clean' };
    const retractionRow = rows.find(
      (row) =>
        row.doi &&
        (!row.nature ||
          !/^(?:correction|erratum|corrigendum)$/i.test(row.nature.trim())),
    );
    if (!retractionRow) return { status: 'clean' };
    const parsedNotice = retractionRow.notice_doi
      ? normalizeDoi(retractionRow.notice_doi)
      : undefined;
    return {
      status: 'hit',
      record: {
        doi: normalizedDoi,
        ...(parsedNotice?.valid
          ? { retractionNoticeDoi: parsedNotice.doi }
          : {}),
        ...(retractionRow.retraction_date
          ? {
              retractionDate: retractionRow.retraction_date.trim().slice(0, 64),
            }
          : {}),
        ...(retractionRow.reason
          ? { reason: retractionRow.reason.trim().slice(0, 500) }
          : {}),
        ...(retractionRow.nature
          ? { nature: retractionRow.nature.trim().slice(0, 120) }
          : {}),
      },
    };
  }

  return {
    async lookup(normalizedDoi, signal) {
      signal.throwIfAborted();
      try {
        const resolved = await realpath(trimmedPath);
        const stat = await lstat(resolved);
        if (!stat.isFile()) return { status: 'error' };
        const extension = extname(resolved).toLowerCase();
        if (
          extension === '.sqlite' ||
          extension === '.sqlite3' ||
          extension === '.db'
        ) {
          return await lookupSqlite(
            resolved,
            stat.mtimeMs,
            stat.size,
            normalizedDoi,
            signal,
          );
        }
        return await lookupCsv(
          resolved,
          stat.mtimeMs,
          stat.size,
          normalizedDoi,
          signal,
        );
      } catch (error) {
        if (signal.aborted) throw error;
        return { status: 'error' };
      }
    },
  };
}

interface ProviderDoiFact {
  readonly status: 'found' | 'not_found' | 'retracted';
  readonly title?: string;
  readonly authors?: readonly string[];
  readonly firstAuthor?: string;
  readonly year?: number;
  readonly years?: readonly number[];
  readonly retractionNoticeDoi?: string;
  readonly retractionDate?: string;
  readonly retractionReason?: string;
}

type ProviderQueryResult =
  | {
      readonly ok: true;
      readonly fact: ProviderDoiFact;
      readonly fromCache: boolean;
    }
  | {
      readonly ok: false;
      readonly outcome: Exclude<
        ScienceCitationSourceOutcome,
        'found' | 'not_found' | 'retracted' | 'skipped' | 'not_configured'
      >;
      readonly rateLimitOrigin?: 'local' | 'upstream';
    };

function extractCrossrefFact(data: unknown): ProviderDoiFact | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  const message =
    record.message && typeof record.message === 'object'
      ? (record.message as Record<string, unknown>)
      : null;
  if (!message) return null;

  const titleList = Array.isArray(message.title) ? message.title : [];
  const title =
    typeof titleList[0] === 'string' && titleList[0].trim()
      ? titleList[0].trim().slice(0, 500)
      : undefined;

  const authors: string[] = [];
  if (Array.isArray(message.author)) {
    for (const item of message.author) {
      if (!item || typeof item !== 'object') continue;
      const author = item as Record<string, unknown>;
      const family =
        typeof author.family === 'string' ? author.family.trim() : '';
      const given = typeof author.given === 'string' ? author.given.trim() : '';
      const name = typeof author.name === 'string' ? author.name.trim() : '';
      const full = family ? (given ? `${given} ${family}` : family) : name;
      if (full) authors.push(full.slice(0, 200));
    }
  }

  const years: number[] = [];
  for (const field of [
    'issued',
    'published-print',
    'published-online',
    'published',
    'created',
  ]) {
    const dateObj = message[field];
    if (!dateObj || typeof dateObj !== 'object') continue;
    const parts = (dateObj as Record<string, unknown>)['date-parts'];
    if (
      Array.isArray(parts) &&
      Array.isArray(parts[0]) &&
      typeof parts[0][0] === 'number' &&
      Number.isInteger(parts[0][0]) &&
      parts[0][0] >= 1600 &&
      parts[0][0] <= 2200
    ) {
      if (!years.includes(parts[0][0])) years.push(parts[0][0]);
    }
  }
  const year = years[0];

  let retracted = false;
  let retractionNoticeDoi: string | undefined;
  let retractionReason: string | undefined;

  const workType =
    typeof message.type === 'string' ? message.type.toLowerCase() : '';
  if (workType === 'retraction') {
    retracted = true;
    retractionReason = 'crossref_type_retraction';
  }

  const updateTo = Array.isArray(message['update-to'])
    ? message['update-to']
    : [];
  for (const item of updateTo) {
    if (!item || typeof item !== 'object') continue;
    const upd = item as Record<string, unknown>;
    const updType =
      typeof upd.type === 'string' ? upd.type.trim().toLowerCase() : '';
    const updLabel =
      typeof upd.label === 'string' ? upd.label.trim().toLowerCase() : '';
    if (
      updType === 'retraction' ||
      updType === 'withdrawal' ||
      updType === 'removal' ||
      updLabel === 'retraction' ||
      updLabel === 'withdrawal'
    ) {
      retracted = true;
      retractionReason = `crossref_update_to_${updType || updLabel}`;
      if (typeof upd.DOI === 'string') {
        const parsed = normalizeDoi(upd.DOI);
        if (parsed.valid) retractionNoticeDoi = parsed.doi;
      }
      break;
    }
  }

  const relation =
    message.relation && typeof message.relation === 'object'
      ? (message.relation as Record<string, unknown>)
      : null;
  if (!retracted && relation && Array.isArray(relation['is-retracted-by'])) {
    const items = relation['is-retracted-by'];
    if (items.length > 0) {
      retracted = true;
      retractionReason = 'crossref_is_retracted_by';
      const first = items[0];
      if (
        first &&
        typeof first === 'object' &&
        typeof (first as Record<string, unknown>).id === 'string'
      ) {
        const parsed = normalizeDoi(
          (first as Record<string, unknown>).id as string,
        );
        if (parsed.valid) retractionNoticeDoi = parsed.doi;
      }
    }
  }

  return {
    status: retracted ? 'retracted' : 'found',
    ...(title ? { title } : {}),
    ...(authors.length ? { authors, firstAuthor: authors[0] } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(years.length ? { years } : {}),
    ...(retractionNoticeDoi ? { retractionNoticeDoi } : {}),
    ...(retractionReason ? { retractionReason } : {}),
  };
}

function extractOpenAlexFact(data: unknown): ProviderDoiFact | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  const rawTitle =
    typeof record.title === 'string' && record.title.trim()
      ? record.title.trim()
      : typeof record.display_name === 'string' && record.display_name.trim()
        ? record.display_name.trim()
        : undefined;
  const authors: string[] = [];
  if (Array.isArray(record.authorships)) {
    for (const item of record.authorships) {
      if (!item || typeof item !== 'object') continue;
      const authorObj = (item as Record<string, unknown>).author;
      if (!authorObj || typeof authorObj !== 'object') continue;
      const displayName = (authorObj as Record<string, unknown>).display_name;
      if (typeof displayName === 'string' && displayName.trim()) {
        authors.push(displayName.trim().slice(0, 200));
      }
    }
  }
  const pubYear =
    typeof record.publication_year === 'number' &&
    Number.isInteger(record.publication_year) &&
    record.publication_year >= 1600 &&
    record.publication_year <= 2200
      ? record.publication_year
      : undefined;
  const retracted = record.is_retracted === true;
  return {
    status: retracted ? 'retracted' : 'found',
    ...(rawTitle ? { title: rawTitle.slice(0, 500) } : {}),
    ...(authors.length ? { authors, firstAuthor: authors[0] } : {}),
    ...(pubYear !== undefined ? { year: pubYear } : {}),
    ...(retracted ? { retractionReason: 'openalex_is_retracted' } : {}),
  };
}

function extractSemanticScholarFact(data: unknown): ProviderDoiFact | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  const title =
    typeof record.title === 'string' && record.title.trim()
      ? record.title.trim().slice(0, 500)
      : undefined;
  const authors: string[] = [];
  if (Array.isArray(record.authors)) {
    for (const item of record.authors) {
      if (!item || typeof item !== 'object') continue;
      const name = (item as Record<string, unknown>).name;
      if (typeof name === 'string' && name.trim()) {
        authors.push(name.trim().slice(0, 200));
      }
    }
  }
  const year =
    typeof record.year === 'number' &&
    Number.isInteger(record.year) &&
    record.year >= 1600 &&
    record.year <= 2200
      ? record.year
      : undefined;
  return {
    status: 'found',
    ...(title ? { title } : {}),
    ...(authors.length ? { authors, firstAuthor: authors[0] } : {}),
    ...(year !== undefined ? { year } : {}),
  };
}

function stripMarkupForTitle(title: string): string {
  return (
    title
      // Strip JATS/XML/HTML tags like <scp>Li</scp>, <sub>4</sub>, <italic>...</italic>
      .replace(/<[^>]+>/g, ' ')
      // Decode common XML entities
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&apos;/gi, "'")
      .replace(/&#x[0-9a-f]+;|&#\d+;/gi, ' ')
      // Strip LaTeX commands (\textbf, \emph, \mathrm, etc.) and braces
      .replace(/\\[a-zA-Z]+\*?/g, ' ')
      .replace(/[{}]/g, ' ')
  );
}

function tokenizeTitle(title: string): string[] {
  return stripMarkupForTitle(title)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\p{Script=Han}]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter((token) => token.length >= 3);
}

function computeTitleOverlap(
  declaredTitle: string,
  upstreamTitle: string,
): {
  comparable: boolean;
  overlap: number;
} {
  const a = new Set(tokenizeTitle(declaredTitle));
  const b = new Set(tokenizeTitle(upstreamTitle));
  if (a.size < 3 || b.size < 3) {
    return { comparable: false, overlap: 1 };
  }
  let shared = 0;
  for (const token of a) {
    if (b.has(token)) shared += 1;
  }
  return {
    comparable: true,
    overlap: shared / Math.min(a.size, b.size),
  };
}

/**
 * Extract candidate surname tokens handling BOTH Western ("Given Family" /
 * "Family, Given") and East Asian ("Family Given" without comma, e.g.,
 * "Zhang Wei" vs Crossref "Wei Zhang") name orders.
 */
function extractSurnameCandidates(author: string): string[] {
  const normalized = author
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
  if (!normalized) return [];
  const commaParts = normalized.split(',');
  if (commaParts.length >= 2 && commaParts[0]!.trim().length >= 2) {
    const tokens = commaParts[0]!
      .replace(/[^a-z0-9\p{Script=Han}\s-]+/gu, ' ')
      .trim()
      .split(/\s+/)
      .filter((token) => token.length >= 2);
    return tokens.length ? [tokens.at(-1)!] : [];
  }
  const tokens = normalized
    .replace(/[^a-z0-9\p{Script=Han}\s-]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter((token) => token.length >= 2);
  if (tokens.length === 0) return [];
  if (tokens.length === 1) return [tokens[0]!];
  return [...new Set([tokens[0]!, tokens.at(-1)!])];
}

function checkDeterministicMetadataMismatch(
  declared: CitationVerificationInput,
  resolvedSources: readonly ProviderDoiFact[],
): {
  readonly blockedReasons: string[];
  readonly warnReasons: string[];
} {
  const blockedReasons: string[] = [];
  const warnReasons: string[] = [];
  if (resolvedSources.length === 0) return { blockedReasons, warnReasons };

  const titles = resolvedSources
    .map((source) => source.title)
    .filter((t): t is string => Boolean(t));
  const authors = resolvedSources.flatMap((source) => source.authors ?? []);
  const years = [
    ...new Set(
      resolvedSources.flatMap((source) => [
        ...(source.years ?? []),
        ...(source.year !== undefined ? [source.year] : []),
      ]),
    ),
  ];

  let titleMatchedStrongly = false;
  let titleContradictedAll = false;
  if (declared.title && titles.length > 0) {
    const comparisons = titles.map((t) =>
      computeTitleOverlap(declared.title!, t),
    );
    const comparable = comparisons.filter((cmp) => cmp.comparable);
    if (comparable.length > 0) {
      const bestOverlap = Math.max(...comparable.map((cmp) => cmp.overlap));
      if (bestOverlap < 0.25) {
        titleContradictedAll = true;
        blockedReasons.push('metadata_title_mismatch');
      } else if (bestOverlap >= 0.5) {
        titleMatchedStrongly = true;
      }
    }
  }

  let authorMismatch = false;
  if (declared.firstAuthor && authors.length > 0 && !titleMatchedStrongly) {
    const declaredCandidates = extractSurnameCandidates(declared.firstAuthor);
    if (declaredCandidates.length > 0) {
      const upstreamCandidates = authors.flatMap(extractSurnameCandidates);
      if (
        upstreamCandidates.length > 0 &&
        !declaredCandidates.some((declaredSurname) =>
          upstreamCandidates.some(
            (surname) =>
              surname === declaredSurname ||
              surname.includes(declaredSurname) ||
              declaredSurname.includes(surname),
          ),
        )
      ) {
        authorMismatch = true;
      }
    }
  }

  let yearMismatch = false;
  if (
    declared.year !== undefined &&
    years.length > 0 &&
    !titleMatchedStrongly &&
    years.every((upstreamYear) => Math.abs(declared.year! - upstreamYear) > 2)
  ) {
    yearMismatch = true;
  }

  // Only hard-block an already-resolved DOI when the title itself contradicts
  // every authoritative source OR BOTH author AND year simultaneously disagree.
  // An isolated year-only (preprint vs print) or author-only (transliteration)
  // delta on a short/uncomparable title downgrades to human-overridable warn.
  if (titleContradictedAll || (authorMismatch && yearMismatch)) {
    if (authorMismatch) blockedReasons.push('metadata_author_mismatch');
    if (yearMismatch) blockedReasons.push('metadata_year_mismatch');
  } else {
    if (authorMismatch) warnReasons.push('metadata_author_mismatch');
    if (yearMismatch) warnReasons.push('metadata_year_mismatch');
  }

  return { blockedReasons, warnReasons };
}

function mapTransportFailureOutcome(
  result: Exclude<OwnedHttpsJsonResult, { kind: 'ok' } | { kind: 'not_found' }>,
): Exclude<
  ScienceCitationSourceOutcome,
  'found' | 'not_found' | 'retracted' | 'skipped' | 'not_configured'
> {
  switch (result.kind) {
    case 'rate_limited':
      return 'rate_limited';
    case 'timeout':
      return 'timeout';
    case 'upstream_error':
    case 'body_too_large':
      return 'upstream_error';
    case 'network_error':
      return 'network_error';
  }
}

export function createCitationL1Verifier(
  options: CitationL1VerifierOptions = {},
) {
  const now = options.now ?? (() => Date.now());
  const timeoutMs = options.timeoutMs ?? SCIENCE_UPSTREAM_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? SCIENCE_UPSTREAM_MAX_BODY_BYTES;

  // Read host secrets/config strictly in Worker memory (never leaked to Guest/logs/receipts).
  const crossrefMailto = (
    options.crossrefMailto ??
    process.env.ALLRICE_CROSSREF_MAILTO ??
    ''
  ).trim();
  const openAlexApiKey = (
    options.openAlexApiKey ??
    process.env.ALLRICE_OPENALEX_API_KEY ??
    ''
  ).trim();
  const semanticScholarApiKey = (
    options.semanticScholarApiKey ??
    process.env.ALLRICE_S2_API_KEY ??
    ''
  ).trim();
  const retractionWatchPath = (
    options.retractionWatchPath ??
    process.env.ALLRICE_RETRACTION_WATCH_PATH ??
    ''
  ).trim();

  const retractionReader =
    options.retractionWatchReader ??
    createFileRetractionWatchReader(retractionWatchPath || undefined);

  const crossrefLimiter = new SlidingWindowRateLimiter(
    options.crossrefMaxRps ?? CROSSREF_MAX_RPS,
    now,
  );
  const openAlexLimiter = new SlidingWindowRateLimiter(
    options.openAlexMaxRps ?? OPENALEX_MAX_RPS,
    now,
  );
  const s2Limiter = new SlidingWindowRateLimiter(
    options.semanticScholarMaxRps ?? SEMANTIC_SCHOLAR_MAX_RPS,
    now,
  );

  // Public bibliographic metadata caches (24h TTL, keyed strictly by normalized DOI, zero tenant data).
  const crossrefCache = new LRUCache<string, ProviderDoiFact>({
    max: DOI_CACHE_MAX_ENTRIES,
    ttl: DOI_CACHE_TTL_MS,
  });
  const openAlexCache = new LRUCache<string, ProviderDoiFact>({
    max: DOI_CACHE_MAX_ENTRIES,
    ttl: DOI_CACHE_TTL_MS,
  });
  const s2Cache = new LRUCache<string, ProviderDoiFact>({
    max: DOI_CACHE_MAX_ENTRIES,
    ttl: DOI_CACHE_TTL_MS,
  });

  async function queryCrossref(
    doi: string,
    signal: AbortSignal,
  ): Promise<ProviderQueryResult> {
    const cached = crossrefCache.get(doi);
    if (cached) return { ok: true, fact: cached, fromCache: true };

    const admitted = await crossrefLimiter.acquire(signal, timeoutMs);
    if (!admitted)
      return { ok: false, outcome: 'rate_limited', rateLimitOrigin: 'local' };
    const url = new URL(`/works/${encodeURIComponent(doi)}`, CROSSREF_ORIGIN);
    if (crossrefMailto) url.searchParams.set('mailto', crossrefMailto);
    const headers: Record<string, string> = {
      'user-agent': crossrefMailto
        ? `AllRice-Science-Gate/1.0 (mailto:${crossrefMailto})`
        : 'AllRice-Science-Gate/1.0',
    };
    const res = await fetchOwnedScienceJson(url, {
      allowedOrigins: [CROSSREF_ORIGIN],
      headers,
      signal,
      timeoutMs,
      maxBytes,
      fetcher: options.fetcher,
    });
    if (res.kind === 'not_found') {
      const fact: ProviderDoiFact = { status: 'not_found' };
      crossrefCache.set(doi, fact);
      return { ok: true, fact, fromCache: false };
    }
    if (res.kind !== 'ok') {
      if (res.kind === 'rate_limited') {
        options.onMetric?.({
          name: 'science.citation_l1.upstream_429',
          source: 'crossref',
          retryAfterMs: res.retryAfterMs,
        });
      }
      return {
        ok: false,
        outcome: mapTransportFailureOutcome(res),
        ...(res.kind === 'rate_limited'
          ? { rateLimitOrigin: 'upstream' as const }
          : {}),
      };
    }
    const fact = extractCrossrefFact(res.data);
    if (!fact) return { ok: false, outcome: 'upstream_error' };
    crossrefCache.set(doi, fact);
    return { ok: true, fact, fromCache: false };
  }

  async function queryOpenAlex(
    doi: string,
    signal: AbortSignal,
  ): Promise<ProviderQueryResult> {
    const cached = openAlexCache.get(doi);
    if (cached) return { ok: true, fact: cached, fromCache: true };

    const admitted = await openAlexLimiter.acquire(signal, timeoutMs);
    if (!admitted)
      return { ok: false, outcome: 'rate_limited', rateLimitOrigin: 'local' };
    const url = new URL(
      `/works/https://doi.org/${encodeURIComponent(doi)}`,
      OPENALEX_ORIGIN,
    );
    if (openAlexApiKey) url.searchParams.set('api_key', openAlexApiKey);
    const headers: Record<string, string> = {
      'user-agent': crossrefMailto
        ? `AllRice-Science-Gate/1.0 (mailto:${crossrefMailto})`
        : 'AllRice-Science-Gate/1.0',
    };
    const res = await fetchOwnedScienceJson(url, {
      allowedOrigins: [OPENALEX_ORIGIN],
      headers,
      signal,
      timeoutMs,
      maxBytes,
      fetcher: options.fetcher,
    });
    if (res.kind === 'not_found') {
      const fact: ProviderDoiFact = { status: 'not_found' };
      openAlexCache.set(doi, fact);
      return { ok: true, fact, fromCache: false };
    }
    if (res.kind !== 'ok') {
      if (res.kind === 'rate_limited') {
        options.onMetric?.({
          name: 'science.citation_l1.upstream_429',
          source: 'openalex',
          retryAfterMs: res.retryAfterMs,
        });
      }
      return {
        ok: false,
        outcome: mapTransportFailureOutcome(res),
        ...(res.kind === 'rate_limited'
          ? { rateLimitOrigin: 'upstream' as const }
          : {}),
      };
    }
    const fact = extractOpenAlexFact(res.data);
    if (!fact) return { ok: false, outcome: 'upstream_error' };
    openAlexCache.set(doi, fact);
    return { ok: true, fact, fromCache: false };
  }

  async function querySemanticScholar(
    doi: string,
    signal: AbortSignal,
  ): Promise<ProviderQueryResult | { readonly skipped: 'no_commercial_key' }> {
    if (!semanticScholarApiKey) {
      return { skipped: 'no_commercial_key' };
    }
    const cached = s2Cache.get(doi);
    if (cached) return { ok: true, fact: cached, fromCache: true };

    const admitted = await s2Limiter.acquire(signal, timeoutMs);
    if (!admitted)
      return { ok: false, outcome: 'rate_limited', rateLimitOrigin: 'local' };
    const url = new URL(
      `/graph/v1/paper/DOI:${encodeURIComponent(doi)}`,
      SEMANTIC_SCHOLAR_ORIGIN,
    );
    url.searchParams.set(
      'fields',
      'title,year,authors,externalIds,isOpenAccess',
    );
    const res = await fetchOwnedScienceJson(url, {
      allowedOrigins: [SEMANTIC_SCHOLAR_ORIGIN],
      headers: {
        'x-api-key': semanticScholarApiKey,
        'user-agent': 'AllRice-Science-Gate/1.0',
      },
      signal,
      timeoutMs,
      maxBytes,
      fetcher: options.fetcher,
    });
    if (res.kind === 'not_found') {
      const fact: ProviderDoiFact = { status: 'not_found' };
      s2Cache.set(doi, fact);
      return { ok: true, fact, fromCache: false };
    }
    if (res.kind !== 'ok') {
      if (res.kind === 'rate_limited') {
        options.onMetric?.({
          name: 'science.citation_l1.upstream_429',
          source: 'semantic_scholar',
          retryAfterMs: res.retryAfterMs,
        });
      }
      return {
        ok: false,
        outcome: mapTransportFailureOutcome(res),
        ...(res.kind === 'rate_limited'
          ? { rateLimitOrigin: 'upstream' as const }
          : {}),
      };
    }
    const fact = extractSemanticScholarFact(res.data);
    if (!fact) return { ok: false, outcome: 'upstream_error' };
    s2Cache.set(doi, fact);
    return { ok: true, fact, fromCache: false };
  }

  function invalidDoiEntry(
    citation: CitationVerificationInput,
    index: number,
    raw: string,
  ): ScienceCitationEntry {
    return {
      id: (citation.id?.trim() || `cite-${index + 1}`).slice(0, 120),
      doi: raw.slice(0, 256) || 'invalid-doi',
      status: 'blocked_fabricated',
      reasons: ['invalid_doi_syntax'],
      sources: {},
      url: null,
    };
  }

  async function verifyCitation(
    citation: CitationVerificationInput,
    index: number,
    signal: AbortSignal,
  ): Promise<{
    entry: ScienceCitationEntry;
    upstream429Sources: string[];
    localLimiterRejectedSources: string[];
    cacheHits: number;
  }> {
    signal.throwIfAborted();
    const normalized = normalizeDoi(citation.doi);
    const entryId = (citation.id?.trim() || `cite-${index + 1}`).slice(0, 120);

    if (!normalized.valid) {
      return {
        entry: invalidDoiEntry(citation, index, normalized.raw),
        upstream429Sources: [],
        localLimiterRejectedSources: [],
        cacheHits: 0,
      };
    }

    const doi = normalized.doi;
    const rwResult = await retractionReader.lookup(doi, signal);
    const [crossrefRes, openAlexRes, s2Res] = await Promise.all([
      queryCrossref(doi, signal),
      queryOpenAlex(doi, signal),
      querySemanticScholar(doi, signal),
    ]);

    const upstream429Sources: string[] = [];
    const localLimiterRejectedSources: string[] = [];
    let cacheHits = 0;
    for (const [source, result] of [
      ['crossref', crossrefRes],
      ['openalex', openAlexRes],
      ['semantic_scholar', s2Res],
    ] as const) {
      if (!('ok' in result)) continue;
      if (result.ok) {
        if (result.fromCache) cacheHits += 1;
      } else if (result.rateLimitOrigin === 'upstream') {
        upstream429Sources.push(source);
      } else if (result.rateLimitOrigin === 'local') {
        localLimiterRejectedSources.push(source);
      }
    }

    const sources: ScienceCitationEntry['sources'] = {
      retractionWatch:
        rwResult.status === 'hit'
          ? 'retracted'
          : rwResult.status === 'clean'
            ? 'found'
            : rwResult.status === 'not_configured'
              ? 'not_configured'
              : 'upstream_error',
      crossref: crossrefRes.ok ? crossrefRes.fact.status : crossrefRes.outcome,
      openalex: openAlexRes.ok ? openAlexRes.fact.status : openAlexRes.outcome,
      semanticScholar:
        'skipped' in s2Res
          ? 'skipped'
          : s2Res.ok
            ? s2Res.fact.status
            : s2Res.outcome,
    };

    const crossrefFact = crossrefRes.ok ? crossrefRes.fact : undefined;
    const openAlexFact = openAlexRes.ok ? openAlexRes.fact : undefined;
    const s2Fact = 'ok' in s2Res && s2Res.ok ? s2Res.fact : undefined;

    const resolvedSources = [crossrefFact, openAlexFact, s2Fact].filter(
      (fact): fact is ProviderDoiFact =>
        fact !== undefined && fact.status !== 'not_found',
    );
    const primaryMetadata = resolvedSources[0];

    // 1. Retraction checks (HIGHEST priority -> hard block, NEVER overridable).
    const retractionReasons: string[] = [];
    let retractionNoticeDoi: string | undefined;
    let retractionDate: string | undefined;
    let retractionReason: string | undefined;

    if (rwResult.status === 'hit') {
      retractionReasons.push('retraction_watch_hit');
      retractionNoticeDoi = rwResult.record.retractionNoticeDoi;
      retractionDate = rwResult.record.retractionDate;
      retractionReason = rwResult.record.reason ?? rwResult.record.nature;
    }
    if (crossrefFact?.status === 'retracted') {
      retractionReasons.push(
        crossrefFact.retractionReason ?? 'crossref_retracted',
      );
      retractionNoticeDoi ??= crossrefFact.retractionNoticeDoi;
      retractionReason ??= crossrefFact.retractionReason;
    }
    if (openAlexFact?.status === 'retracted') {
      retractionReasons.push('openalex_is_retracted');
      retractionReason ??= openAlexFact.retractionReason;
    }

    if (retractionReasons.length > 0) {
      return {
        entry: {
          id: entryId,
          doi,
          status: 'blocked_retracted',
          reasons: retractionReasons,
          sources,
          url: normalized.url,
          title: primaryMetadata?.title ?? null,
          firstAuthor: primaryMetadata?.firstAuthor ?? null,
          year: primaryMetadata?.year ?? null,
          retractionNoticeDoi: retractionNoticeDoi ?? null,
          retractionDate: retractionDate ?? null,
          retractionReason: retractionReason ?? null,
        },
        upstream429Sources,
        localLimiterRejectedSources,
        cacheHits,
      };
    }

    // 2. Fabricated check A: BOTH Crossref AND OpenAlex explicitly returned 404
    // (without any network/timeout/429/5xx error).
    if (
      crossrefFact?.status === 'not_found' &&
      openAlexFact?.status === 'not_found'
    ) {
      return {
        entry: {
          id: entryId,
          doi,
          status: 'blocked_fabricated',
          reasons: ['doi_not_found_crossref_and_openalex'],
          sources,
          url: normalized.url,
          title: null,
          firstAuthor: null,
          year: null,
        },
        upstream429Sources,
        localLimiterRejectedSources,
        cacheHits,
      };
    }

    // 3. Fabricated check B: deterministic metadata mismatch across authoritative sources.
    const metadataWarnings: string[] = [];
    if (resolvedSources.length > 0) {
      const { blockedReasons, warnReasons: metaWarns } =
        checkDeterministicMetadataMismatch(citation, resolvedSources);
      if (blockedReasons.length > 0) {
        return {
          entry: {
            id: entryId,
            doi,
            status: 'blocked_fabricated',
            reasons: blockedReasons,
            sources,
            url: normalized.url,
            title: primaryMetadata?.title ?? null,
            firstAuthor: primaryMetadata?.firstAuthor ?? null,
            year: primaryMetadata?.year ?? null,
          },
          upstream429Sources,
          localLimiterRejectedSources,
          cacheHits,
        };
      }
      metadataWarnings.push(...metaWarns);
    }

    // 4. Non-blocking warning check (NEVER false-block network flakes, 429, 5xx, timeout,
    // isolated preprint/transliteration deltas, or single-source outage preventing cross-verification).
    const warnReasons: string[] = [...metadataWarnings];
    if (rwResult.status === 'error') {
      warnReasons.push('retraction_watch_unavailable');
    }
    if (!crossrefRes.ok) {
      warnReasons.push(`crossref_${crossrefRes.outcome}`);
    }
    if (!openAlexRes.ok) {
      warnReasons.push(`openalex_${openAlexRes.outcome}`);
    }
    if (warnReasons.length > 0) {
      return {
        entry: {
          id: entryId,
          doi,
          status: 'warn_unverified',
          reasons: warnReasons,
          sources,
          url: normalized.url,
          title: primaryMetadata?.title ?? null,
          firstAuthor: primaryMetadata?.firstAuthor ?? null,
          year: primaryMetadata?.year ?? null,
        },
        upstream429Sources,
        localLimiterRejectedSources,
        cacheHits,
      };
    }

    // 5. Verified by authoritative sources without retraction or metadata mismatch.
    return {
      entry: {
        id: entryId,
        doi,
        status: 'verified',
        reasons: [],
        sources,
        url: normalized.url,
        title: primaryMetadata?.title ?? null,
        firstAuthor: primaryMetadata?.firstAuthor ?? null,
        year: primaryMetadata?.year ?? null,
      },
      upstream429Sources,
      localLimiterRejectedSources,
      cacheHits,
    };
  }

  async function verifyBatch(
    citations: readonly CitationVerificationInput[],
    signal: AbortSignal,
    audit?: { recordDeclarations: true },
  ): Promise<CitationBatchVerificationResult> {
    const started = performance.now();
    signal.throwIfAborted();

    const providerSkipped: Record<string, string> = {};
    if (!semanticScholarApiKey) {
      providerSkipped.semanticScholar = 'no_commercial_key';
    }

    if (citations.length === 0) {
      return {
        verdict: 'not_applicable',
        summary: {
          totalCitations: 0,
          verifiedCount: 0,
          warnCount: 0,
          blockedCount: 0,
          retractedCount: 0,
          fabricatedCount: 0,
          warningIds: [],
          ...(Object.keys(providerSkipped).length > 0
            ? { providerSkipped }
            : {}),
          entries: [],
        },
        upstream429Count: 0,
        upstream429Sources: [],
        localLimiterRejectedCount: 0,
        localLimiterRejectedSources: [],
        cacheHits: 0,
        elapsedMs: Math.round(performance.now() - started),
      };
    }

    // Identify invalid syntax across the full request before taking any slots
    // from the remote verification budget. Keep a bounded set of receipt entries.
    const overLimit = citations.length > MAX_CITATIONS_PER_BATCH;
    const verifyLimit = overLimit
      ? MAX_CITATIONS_PER_BATCH - 1
      : citations.length;
    const invalidEntries: { index: number; entry: ScienceCitationEntry }[] = [];
    const remote: { index: number; citation: CitationVerificationInput }[] = [];
    let invalidCount = 0;
    for (const [index, citation] of citations.entries()) {
      signal.throwIfAborted();
      const normalized = normalizeDoi(citation.doi);
      if (!normalized.valid) {
        invalidCount += 1;
        if (invalidEntries.length < verifyLimit) {
          invalidEntries.push({
            index,
            entry: invalidDoiEntry(citation, index, normalized.raw),
          });
        }
      } else if (remote.length < verifyLimit) {
        remote.push({ index, citation });
      }
    }
    const bounded = remote.slice(0, verifyLimit - invalidEntries.length);
    const unverifiedOverLimit =
      citations.length - invalidCount - bounded.length;
    const entries: (ScienceCitationEntry | undefined)[] = Array.from({
      length: bounded.length,
    });
    const all429Sources = new Set<string>();
    let upstream429Count = 0;
    const allLocalLimitSources = new Set<string>();
    let localLimiterRejectedCount = 0;
    let cacheHits = 0;

    const batchBudgetMs = Math.max(
      100,
      options.batchBudgetMs ?? DEFAULT_BATCH_BUDGET_MS,
    );
    const concurrency = Math.max(
      1,
      Math.min(
        options.batchConcurrency ?? DEFAULT_BATCH_CONCURRENCY,
        bounded.length,
      ),
    );
    using batchTimer = createLinkedAbortSignal([signal], {
      timeoutMs: batchBudgetMs,
    });
    const batchSignal = batchTimer.signal;

    let nextIndex = 0;
    const makeBudgetFallbackEntry = (
      citation: CitationVerificationInput,
      index: number,
    ): ScienceCitationEntry => {
      const normalized = normalizeDoi(citation.doi);
      const doiValue = normalized.valid
        ? normalized.doi
        : citation.doi.trim().slice(0, 256) || 'unknown';
      return {
        id: (citation.id?.trim() || `cite-${index + 1}`).slice(0, 120),
        doi: doiValue,
        status: 'warn_unverified',
        reasons: ['batch_budget_exceeded'],
        sources: {
          crossref: 'timeout',
          openalex: 'timeout',
          semanticScholar: semanticScholarApiKey ? 'timeout' : 'skipped',
        },
        url: normalized.valid ? normalized.url : null,
      };
    };

    const worker = async () => {
      for (;;) {
        signal.throwIfAborted();
        const index = nextIndex;
        if (index >= bounded.length) return;
        nextIndex += 1;
        const { index: originalIndex, citation } = bounded[index]!;
        if (batchSignal.aborted) {
          entries[index] = makeBudgetFallbackEntry(citation, originalIndex);
          continue;
        }
        try {
          const result = await verifyCitation(
            citation,
            originalIndex,
            batchSignal,
          );
          entries[index] = result.entry;
          cacheHits += result.cacheHits;
          if (result.upstream429Sources.length > 0) {
            upstream429Count += result.upstream429Sources.length;
            for (const source of result.upstream429Sources)
              all429Sources.add(source);
          }
          localLimiterRejectedCount +=
            result.localLimiterRejectedSources.length;
          for (const source of result.localLimiterRejectedSources)
            allLocalLimitSources.add(source);
        } catch (error) {
          if (signal.aborted) throw error;
          if (batchSignal.aborted) {
            entries[index] = makeBudgetFallbackEntry(citation, originalIndex);
            continue;
          }
          throw error;
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    signal.throwIfAborted();

    const finalizedEntries = [
      ...invalidEntries,
      ...bounded.map(({ index, citation }, position) => ({
        index,
        entry: entries[position] ?? makeBudgetFallbackEntry(citation, index),
      })),
    ]
      .sort((left, right) => left.index - right.index)
      .map(({ index, entry }) => {
        if (!audit?.recordDeclarations) return entry;
        const { title, firstAuthor, year } = citations[index]!;
        const declaration = ScienceCitationDeclarationSchema.safeParse({
          title,
          firstAuthor,
          year,
        });
        return declaration.success
          ? { ...entry, declaration: declaration.data }
          : entry;
      });

    let verifiedCount = 0;
    let warnCount = unverifiedOverLimit;
    let retractedCount = 0;
    let fabricatedCount = invalidCount - invalidEntries.length;
    const warningIdSet = new Set<string>();
    const blockedCitations: ScienceGateBlockedCitation[] = [];

    for (const entry of finalizedEntries) {
      if (entry.status === 'verified') {
        verifiedCount += 1;
      } else if (entry.status === 'warn_unverified') {
        warnCount += 1;
        warningIdSet.add(`warn:doi:${entry.doi}`.slice(0, 120));
      } else if (entry.status === 'blocked_retracted') {
        retractedCount += 1;
        if (blockedCitations.length < 50) {
          blockedCitations.push({
            id: entry.id,
            doi: entry.doi,
            status: 'blocked_retracted',
            reasons:
              entry.reasons.length > 0 ? entry.reasons : ['retracted_paper'],
            retractionNoticeDoi: entry.retractionNoticeDoi ?? null,
            retractionReason: entry.retractionReason ?? null,
          });
        }
      } else if (entry.status === 'blocked_fabricated') {
        fabricatedCount += 1;
        if (blockedCitations.length < 50) {
          blockedCitations.push({
            id: entry.id,
            doi: entry.doi,
            status: 'blocked_fabricated',
            reasons:
              entry.reasons.length > 0 ? entry.reasons : ['fabricated_doi'],
          });
        }
      }
    }

    if (unverifiedOverLimit > 0) {
      warningIdSet.add('warn:batch:citation_limit_exceeded');
      finalizedEntries.push({
        id: 'batch-limit-warning',
        doi: `batch-limit-exceeded:${citations.length}`,
        status: 'warn_unverified',
        reasons: ['citation_batch_limit_exceeded'],
        sources: {
          crossref: 'skipped',
          openalex: 'skipped',
          semanticScholar: 'skipped',
        },
        url: null,
        title: `${unverifiedOverLimit} additional citation(s) exceeded the per-delivery verification limit (${MAX_CITATIONS_PER_BATCH})`,
      });
    }

    const blockedCount = retractedCount + fabricatedCount;
    const warningIds = [...warningIdSet].sort().slice(0, 50);

    let verdict: ScienceCitationVerdict;
    let blockedError: ScienceGateBlockedError | undefined;
    if (blockedCount > 0) {
      verdict = 'blocked';
      blockedError = {
        code: 'SCIENCE_CITATION_BLOCKED',
        message: `Delivery blocked by L1 citation gate: ${retractedCount} retracted and ${fabricatedCount} fabricated citation(s) detected. Remove or replace the blocked DOI(s) before publishing.`,
        blockedCitations,
      };
    } else if (warnCount > 0) {
      verdict = 'warn';
    } else {
      verdict = 'pass';
    }

    return {
      verdict,
      summary: {
        totalCitations: citations.length,
        verifiedCount,
        warnCount,
        blockedCount,
        retractedCount,
        fabricatedCount,
        warningIds,
        ...(Object.keys(providerSkipped).length > 0 ? { providerSkipped } : {}),
        entries: finalizedEntries,
        ...(blockedError ? { blockedError } : {}),
      },
      upstream429Count,
      upstream429Sources: [...all429Sources].sort(),
      localLimiterRejectedCount,
      localLimiterRejectedSources: [...allLocalLimitSources].sort(),
      cacheHits,
      elapsedMs: Math.round(performance.now() - started),
    };
  }

  return Object.freeze({
    verifyBatch,
    verifyCitation: (
      citation: CitationVerificationInput,
      signal: AbortSignal,
    ) => verifyCitation(citation, 0, signal),
    clearCaches() {
      crossrefCache.clear();
      openAlexCache.clear();
      s2Cache.clear();
    },
  });
}

export type CitationL1Verifier = ReturnType<typeof createCitationL1Verifier>;
