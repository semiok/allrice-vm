import { createHash, randomUUID } from 'node:crypto';
import type {
  DEntryNativeRunCandidate,
  DEntryNativeRunJournalOwner,
  getDatabase,
} from '@allrice/database';
import { createFileArchive } from '@allrice/file-archives';
import { describe, expect, it, vi } from 'vitest';
import {
  CROSSREF_ORIGIN,
  createCitationL1Verifier,
  createInMemoryRetractionWatchReader,
} from './citation-l1-verifier.js';
import {
  createDeliveryScienceGateEvaluator,
  extractScienceDeliveryArtifacts,
  parseBibtexCitations,
  type DeliveryScienceGateMetricEvent,
} from './delivery-science-gate.js';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';
const OWNER_ID = '33333333-3333-4333-8333-333333333333';
const EMPLOYEE_ID = '44444444-4444-4444-8444-444444444444';
const RUN_ID = '55555555-5555-4555-8555-555555555555';

function makeFile(
  path: string,
  content: Buffer | Uint8Array,
  format: 'zip' | 'markdown' | 'json',
) {
  const bytes = Buffer.from(content);
  const checksum = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  return {
    path,
    bytes,
    prefix: 'dsh-delivery:prefix:',
    requestId: 'dsh-delivery:prefix:occ1',
    format,
    object: {
      id: randomUUID(),
      organizationId: ORG_ID,
      workspaceId: WORKSPACE_ID,
      ownerId: OWNER_ID,
      mediaType: format === 'zip' ? 'application/zip' : 'text/markdown',
      checksum,
      sizeBytes: bytes.length,
      retentionUntil: null,
      deletedAt: null,
      immutable: true,
      key: `exports/${randomUUID()}`,
    },
  };
}

