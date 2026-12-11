import { lstat, readFile, realpath } from 'node:fs/promises';
import { extname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as wait } from 'node:timers/promises';
import { LRUCache } from 'lru-cache';
import type {
  ScienceCitationEntry,
  ScienceCitationSourceOutcome,
  ScienceCitationSummary,
  ScienceGateBlockedCitation,
  ScienceGateBlockedError,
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

const DOI_SYNTAX = /^10\.\d{4,9}\/[^\s"<>]+$/;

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
  if (!raw || raw.length > 256) return { valid: false, raw };
  let cleaned = raw
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .trim();
  // Strip trailing sentence punctuation when unbalanced.
  while (/[.,;]$/.test(cleaned)) {
    cleaned = cleaned.slice(0, -1);
  }
  while (cleaned.endsWith(')') && !cleaned.includes('(')) {
    cleaned = cleaned.slice(0, -1);
  }
  const normalized = cleaned.toLowerCase();
  if (!DOI_SYNTAX.test(normalized) || normalized.length > 256) {
    return { valid: false, raw };
  }
  return {
    valid: true,
    doi: normalized,
    url: `https://doi.org/${encodeURI(normalized)}`,
  };
}

class SlidingWindowRateLimiter {
  private readonly timestamps: number[] = [];
  private tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly maxPerSecond: number,
    private readonly now: () => number,
  ) {}

  acquire(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const run = this.tail.then(async () => {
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
          return;
        }
        const waitMs = Math.max(1, 1_000 - (current - this.timestamps[0]!));
        await wait(waitMs, undefined, { signal });
      }
    });
    this.tail = run.catch(() => {});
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
    // Skip non-retraction correction/expression-of-concern rows if nature explicitly says correction.
    if (nature && /^correction$/i.test(nature)) continue;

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

  async function lookupSqlite(
    resolvedPath: string,
    normalizedDoi: string,
    signal: AbortSignal,
  ): Promise<RetractionWatchLookupResult> {
    signal.throwIfAborted();
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(resolvedPath, { readOnly: true });
    try {
      const tableRow = db
        .prepare(
          "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by case when lower(name) = 'retractions' then 0 else 1 end, name limit 1",
        )
        .get() as { name?: string } | undefined;
      if (!tableRow?.name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(tableRow.name)) {
        return { status: 'error' };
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
      const doiCol = findCol(['originalpaperdoi', 'original_paper_doi', 'doi']);
      if (!doiCol || !/^[A-Za-z_][A-Za-z0-9_ ]*$/.test(doiCol)) {
        return { status: 'error' };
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
      const row = db
        .prepare(
          `select ${selectCols} from "${tableRow.name}" where lower(${safeCol(doiCol)}) = ? limit 1`,
        )
        .get(normalizedDoi) as
        | {
            doi?: string;
            notice_doi?: string | null;
            retraction_date?: string | null;
            reason?: string | null;
            nature?: string | null;
          }
        | undefined;
      if (!row?.doi) return { status: 'clean' };
      if (row.nature && /^correction$/i.test(row.nature.trim()))
        return { status: 'clean' };
      const parsedNotice = row.notice_doi
        ? normalizeDoi(row.notice_doi)
        : undefined;
      return {
        status: 'hit',
        record: {
          doi: normalizedDoi,
          ...(parsedNotice?.valid
            ? { retractionNoticeDoi: parsedNotice.doi }
            : {}),
          ...(row.retraction_date
            ? { retractionDate: row.retraction_date.trim().slice(0, 64) }
            : {}),
          ...(row.reason ? { reason: row.reason.trim().slice(0, 500) } : {}),
          ...(row.nature ? { nature: row.nature.trim().slice(0, 120) } : {}),
        },
      };
    } finally {
      db.close();
    }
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
          return await lookupSqlite(resolved, normalizedDoi, signal);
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
      readonly retryAfterMs?: number;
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

  let year: number | undefined;
  for (const field of [
    'issued',
    'published-print',
    'published-online',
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
      year = parts[0][0];
      break;
    }
  }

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

function tokenizeTitle(title: string): string[] {
  return title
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

function extractSurname(author: string): string {
  const normalized = author
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
  if (!normalized) return '';
  // Handle "Family, Given" vs "Given Family".
  const commaParts = normalized.split(',');
  const candidate =
    commaParts.length >= 2 && commaParts[0]!.trim().length >= 2
      ? commaParts[0]!.trim()
      : normalized;
  const tokens = candidate
    .replace(/[^a-z0-9\p{Script=Han}\s-]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return tokens.at(-1) ?? '';
}

function checkDeterministicMetadataMismatch(
  declared: CitationVerificationInput,
  upstream: ProviderDoiFact,
): string[] {
  const mismatches: string[] = [];
  let titleMatchedStrongly = false;

  if (declared.title && upstream.title) {
    const titleCmp = computeTitleOverlap(declared.title, upstream.title);
    if (titleCmp.comparable) {
      if (titleCmp.overlap < 0.25) {
        mismatches.push('metadata_title_mismatch');
      } else if (titleCmp.overlap >= 0.5) {
        titleMatchedStrongly = true;
      }
    }
  }

  if (
    declared.firstAuthor &&
    upstream.authors &&
    upstream.authors.length > 0 &&
    !titleMatchedStrongly
  ) {
    const declaredSurname = extractSurname(declared.firstAuthor);
    if (declaredSurname.length >= 2) {
      const upstreamSurnames = upstream.authors
        .map(extractSurname)
        .filter((s) => s.length >= 2);
      if (
        upstreamSurnames.length > 0 &&
        !upstreamSurnames.some(
          (surname) =>
            surname === declaredSurname ||
            surname.includes(declaredSurname) ||
            declaredSurname.includes(surname),
        )
      ) {
        mismatches.push('metadata_author_mismatch');
      }
    }
  }

  if (
    declared.year !== undefined &&
    upstream.year !== undefined &&
    Math.abs(declared.year - upstream.year) > 2 &&
    !titleMatchedStrongly
  ) {
    mismatches.push('metadata_year_mismatch');
  }

  return mismatches;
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

    await crossrefLimiter.acquire(signal);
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
        ...(res.kind === 'rate_limited' && res.retryAfterMs !== undefined
          ? { retryAfterMs: res.retryAfterMs }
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

    await openAlexLimiter.acquire(signal);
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
        ...(res.kind === 'rate_limited' && res.retryAfterMs !== undefined
          ? { retryAfterMs: res.retryAfterMs }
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

    await s2Limiter.acquire(signal);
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
        ...(res.kind === 'rate_limited' && res.retryAfterMs !== undefined
          ? { retryAfterMs: res.retryAfterMs }
          : {}),
      };
    }
    const fact = extractSemanticScholarFact(res.data);
    if (!fact) return { ok: false, outcome: 'upstream_error' };
    s2Cache.set(doi, fact);
    return { ok: true, fact, fromCache: false };
  }

  async function verifyCitation(
    citation: CitationVerificationInput,
    index: number,
    signal: AbortSignal,
  ): Promise<{
    entry: ScienceCitationEntry;
    upstream429Sources: string[];
    cacheHits: number;
  }> {
    signal.throwIfAborted();
    const normalized = normalizeDoi(citation.doi);
    const entryId = (citation.id?.trim() || `cite-${index + 1}`).slice(0, 120);

    if (!normalized.valid) {
      return {
        entry: {
          id: entryId,
          doi: normalized.raw.slice(0, 256) || 'invalid-doi',
          status: 'blocked_fabricated',
          reasons: ['invalid_doi_syntax'],
          sources: {},
          url: null,
        },
        upstream429Sources: [],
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
    let cacheHits = 0;

    if (crossrefRes.ok && crossrefRes.fromCache) cacheHits += 1;
    if (openAlexRes.ok && openAlexRes.fromCache) cacheHits += 1;
    if ('ok' in s2Res && s2Res.ok && s2Res.fromCache) cacheHits += 1;

    if (!crossrefRes.ok && crossrefRes.outcome === 'rate_limited')
      upstream429Sources.push('crossref');
    if (!openAlexRes.ok && openAlexRes.outcome === 'rate_limited')
      upstream429Sources.push('openalex');
    if ('ok' in s2Res && !s2Res.ok && s2Res.outcome === 'rate_limited')
      upstream429Sources.push('semantic_scholar');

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

    const primaryMetadata =
      (crossrefFact && crossrefFact.status !== 'not_found'
        ? crossrefFact
        : undefined) ??
      (openAlexFact && openAlexFact.status !== 'not_found'
        ? openAlexFact
        : undefined) ??
      (s2Fact && s2Fact.status !== 'not_found' ? s2Fact : undefined);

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
        cacheHits,
      };
    }

    // 3. Fabricated check B: deterministic metadata mismatch against authoritative record.
    if (primaryMetadata) {
      const mismatches = checkDeterministicMetadataMismatch(
        citation,
        primaryMetadata,
      );
      if (mismatches.length > 0) {
        return {
          entry: {
            id: entryId,
            doi,
            status: 'blocked_fabricated',
            reasons: mismatches,
            sources,
            url: normalized.url,
            title: primaryMetadata.title ?? null,
            firstAuthor: primaryMetadata.firstAuthor ?? null,
            year: primaryMetadata.year ?? null,
          },
          upstream429Sources,
          cacheHits,
        };
      }
    }

    // 4. Non-blocking warning check (NEVER false-block network flakes, 429, 5xx, timeout,
    // or single-source outage preventing cross-verification).
    const warnReasons: string[] = [];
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
      cacheHits,
    };
  }

  async function verifyBatch(
    citations: readonly CitationVerificationInput[],
    signal: AbortSignal,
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
        cacheHits: 0,
        elapsedMs: Math.round(performance.now() - started),
      };
    }

    const bounded = citations.slice(0, MAX_CITATIONS_PER_BATCH);
    const entries: ScienceCitationEntry[] = [];
    const all429Sources = new Set<string>();
    let upstream429Count = 0;
    let cacheHits = 0;

    for (let i = 0; i < bounded.length; i += 1) {
      signal.throwIfAborted();
      const result = await verifyCitation(bounded[i]!, i, signal);
      entries.push(result.entry);
      cacheHits += result.cacheHits;
      if (result.upstream429Sources.length > 0) {
        upstream429Count += result.upstream429Sources.length;
        for (const source of result.upstream429Sources)
          all429Sources.add(source);
      }
    }

    let verifiedCount = 0;
    let warnCount = 0;
    let retractedCount = 0;
    let fabricatedCount = 0;
    const warningIdSet = new Set<string>();
    const blockedCitations: ScienceGateBlockedCitation[] = [];

    for (const entry of entries) {
      if (entry.status === 'verified') {
        verifiedCount += 1;
      } else if (entry.status === 'warn_unverified') {
        warnCount += 1;
        const warnId = `warn:doi:${entry.doi}`.slice(0, 120);
        warningIdSet.add(warnId);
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
        totalCitations: entries.length,
        verifiedCount,
        warnCount,
        blockedCount,
        retractedCount,
        fabricatedCount,
        warningIds,
        ...(Object.keys(providerSkipped).length > 0 ? { providerSkipped } : {}),
        entries,
        ...(blockedError ? { blockedError } : {}),
      },
      upstream429Count,
      upstream429Sources: [...all429Sources].sort(),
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
