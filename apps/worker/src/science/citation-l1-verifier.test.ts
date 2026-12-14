import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CROSSREF_ORIGIN,
  OPENALEX_ORIGIN,
  SEMANTIC_SCHOLAR_ORIGIN,
  createCitationL1Verifier,
  createFileRetractionWatchReader,
  createInMemoryRetractionWatchReader,
  normalizeDoi,
  type ScienceCitationMetricEvent,
} from './citation-l1-verifier.js';
import {
  fetchOwnedScienceJson,
  type OwnedHttpsJsonFetcher,
} from './owned-https-json.js';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('citation-l1-verifier', () => {
  it('normalizes valid DOI forms and rejects malformed syntax', () => {
    expect(normalizeDoi('https://doi.org/10.1038/s41586-020-2649-2.')).toEqual({
      valid: true,
      doi: '10.1038/s41586-020-2649-2',
      url: 'https://doi.org/10.1038/s41586-020-2649-2',
    });
    expect(normalizeDoi('DOI: 10.1103/PhysRevB.99.014101;')).toEqual({
      valid: true,
      doi: '10.1103/physrevb.99.014101',
      url: 'https://doi.org/10.1103/physrevb.99.014101',
    });
    expect(normalizeDoi('FAKE-DOI-NOT-VALID')).toEqual({
      valid: false,
      raw: 'FAKE-DOI-NOT-VALID',
    });
  });

  it('blocks invalid DOI syntax past both the remote count and time limits', async () => {
    vi.stubEnv('ALLRICE_S2_API_KEY', '');
    const fetcher: OwnedHttpsJsonFetcher = async (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      });
    const verifier = createCitationL1Verifier({
      batchBudgetMs: 100,
      batchConcurrency: 1,
      retractionWatchReader: createInMemoryRetractionWatchReader([]),
      fetcher,
    });
    const citations = [
      ...Array.from({ length: 201 }, (_, index) => ({
        doi: `10.1000/long-batch-${index}`,
      })),
      { doi: 'invalid-after-budget' },
    ];
    const result = await verifier.verifyBatch(
      citations,
      new AbortController().signal,
    );
    expect(result).toMatchObject({
      verdict: 'blocked',
      summary: {
        totalCitations: 202,
        blockedCount: 1,
        fabricatedCount: 1,
        warnCount: 201,
        blockedError: {
          blockedCitations: [
            { doi: 'invalid-after-budget', status: 'blocked_fabricated' },
          ],
        },
      },
    });
    expect(result.summary.entries).toHaveLength(200);
    expect(result.summary.entries).toContainEqual(
      expect.objectContaining({ reasons: ['batch_budget_exceeded'] }),
    );
  });

  it('passes verified citations, skips Semantic Scholar when no commercial key is set, and caches 24h public metadata', async () => {
    vi.stubEnv('ALLRICE_S2_API_KEY', '');
    vi.stubEnv('ALLRICE_CROSSREF_MAILTO', 'science@allrice.example');
    const calls: {
      origin: string;
      path: string;
      headers: Record<string, string>;
    }[] = [];

    const fetcher: OwnedHttpsJsonFetcher = async (url, opts) => {
      calls.push({
        origin: url.origin,
        path: url.pathname,
        headers: opts.headers,
      });
      if (url.origin === CROSSREF_ORIGIN) {
        return {
          kind: 'ok',
          status: 200,
          byteLength: 120,
          data: {
            message: {
              title: ['Plane-Wave DFT Convergence for Crystalline Silicon'],
              author: [{ given: 'Ada', family: 'Lovelace' }],
              issued: { 'date-parts': [[2023]] },
              type: 'journal-article',
            },
          },
        };
      }
      if (url.origin === OPENALEX_ORIGIN) {
        return {
          kind: 'ok',
          status: 200,
          byteLength: 120,
          data: {
            title: 'Plane-Wave DFT Convergence for Crystalline Silicon',
            publication_year: 2023,
            is_retracted: false,
            authorships: [{ author: { display_name: 'Ada Lovelace' } }],
          },
        };
      }
      throw new Error(`Unexpected upstream origin: ${url.origin}`);
    };

    const verifier = createCitationL1Verifier({
      retractionWatchReader: createInMemoryRetractionWatchReader([]),
      fetcher,
    });

    const controller = new AbortController();
    const citation = {
      id: 'ref-1',
      doi: 'https://doi.org/10.1103/PhysRevB.107.014101',
      title: 'Plane-Wave DFT Convergence for Crystalline Silicon',
      firstAuthor: 'Lovelace',
      year: 2023,
    };

    const first = await verifier.verifyBatch([citation], controller.signal);
    expect(first.verdict).toBe('pass');
    expect(first.summary.verifiedCount).toBe(1);
    expect(first.summary.blockedCount).toBe(0);
    expect(first.summary.warnCount).toBe(0);
    expect(first.summary.warningIds).toEqual([]);
    expect(first.summary.providerSkipped).toEqual({
      semanticScholar: 'no_commercial_key',
    });
    expect(first.summary.entries[0]).toMatchObject({
      doi: '10.1103/physrevb.107.014101',
      status: 'verified',
      url: 'https://doi.org/10.1103/physrevb.107.014101',
      sources: {
        crossref: 'found',
        openalex: 'found',
        retractionWatch: 'found',
        semanticScholar: 'skipped',
      },
    });
    expect(calls.some((c) => c.origin === SEMANTIC_SCHOLAR_ORIGIN)).toBe(false);
    expect(
      calls.find((c) => c.origin === CROSSREF_ORIGIN)?.headers['user-agent'],
    ).toContain('mailto:science@allrice.example');

    // Second call must hit 24h DOI metadata cache with zero additional upstream fetches.
    const second = await verifier.verifyBatch([citation], controller.signal);
    expect(second.verdict).toBe('pass');
    expect(second.cacheHits).toBe(2);
    expect(calls).toHaveLength(2);
  });

  it('hard-blocks retracted DOIs via offline CSV snapshot, offline SQLite snapshot, Crossref update-to, and OpenAlex is_retracted', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rw-fixture-'));
    tempDirs.push(dir);

    // 1. Offline CSV snapshot (RFC-4180 quoted fields, uppercase DOI normalized to lowercase)
    const csvPath = join(dir, 'retraction-watch.csv');
    await writeFile(
      csvPath,
      [
        'Record ID,OriginalPaperDOI,RetractionDOI,RetractionDate,RetractionNature,Reason',
        '1001,"10.1038/RETRACTED-CSV","10.1038/NOTICE-CSV",2024-05-01,Retraction,"Data Fabrication; Image Duplication"',
        '1002,"10.1038/CORRECTION-ONLY","10.1038/CORR-1",2024-05-02,Correction,"Typo"',
      ].join('\n'),
      'utf8',
    );

    const timeoutFetcher: OwnedHttpsJsonFetcher = async () => ({
      kind: 'timeout',
    });
    const csvVerifier = createCitationL1Verifier({
      retractionWatchPath: csvPath,
      fetcher: timeoutFetcher,
    });
    const csvRes = await csvVerifier.verifyBatch(
      [{ doi: 'https://doi.org/10.1038/retracted-csv' }],
      new AbortController().signal,
    );
    // Even if online upstreams time out, offline Retraction Watch immediately hard-blocks!
    expect(csvRes.verdict).toBe('blocked');
    expect(csvRes.summary.retractedCount).toBe(1);
    expect(csvRes.summary.blockedError?.code).toBe('SCIENCE_CITATION_BLOCKED');
    expect(csvRes.summary.entries[0]).toMatchObject({
      status: 'blocked_retracted',
      retractionNoticeDoi: '10.1038/notice-csv',
      retractionDate: '2024-05-01',
      retractionReason: 'Data Fabrication; Image Duplication',
      sources: { retractionWatch: 'retracted' },
    });

    // 2. Offline SQLite snapshot (read-only O(1) lookup)
    const sqlitePath = join(dir, 'retraction-watch.sqlite');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(sqlitePath);
    db.exec(`
      create table retractions (
        original_paper_doi text primary key,
        retraction_doi text,
        retraction_date text,
        retraction_nature text,
        reason text
      );
      insert into retractions values (
        '10.1126/retracted-sqlite',
        '10.1126/notice-sqlite',
        '2025-01-15',
        'Retraction',
        'Unreliable diffraction dataset'
      );
    `);
    db.close();

    const sqliteReader = createFileRetractionWatchReader(sqlitePath);
    const sqliteHit = await sqliteReader.lookup(
      '10.1126/retracted-sqlite',
      new AbortController().signal,
    );
    expect(sqliteHit).toEqual({
      status: 'hit',
      record: {
        doi: '10.1126/retracted-sqlite',
        retractionNoticeDoi: '10.1126/notice-sqlite',
        retractionDate: '2025-01-15',
        nature: 'Retraction',
        reason: 'Unreliable diffraction dataset',
      },
    });
    expect(
      await sqliteReader.lookup(
        '10.1126/clean-paper',
        new AbortController().signal,
      ),
    ).toEqual({ status: 'clean' });

    // 3. Crossref update-to retraction
    const crossrefRetractedVerifier = createCitationL1Verifier({
      retractionWatchReader: createInMemoryRetractionWatchReader([]),
      fetcher: async (url) => {
        if (url.origin === CROSSREF_ORIGIN) {
          return {
            kind: 'ok',
            status: 200,
            byteLength: 100,
            data: {
              message: {
                title: ['Retracted Catalyst Study'],
                'update-to': [
                  { type: 'retraction', DOI: '10.1021/retraction-notice' },
                ],
              },
            },
          };
        }
        return {
          kind: 'ok',
          status: 200,
          byteLength: 80,
          data: { title: 'Retracted Catalyst Study', is_retracted: false },
        };
      },
    });
    const crRes = await crossrefRetractedVerifier.verifyBatch(
      [{ doi: '10.1021/jacs.00001' }],
      new AbortController().signal,
    );
    expect(crRes.verdict).toBe('blocked');
    expect(crRes.summary.entries[0]?.status).toBe('blocked_retracted');
    expect(crRes.summary.entries[0]?.retractionNoticeDoi).toBe(
      '10.1021/retraction-notice',
    );

    // 4. OpenAlex is_retracted === true
    const openAlexRetractedVerifier = createCitationL1Verifier({
      retractionWatchReader: createInMemoryRetractionWatchReader([]),
      fetcher: async (url) => {
        if (url.origin === CROSSREF_ORIGIN) {
          return {
            kind: 'ok',
            status: 200,
            byteLength: 80,
            data: { message: { title: ['Battery Electrolyte Claim'] } },
          };
        }
        return {
          kind: 'ok',
          status: 200,
          byteLength: 80,
          data: { title: 'Battery Electrolyte Claim', is_retracted: true },
        };
      },
    });
    const oaRes = await openAlexRetractedVerifier.verifyBatch(
      [{ doi: '10.1002/aenm.99999' }],
      new AbortController().signal,
    );
    expect(oaRes.verdict).toBe('blocked');
    expect(oaRes.summary.entries[0]?.status).toBe('blocked_retracted');
    expect(oaRes.summary.entries[0]?.reasons).toContain(
      'openalex_is_retracted',
    );
  });

  it('hard-blocks fabricated DOIs on dual-source 404 or deterministic metadata mismatch', async () => {
    const dual404Verifier = createCitationL1Verifier({
      retractionWatchReader: createInMemoryRetractionWatchReader([]),
      fetcher: async () => ({ kind: 'not_found', status: 404 }),
    });
    const res404 = await dual404Verifier.verifyBatch(
      [{ doi: '10.9999/nonexistent-fabricated-doi' }],
      new AbortController().signal,
    );
    expect(res404.verdict).toBe('blocked');
    expect(res404.summary.fabricatedCount).toBe(1);
    expect(res404.summary.entries[0]).toMatchObject({
      status: 'blocked_fabricated',
      reasons: ['doi_not_found_crossref_and_openalex'],
    });

    const mismatchVerifier = createCitationL1Verifier({
      retractionWatchReader: createInMemoryRetractionWatchReader([]),
      fetcher: async (url) => {
        if (url.origin === CROSSREF_ORIGIN) {
          return {
            kind: 'ok',
            status: 200,
            byteLength: 100,
            data: {
              message: {
                title: ['Clinical Trial of Cardiac Stents in Elderly Patients'],
                author: [{ given: 'John', family: 'Smith' }],
                issued: { 'date-parts': [[2011]] },
              },
            },
          };
        }
        return {
          kind: 'ok',
          status: 200,
          byteLength: 100,
          data: {
            title: 'Clinical Trial of Cardiac Stents in Elderly Patients',
            publication_year: 2011,
            is_retracted: false,
            authorships: [{ author: { display_name: 'John Smith' } }],
          },
        };
      },
    });
    const resMismatch = await mismatchVerifier.verifyBatch(
      [
        {
          doi: '10.1056/nejm-real-different-paper',
          title: 'First-Principles Lattice Dynamics of Silicon Carbide',
          firstAuthor: 'Curie',
          year: 2024,
        },
      ],
      new AbortController().signal,
      { recordDeclarations: true },
    );
    expect(resMismatch.verdict).toBe('blocked');
    expect(resMismatch.summary.fabricatedCount).toBe(1);
    const original = resMismatch.summary.entries[0]!;
    expect(original.declaration).toEqual({
      title: 'First-Principles Lattice Dynamics of Silicon Carbide',
      firstAuthor: 'Curie',
      year: 2024,
    });
    const rechecked = await mismatchVerifier.verifyBatch(
      [{ doi: original.doi, ...original.declaration }],
      new AbortController().signal,
    );
    expect(rechecked.summary.entries[0]?.status).toBe(original.status);
    expect(resMismatch.summary.entries[0]?.reasons).toEqual(
      expect.arrayContaining([
        'metadata_title_mismatch',
        'metadata_author_mismatch',
        'metadata_year_mismatch',
      ]),
    );
  });

  it('never false-blocks 429/timeout/5xx flakes and does not cache transient failures', async () => {
    const metrics: ScienceCitationMetricEvent[] = [];
    let attempt = 0;

    const flakyVerifier = createCitationL1Verifier({
      retractionWatchReader: createInMemoryRetractionWatchReader([]),
      onMetric: (event) => metrics.push(event),
      fetcher: async (url) => {
        attempt += 1;
        if (attempt <= 2) {
          // Crossref returns 404 while OpenAlex hits 429 -> MUST be warn_unverified, NEVER blocked_fabricated!
          if (url.origin === CROSSREF_ORIGIN) {
            return { kind: 'not_found', status: 404 };
          }
          return { kind: 'rate_limited', status: 429, retryAfterMs: 2_000 };
        }
        // On retry, OpenAlex recovers with 200 -> should now pass cleanly.
        return {
          kind: 'ok',
          status: 200,
          byteLength: 100,
          data: {
            title: 'Recovered DataCite Record',
            is_retracted: false,
          },
        };
      },
    });

    const first = await flakyVerifier.verifyBatch(
      [{ doi: '10.5281/zenodo.1234567' }],
      new AbortController().signal,
    );
    expect(first.verdict).toBe('warn');
    expect(first.summary.blockedCount).toBe(0);
    expect(first.summary.warnCount).toBe(1);
    expect(first.summary.warningIds).toEqual([
      'warn:doi:10.5281/zenodo.1234567',
    ]);
    expect(first.upstream429Count).toBe(1);
    expect(first.upstream429Sources).toEqual(['openalex']);
    expect(metrics).toEqual([
      {
        name: 'science.citation_l1.upstream_429',
        source: 'openalex',
        retryAfterMs: 2_000,
      },
    ]);

    const second = await flakyVerifier.verifyBatch(
      [{ doi: '10.5281/zenodo.1234567' }],
      new AbortController().signal,
    );
    expect(second.verdict).toBe('pass');
    expect(second.summary.verifiedCount).toBe(1);
  });

  it('counts a local limiter denial separately from an upstream 429 without changing verdicts', async () => {
    const fetcher = vi.fn(async (url: URL) =>
      url.origin === CROSSREF_ORIGIN
        ? { kind: 'rate_limited' as const, status: 429 as const }
        : { kind: 'not_found' as const, status: 404 as const },
    );
    const verifier = createCitationL1Verifier({
      retractionWatchReader: createInMemoryRetractionWatchReader([]),
      crossrefMaxRps: 1,
      openAlexMaxRps: 10,
      timeoutMs: 100,
      now: () => 42,
      fetcher,
    });
    const signal = new AbortController().signal;
    const upstream = await verifier.verifyBatch(
      [{ doi: '10.5281/zenodo.10001' }],
      signal,
    );
    const local = await verifier.verifyBatch(
      [{ doi: '10.5281/zenodo.10002' }],
      signal,
    );
    expect(upstream).toMatchObject({
      verdict: 'warn',
      upstream429Count: 1,
      upstream429Sources: ['crossref'],
      localLimiterRejectedCount: 0,
    });
    expect(local).toMatchObject({
      verdict: 'warn',
      upstream429Count: 0,
      upstream429Sources: [],
      localLimiterRejectedCount: 1,
      localLimiterRejectedSources: ['crossref'],
    });
    expect(
      fetcher.mock.calls.filter(([url]) => url.origin === CROSSREF_ORIGIN),
    ).toHaveLength(1);
  });

  it('uses Semantic Scholar only when commercial key is set and never leaks host secrets', async () => {
    const s2Secret = 's2-super-secret-commercial-key-999';
    const oaSecret = 'oa-super-secret-key-888';
    const seenHeaders: Record<string, string>[] = [];

    const verifier = createCitationL1Verifier({
      semanticScholarApiKey: s2Secret,
      openAlexApiKey: oaSecret,
      retractionWatchReader: createInMemoryRetractionWatchReader([]),
      fetcher: async (url, opts) => {
        seenHeaders.push(opts.headers);
        if (url.origin === SEMANTIC_SCHOLAR_ORIGIN) {
          expect(opts.headers['x-api-key']).toBe(s2Secret);
          return {
            kind: 'ok',
            status: 200,
            byteLength: 80,
            data: { title: 'Silicon Elastic Constants', year: 2024 },
          };
        }
        if (url.origin === CROSSREF_ORIGIN) {
          return {
            kind: 'ok',
            status: 200,
            byteLength: 80,
            data: { message: { title: ['Silicon Elastic Constants'] } },
          };
        }
        return {
          kind: 'ok',
          status: 200,
          byteLength: 80,
          data: { title: 'Silicon Elastic Constants', is_retracted: false },
        };
      },
    });

    const result = await verifier.verifyBatch(
      [{ doi: '10.1016/j.commatsci.2024.112001' }],
      new AbortController().signal,
    );
    expect(result.verdict).toBe('pass');
    expect(result.summary.providerSkipped).toBeUndefined();
    expect(result.summary.entries[0]?.sources.semanticScholar).toBe('found');
    expect(seenHeaders.some((h) => h['x-api-key'] === s2Secret)).toBe(true);

    // Zero secret leakage in serialized receipt summary.
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(s2Secret);
    expect(serialized).not.toContain(oaSecret);
  });

  it('serializes concurrent verifiers and another Graph endpoint below one request per second', async () => {
    vi.stubEnv('ALLRICE_S2_MIN_INTERVAL_MS', '');
    const starts: number[] = [];
    const signal = new AbortController().signal;
    const fetcher: OwnedHttpsJsonFetcher = async (url) => {
      if (url.origin === SEMANTIC_SCHOLAR_ORIGIN) {
        const now = performance.now();
        const last = starts.at(-1);
        starts.push(now);
        if (last !== undefined && now - last <= 1_000)
          return { kind: 'rate_limited', status: 429 };
      }
      return {
        kind: 'ok',
        status: 200,
        byteLength: 80,
        data: {
          title: 'Elastic Constants',
          message: { title: ['Elastic Constants'] },
        },
      };
    };
    const newVerifier = () =>
      createCitationL1Verifier({
        semanticScholarApiKey: 's2-test',
        retractionWatchReader: createInMemoryRetractionWatchReader([]),
        fetcher,
      });
    const [first, second, search] = await Promise.all([
      newVerifier().verifyBatch([{ doi: '10.1000/first' }], signal),
      newVerifier().verifyBatch([{ doi: '10.1000/second' }], signal),
      fetchOwnedScienceJson(
        new URL(
          '/graph/v1/paper/search?query=elastic',
          SEMANTIC_SCHOLAR_ORIGIN,
        ),
        {
          allowedOrigins: [SEMANTIC_SCHOLAR_ORIGIN],
          signal,
          fetcher,
        },
      ),
    ]);
    expect(starts).toHaveLength(3);
    for (let i = 1; i < starts.length; i++)
      expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(1_150);
    for (const result of [first, second]) {
      expect(result.upstream429Count).toBe(0);
      expect(result.summary.entries[0]?.sources.semanticScholar).toBe('found');
    }
    expect(search.kind).toBe('ok');
  }, 10_000);

  it.each(['1000', '1149', '10001', 'NaN', '1300.5'])(
    'rejects unsafe Semantic Scholar intervals (%s) before transport',
    async (value) => {
      vi.stubEnv('ALLRICE_S2_MIN_INTERVAL_MS', value);
      const fetcher = vi.fn();
      await expect(
        fetchOwnedScienceJson(
          new URL('/graph/v1/paper/search', SEMANTIC_SCHOLAR_ORIGIN),
          {
            allowedOrigins: [SEMANTIC_SCHOLAR_ORIGIN],
            signal: new AbortController().signal,
            fetcher,
          },
        ),
      ).rejects.toThrow('ALLRICE_S2_MIN_INTERVAL_MS');
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it('handles SICI parentheses, %2F URL encoding, JATS/LaTeX titles, CJK surname order, preprint year deltas, >200 batch limit, and SQLite Correction-before-Retraction', async () => {
    // 1. DOI normalization edge cases
    const sici = normalizeDoi(
      'https://doi.org/10.1002/(SICI)1521-3773(1999)38:1)',
    );
    expect(sici.valid).toBe(true);
    if (sici.valid) {
      expect(sici.doi).toBe('10.1002/(sici)1521-3773(1999)38:1');
    }
    const encoded = normalizeDoi(
      'https://doi.org/10.1002%2Fadma.202000001?utm_source=test#sec1',
    );
    expect(encoded.valid).toBe(true);
    if (encoded.valid) {
      expect(encoded.doi).toBe('10.1002/adma.202000001');
      expect(encoded.url).toBe('https://doi.org/10.1002/adma.202000001');
    }
    expect(normalizeDoi('10.1002/../secret').valid).toBe(false);

    // 2. SQLite Retraction Watch: Correction row BEFORE Retraction row MUST NOT mask retraction!
    const { DatabaseSync } = await import('node:sqlite');
    const multiDir = await mkdtemp(join(tmpdir(), 'science-l1-multi-'));
    const sqlitePath = join(multiDir, 'retraction-multi.sqlite');
    try {
      const sqliteDb = new DatabaseSync(sqlitePath);
      try {
        sqliteDb.exec(`
        create table retractions (
          OriginalPaperDOI text,
          RetractionDOI text,
          RetractionNature text,
          Reason text
        );
        insert into retractions values
          ('10.1038/multi-row-retracted', '10.1038/corr-1', 'Correction', 'Typo in figure'),
          ('10.1038/multi-row-retracted', '10.1038/retr-2', 'Retraction', 'Data fabrication');
      `);
      } finally {
        sqliteDb.close();
      }

      const secretKey = 'openalex-top-secret-999';
      const verifier = createCitationL1Verifier({
        retractionWatchPath: sqlitePath,
        openAlexApiKey: secretKey,
        fetcher: async (url) => {
          if (url.pathname.includes('multi-row-retracted')) {
            return {
              kind: 'ok',
              status: 200,
              byteLength: 60,
              data:
                url.origin === CROSSREF_ORIGIN
                  ? { message: { title: ['Some Retracted Study'] } }
                  : { title: 'Some Retracted Study', is_retracted: false },
            };
          }
          if (url.pathname.includes('jats-cjk-paper')) {
            return {
              kind: 'ok',
              status: 200,
              byteLength: 140,
              data:
                url.origin === CROSSREF_ORIGIN
                  ? {
                      message: {
                        title: [
                          '<scp>Li</scp>FePO<sub>4</sub> Cathode Stability and <italic>In Situ</italic> Diffraction',
                        ],
                        author: [{ given: 'Wei', family: 'Zhang' }],
                        issued: { 'date-parts': [[2024]] },
                        'published-online': { 'date-parts': [[2021]] },
                      },
                    }
                  : {
                      title:
                        'LiFePO4 Cathode Stability and In Situ Diffraction',
                      publication_year: 2024,
                      is_retracted: false,
                      authorships: [{ author: { display_name: 'Wei Zhang' } }],
                    },
            };
          }
          if (url.pathname.includes('short-preprint-delta')) {
            return {
              kind: 'ok',
              status: 200,
              byteLength: 100,
              data:
                url.origin === CROSSREF_ORIGIN
                  ? {
                      message: {
                        title: ['Graphene'],
                        author: [{ given: 'Wei', family: 'Zhang' }],
                        issued: { 'date-parts': [[2024]] },
                      },
                    }
                  : {
                      title: 'Graphene',
                      publication_year: 2024,
                      is_retracted: false,
                      authorships: [{ author: { display_name: 'Wei Zhang' } }],
                    },
            };
          }
          return {
            kind: 'ok',
            status: 200,
            byteLength: 80,
            data:
              url.origin === CROSSREF_ORIGIN
                ? { message: { title: ['Valid Materials Study'] } }
                : { title: 'Valid Materials Study', is_retracted: false },
          };
        },
      });

      // Multi-row SQLite retraction detected despite Correction appearing first.
      const multiRes = await verifier.verifyCitation(
        { doi: '10.1038/multi-row-retracted' },
        new AbortController().signal,
      );
      expect(multiRes.entry.status).toBe('blocked_retracted');
      expect(multiRes.entry.retractionNoticeDoi).toBe('10.1038/retr-2');

      // JATS XML + CJK "Zhang Wei" + online-first 2021 vs issued 2024 passes cleanly!
      const jatsRes = await verifier.verifyCitation(
        {
          doi: '10.1038/jats-cjk-paper',
          title: '\\textbf{LiFePO4} Cathode Stability and In Situ Diffraction',
          firstAuthor: 'Zhang Wei',
          year: 2021,
        },
        new AbortController().signal,
      );
      expect(jatsRes.entry.status).toBe('verified');

      // Isolated year delta on short title downgrades to warn_unverified (NOT unoverridable blocked_fabricated).
      const preprintRes = await verifier.verifyCitation(
        {
          doi: '10.1038/short-preprint-delta',
          title: 'Graphene',
          firstAuthor: 'Zhang Wei',
          year: 2020,
        },
        new AbortController().signal,
      );
      expect(preprintRes.entry.status).toBe('warn_unverified');
      expect(preprintRes.entry.reasons).toContain('metadata_year_mismatch');

      // >200 citations MUST NOT silently pass: emits warn:batch:citation_limit_exceeded with <= 200 entries.
      const bigBatch = Array.from({ length: 205 }, (_, i) => ({
        doi: `10.1016/j.mat.2024.${String(i + 1).padStart(6, '0')}`,
      }));
      const bigVerifier = createCitationL1Verifier({
        retractionWatchReader: createInMemoryRetractionWatchReader([]),
        crossrefMaxRps: 1_000,
        openAlexMaxRps: 1_000,
        fetcher: async (url) => ({
          kind: 'ok',
          status: 200,
          byteLength: 60,
          data:
            url.origin === CROSSREF_ORIGIN
              ? { message: { title: ['Valid Batch Paper'] } }
              : { title: 'Valid Batch Paper', is_retracted: false },
        }),
      });
      const bigResult = await bigVerifier.verifyBatch(
        bigBatch,
        new AbortController().signal,
      );
      expect(bigResult.verdict).toBe('warn');
      expect(bigResult.summary.entries).toHaveLength(200);
      expect(bigResult.summary.totalCitations).toBe(bigBatch.length);
      expect(bigResult.summary.warningIds).toContain(
        'warn:batch:citation_limit_exceeded',
      );

      // Aborted OpenAlex fetch MUST NOT leak api_key in thrown error!
      const abortController = new AbortController();
      const leakyVerifier = createCitationL1Verifier({
        openAlexApiKey: secretKey,
        retractionWatchReader: createInMemoryRetractionWatchReader([]),
        fetcher: async (url) => {
          abortController.abort();
          throw new Error(`fetch failed for ${url.toString()}`);
        },
      });
      let thrownMessage = '';
      try {
        await leakyVerifier.verifyCitation(
          { doi: '10.1038/abort-secret-test' },
          abortController.signal,
        );
      } catch (error) {
        thrownMessage = error instanceof Error ? error.message : String(error);
      }
      expect(thrownMessage).not.toContain(secretKey);

      // Regression [P2-4]: CSV skips Erratum & Corrigendum (parity with SQLite), never lets
      // a trailing Erratum overwrite an earlier Retraction, and 6-way concurrent cold-start
      // SQLite lookups serialize cleanly on pendingSqliteInit without FD leaks.
      const csvPath = join(multiDir, 'retraction-parity.csv');
      await writeFile(
        csvPath,
        [
          'Record ID,Title,Subject,Institution,Journal,Publisher,Country,Author,URLS,ArticleType,RetractionDate,RetractionDOI,RetractionPubMedID,OriginalPaperDate,OriginalPaperDOI,OriginalPaperPubMedID,RetractionNature,Reason,Paywalled,Notes',
          '1,Paper A,Mat,Inst,J,Pub,US,Auth,,Article,2024,10.1038/err-1,,2023,10.1038/erratum-only,,Erratum,Minor typo,No,',
          '2,Paper B,Mat,Inst,J,Pub,US,Auth,,Article,2024,10.1038/corrig-1,,2023,10.1038/corrigendum-only,,Corrigendum,Label fix,No,',
          '3,Paper C,Mat,Inst,J,Pub,US,Auth,,Article,2024,10.1038/retr-c,,2022,10.1038/retracted-then-erratum,,Retraction,Falsification,No,',
          '4,Paper C,Mat,Inst,J,Pub,US,Auth,,Article,2025,10.1038/err-c,,2022,10.1038/retracted-then-erratum,,Erratum,Note update,No,',
        ].join('\n'),
        'utf8',
      );
      const csvParityVerifier = createCitationL1Verifier({
        retractionWatchPath: csvPath,
        fetcher: async (url) => ({
          kind: 'ok',
          status: 200,
          byteLength: 80,
          data:
            url.origin === CROSSREF_ORIGIN
              ? { message: { title: ['Parity Study'] } }
              : { title: 'Parity Study', is_retracted: false },
        }),
      });
      const csvBatch = await csvParityVerifier.verifyBatch(
        [
          { doi: '10.1038/erratum-only' },
          { doi: '10.1038/corrigendum-only' },
          { doi: '10.1038/retracted-then-erratum' },
        ],
        new AbortController().signal,
      );
      expect(csvBatch.summary.entries[0]?.status).toBe('verified');
      expect(csvBatch.summary.entries[1]?.status).toBe('verified');
      expect(csvBatch.summary.entries[2]?.status).toBe('blocked_retracted');
      expect(csvBatch.summary.entries[2]?.retractionNoticeDoi).toBe(
        '10.1038/retr-c',
      );

      // 6-way concurrent cold-start SQLite lookup on a fresh verifier instance
      const coldSqliteVerifier = createCitationL1Verifier({
        retractionWatchPath: sqlitePath,
        crossrefMaxRps: 1_000,
        openAlexMaxRps: 1_000,
        fetcher: async (url) => ({
          kind: 'ok',
          status: 200,
          byteLength: 60,
          data:
            url.origin === CROSSREF_ORIGIN
              ? { message: { title: ['Cold Start Study'] } }
              : { title: 'Cold Start Study', is_retracted: false },
        }),
      });
      const coldBatch = await coldSqliteVerifier.verifyBatch(
        [
          { doi: '10.1038/multi-row-retracted' },
          { doi: '10.1038/cold-1' },
          { doi: '10.1038/cold-2' },
          { doi: '10.1038/cold-3' },
          { doi: '10.1038/cold-4' },
          { doi: '10.1038/cold-5' },
        ],
        new AbortController().signal,
      );
      expect(coldBatch.summary.retractedCount).toBe(1);
      expect(coldBatch.summary.verifiedCount).toBe(5);
    } finally {
      await rm(multiDir, { recursive: true, force: true });
    }
  });
});