describe('delivery-science-gate', () => {
  it('parses BibTeX citations cleanly including nested braces and multiple entries', () => {
    const bib = `
      @article{perdew1996,
        author = {Perdew, John P. and Burke, Kieron and Ernzerhof, Matthias},
        title = {{Generalized Gradient Approximation Made Simple}},
        year = {1996},
        doi = {10.1103/PhysRevLett.77.3865}
      }
      @article{giannozzi2020,
        author = "Giannozzi, Paolo and Baseggio, Oscar",
        title = "Quantum ESPRESSO toward the exascale",
        year = 2020,
        doi = "10.1063/5.0005082"
      }
    `;
    const parsed = parseBibtexCitations(bib, 'bundle/references.bib');
    expect(parsed).toEqual([
      {
        id: 'perdew1996',
        doi: '10.1103/PhysRevLett.77.3865',
        title: 'Generalized Gradient Approximation Made Simple',
        firstAuthor: 'Perdew, John P.',
        year: 1996,
        sourceFile: 'bundle/references.bib',
      },
      {
        id: 'giannozzi2020',
        doi: '10.1063/5.0005082',
        title: 'Quantum ESPRESSO toward the exascale',
        firstAuthor: 'Giannozzi, Paolo',
        year: 2020,
        sourceFile: 'bundle/references.bib',
      },
    ]);
  });

  it('unpacks ZIP science bundles safely, strips secret keys from envLock, and deduplicates citations', async () => {
    const zipBytes = await createFileArchive([
      {
        path: 'manifest.json',
        bytes: Buffer.from(
          JSON.stringify({
            type: 'research-computation-bundle',
            envLock: {
              solver: 'Quantum ESPRESSO 7.5',
              apiKey: 'should-be-stripped',
              nested: { token: 'strip-me', threads: 2 },
            },
          }),
        ),
      },
      {
        path: 'inputs/pw.in',
        bytes: Buffer.from('&CONTROL calculation="scf" /\n'),
      },
      {
        path: 'environment/lock.json',
        bytes: Buffer.from(
          JSON.stringify({
            arch: 'linux/arm64',
            memoryTierMiB: 4096,
            secretHeader: 'must-not-appear',
          }),
        ),
      },
      {
        path: 'citations.json',
        bytes: Buffer.from(
          JSON.stringify({
            citations: [
              {
                id: 'pbe',
                doi: '10.1103/PhysRevLett.77.3865',
                title: 'Generalized Gradient Approximation Made Simple',
                firstAuthor: 'Perdew',
                year: 1996,
              },
            ],
          }),
        ),
      },
      {
        path: 'results/report.md',
        bytes: Buffer.from(
          'See https://doi.org/10.1103/PhysRevLett.77.3865 and doi:10.1063/5.0005082.',
        ),
      },
    ]);

    const extracted = await extractScienceDeliveryArtifacts(
      [makeFile('/work/qe-convergence.zip', zipBytes, 'zip')],
      new AbortController().signal,
    );

    expect(extracted.manifestType).toBe('research-computation-bundle');
    expect(extracted.inputTreeDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(extracted.outputTreeDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(extracted.envLock).toEqual({
      solver: 'Quantum ESPRESSO 7.5',
      nested: { threads: 2 },
      arch: 'linux/arm64',
      memoryTierMiB: 4096,
    });
    expect(JSON.stringify(extracted.envLock)).not.toContain(
      'should-be-stripped',
    );
    expect(JSON.stringify(extracted.envLock)).not.toContain('strip-me');
    expect(JSON.stringify(extracted.envLock)).not.toContain('must-not-appear');
    // Structured citation takes precedence over bare markdown hit for same DOI; second DOI is preserved.
    expect(extracted.citations).toHaveLength(2);
    expect(extracted.citations[0]).toMatchObject({
      id: 'pbe',
      doi: '10.1103/PhysRevLett.77.3865',
      firstAuthor: 'Perdew',
      year: 1996,
    });
    expect(extracted.citations[1]?.doi).toBe('10.1063/5.0005082');
  });

  it('returns null with zero overhead when materials-science pack is disabled, and emits sanitized metrics when enabled', async () => {
    const metrics: DeliveryScienceGateMetricEvent[] = [];
    const verifierSpy = vi.fn(async () => ({
      kind: 'rate_limited' as const,
      status: 429 as const,
      retryAfterMs: 1_000,
    }));
    const verifier = createCitationL1Verifier({
      retractionWatchReader: createInMemoryRetractionWatchReader([]),
      fetcher: async (url) => {
        if (url.origin === CROSSREF_ORIGIN) return verifierSpy();
        return {
          kind: 'ok',
          status: 200,
          byteLength: 50,
          data: { title: 'Test', is_retracted: false },
        };
      },
    });

    const candidate = {
      organizationId: ORG_ID,
      workspaceId: WORKSPACE_ID,
      ownerId: OWNER_ID,
      runId: RUN_ID,
    } as DEntryNativeRunCandidate;
    const scope = {
      employeeInstanceId: EMPLOYEE_ID,
    } as DEntryNativeRunJournalOwner;
    const fakeSql = {} as ReturnType<typeof getDatabase>;

    // Disabled -> immediate null, zero upstream calls, zero metrics.
    const disabledEvaluator = createDeliveryScienceGateEvaluator({
      verifier,
      onMetric: (m) => metrics.push(m),
      readPackState: async () => ({ enabled: false }),
    });
    const disabledResult = await disabledEvaluator({
      candidate,
      scope,
      files: [
        makeFile(
          '/work/report.md',
          Buffer.from('doi:10.1038/s41586-020-2649-2'),
          'markdown',
        ),
      ],
      sql: fakeSql,
      signal: new AbortController().signal,
    });
    expect(disabledResult).toBeNull();
    expect(verifierSpy).not.toHaveBeenCalled();
    expect(metrics).toHaveLength(0);

    // Enabled -> runs L1 verifier and emits sanitized verdict + 429 metrics.
    const enabledEvaluator = createDeliveryScienceGateEvaluator({
      verifier,
      onMetric: (m) => metrics.push(m),
      readPackState: async () => ({
        enabled: true,
        packId: 'allrice.materials-science',
        packVersion: '1.0.0',
        releaseDigest: 'sha256:' + 'a'.repeat(64),
        memoryTierMiB: 4096,
        revision: 1,
      }),
    });
    const enabledResult = await enabledEvaluator({
      candidate,
      scope,
      files: [
        makeFile(
          '/work/report.md',
          Buffer.from('doi:10.1038/s41586-020-2649-2'),
          'markdown',
        ),
      ],
      sql: fakeSql,
      signal: new AbortController().signal,
    });
    expect(enabledResult?.verdict).toBe('warn');
    expect(metrics.map((m) => m.name)).toEqual([
      'science.citation_l1.upstream_429',
      'science.citation_l1.verdict',
    ]);
  });
});
