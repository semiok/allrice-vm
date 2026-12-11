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

  it('ignores non-DOI string arrays in arbitrary JSON/manifests, preserves parenthesized SICI DOIs in Markdown, and degrades corrupt ZIPs cleanly to warn', async () => {
    // Arbitrary materials JSON arrays MUST NOT produce false DOI citations.
    const extractedJson = await extractScienceDeliveryArtifacts(
      [
        makeFile(
          '/work/elements.json',
          Buffer.from(JSON.stringify(['Li', 'Fe', 'P', 'O'])),
          'json',
        ),
        makeFile(
          '/work/mp_ids.json',
          Buffer.from(JSON.stringify(['mp-149', 'mp-19017'])),
          'json',
        ),
        makeFile(
          '/work/manifest.json',
          Buffer.from(
            JSON.stringify({
              type: 'research-computation-bundle',
              references: ['inputs/cif/LiFePO4.cif', 'mp-19017'],
            }),
          ),
          'json',
        ),
        makeFile(
          '/work/report.md',
          Buffer.from(
            'See [Wiley SICI](https://doi.org/10.1002/(SICI)1521-3773(1999)38:1) for details.',
          ),
          'markdown',
        ),
      ],
      new AbortController().signal,
    );
    expect(extractedJson.citations.map((c) => c.doi)).toEqual([
      '10.1002/(sici)1521-3773(1999)38:1',
    ]);
    expect(extractedJson.archiveWarnings).toEqual([]);

    // Corrupt ZIP archive degrades to structured warn_unverified instead of throwing.
    const verifier = createCitationL1Verifier({
      retractionWatchReader: createInMemoryRetractionWatchReader([]),
      fetcher: async () => ({
        kind: 'ok',
        status: 200,
        byteLength: 20,
        data: {},
      }),
    });
    const evaluator = createDeliveryScienceGateEvaluator({
      verifier,
      onMetric: () => {},
      readPackState: async () => ({
        enabled: true,
        packId: 'allrice.materials-science',
        packVersion: '1.0.0',
        releaseDigest: 'sha256:' + 'a'.repeat(64),
        memoryTierMiB: 4096,
        revision: 1,
      }),
    });
    const corruptResult = await evaluator({
      candidate: {
        runId: randomUUID(),
        organizationId: randomUUID(),
        workspaceId: randomUUID(),
        ownerId: randomUUID(),
        executionId: randomUUID(),
        prompt: {
          generation: '4.0',
          source: 'dsh-native-prompt',
          threadId: randomUUID(),
          employeeInstanceId: randomUUID(),
          employeeRelease: randomUUID(),
          personId: randomUUID(),
          vmId: randomUUID(),
          rootSessionId: 'root-corrupt',
          adapterId: 'a'.repeat(64),
          loginSessionId: randomUUID(),
          nativeRequestId: randomUUID(),
        },
        attempt: {
          source: 'dsh-native-attempt',
          profile: 'a'.repeat(64),
          sessionId: 'root-corrupt',
          parentSessionId: null,
          nativeInstanceId: randomUUID(),
          vmInstanceId: randomUUID(),
          leaseEpoch: 1,
          attemptId: 'root-corrupt:1',
          kind: 'assistant',
          cursor: 1,
          turn: 1,
          contributingRequestIds: [randomUUID()],
        },
      },
      scope: {
        organizationId: randomUUID(),
        workspaceId: randomUUID(),
        personId: randomUUID(),
        vmId: randomUUID(),
        vmInstanceId: randomUUID(),
        leaseEpoch: 1,
        employeeInstanceId: randomUUID(),
        employeeRelease: randomUUID(),
      },
      files: [
        makeFile(
          '/work/corrupt-bundle.zip',
          Buffer.from('not-a-valid-zip-header'),
          'zip',
        ),
      ],
      sql: {} as never,
      signal: new AbortController().signal,
    });
    expect(corruptResult?.verdict).toBe('warn');
    expect(corruptResult?.citationSummary.warnCount).toBe(1);
    expect(corruptResult?.citationSummary.warningIds[0]).toMatch(
      /^warn:archive:/,
    );
  });
});
