import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { MATERIALS_SCIENCE_PACK_ID } from '@allrice/contracts';
import {
  ScienceGateEvaluationSchema,
  type DEntryNativeRunCandidate,
  type DEntryNativeRunJournalOwner,
  type getDatabase,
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
  format: 'zip' | 'markdown' | 'json' | 'png' | 'docx',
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
      mediaType: {
        zip: 'application/zip',
        markdown: 'text/markdown',
        png: 'image/png',
        json: 'application/json',
        docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      }[format],
      checksum,
      sizeBytes: bytes.length,
      retentionUntil: null,
      deletedAt: null,
      immutable: true,
      key: `exports/${randomUUID()}`,
    },
  };
}

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH2QAAAAASUVORK5CYII=',
  'base64',
);

const researchReport = () =>
  makeFile(
    '/work/manifest.json',
    Buffer.from(JSON.stringify({ type: 'research-report-delivery' })),
    'json',
  );

describe('delivery-science-gate', () => {
  it('extracts the same DOI from a first-edition source note or the two-file revision, never a bare PNG', async () => {
    const signal = new AbortController().signal;
    const figure = makeFile('/work/figure.png', png, 'png');
    const doi = '10.1038/s41586-020-2649-2';
    expect(
      await extractScienceDeliveryArtifacts([figure], signal),
    ).toMatchObject({
      citations: [],
      visualFiles: [],
      manifestType: undefined,
    });
    for (const note of [
      makeFile(
        '/work/sources.md',
        Buffer.from('来源 https://doi.org/' + doi + '\n'),
        'markdown',
      ),
      makeFile(
        '/work/manifest.json',
        Buffer.from(
          JSON.stringify({
            type: 'research-figure-bundle',
            seriesId: randomUUID(),
            parentVersionId: randomUUID(),
            replacesFeedbackIds: [randomUUID()],
            citations: [{ doi }],
          }),
        ),
        'json',
      ),
    ]) {
      const result = await extractScienceDeliveryArtifacts(
        [figure, note],
        signal,
      );
      expect(result.citations.map((c) => c.doi)).toEqual([doi]);
      expect(result.visualFiles).toEqual(
        note.format === 'json'
          ? [
              {
                objectId: figure.object.id,
                checksum: figure.object.checksum,
                manifestType: 'research-figure-bundle',
              },
            ]
          : [],
      );
    }
  });

  it('requires object-level evidence for images and accepts only validated curve data', async () => {
    const signal = new AbortController().signal;
    const image = makeFile('/work/science.png', png, 'png');
    const ordinary = makeFile(
      '/work/ordinary.png',
      Buffer.from('broken or misnamed image'),
      'png',
    );
    const curve = makeFile(
      '/work/curve.json',
      Buffer.from(
        JSON.stringify({
          manifestType: 'research-figure-bundle',
          preview: {
            panelId: 'main',
            figure: {
              curves: [
                {
                  id: 'curve',
                  label: 'Observed',
                  points: [
                    { x: 1, y: 2 },
                    { x: 2, y: 4 },
                  ],
                },
              ],
            },
          },
        }),
      ),
      'json',
    );
    const manifest = makeFile(
      '/work/manifest.json',
      Buffer.from(
        JSON.stringify({
          type: 'research-figure-bundle',
          files: [
            { path: 'science.png', checksum: image.object.checksum },
            { path: 'ordinary.png', checksum: image.object.checksum },
          ],
        }),
      ),
      'json',
    );
    const extracted = await extractScienceDeliveryArtifacts(
      [manifest, ordinary, image, curve],
      signal,
    );
    expect(extracted.visualFiles.map(({ objectId }) => objectId)).toEqual([
      curve.object.id,
      image.object.id,
    ]);
    expect(
      extracted.visualFiles[0]?.preview?.figure?.curves[0]?.points,
    ).toHaveLength(2);
    const references = makeFile(
      '/work/research-record/references.json',
      Buffer.from(
        JSON.stringify({
          citations: [],
          context: 'x'.repeat(2 * 1024 * 1024),
          references: [
            { title: 'Research source', doi: '10.1038/s41586-020-2649-2' },
            {
              doi: '10.1000/URL-only',
              url: 'https://doi.org/10.1000/URL-only',
            },
            { title: 'Unresolved source', doi: 'invalid-doi' },
            null,
          ],
        }),
      ),
      'json',
    );
    const unstructured = makeFile(
      '/work/references.json',
      Buffer.from(JSON.stringify({ references: ['assets/logo.png'] })),
      'json',
    );
    expect(
      await extractScienceDeliveryArtifacts([image, unstructured], signal),
    ).toMatchObject({ manifestType: undefined, visualFiles: [] });
    const otherImage = makeFile('/work/companion.png', png, 'png');
    expect(
      await extractScienceDeliveryArtifacts(
        [image, otherImage, references],
        signal,
      ),
    ).toMatchObject({
      manifestType: 'research-report-delivery',
      visualFiles: [{ objectId: image.object.id }],
      citations: expect.arrayContaining([
        expect.objectContaining({ doi: '10.1038/s41586-020-2649-2' }),
        expect.objectContaining({ doi: 'invalid-doi' }),
      ]),
    });
    const word = makeFile(
      '/work/research-record/report.docx',
      Buffer.from('Word payload'),
      'docx',
    );
    const reportFigure = makeFile(
      '/work/research-record/figure.png',
      png,
      'png',
    );
    expect(
      await extractScienceDeliveryArtifacts(
        [word, reportFigure, references],
        signal,
      ),
    ).toMatchObject({ visualFiles: [{ objectId: reportFigure.object.id }] });
    expect(
      await extractScienceDeliveryArtifacts(
        [word, reportFigure, otherImage, references],
        signal,
      ),
    ).toMatchObject({ visualFiles: [] });
    const reportNotes = makeFile(
      '/work/report.md',
      Buffer.from(
        'An incidental DOI in report text: https://doi.org/10.1000/unlisted',
      ),
      'markdown',
    );
    expect(
      (
        await extractScienceDeliveryArtifacts(
          [image, references, reportNotes],
          signal,
        )
      ).citations,
    ).not.toContainEqual(expect.objectContaining({ doi: '10.1000/unlisted' }));
    const revisionManifest = makeFile(
      '/work/manifest.json',
      Buffer.from(
        JSON.stringify({
          seriesId: '88888888-8888-4888-8888-888888888888',
          parentVersionId: '99999999-9999-4999-8999-999999999999',
          replacesFeedbackIds: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
          references: [{ doi: '10.1000/revision' }],
        }),
      ),
      'json',
    );
    expect(
      await extractScienceDeliveryArtifacts([image, revisionManifest], signal),
    ).toMatchObject({
      manifestType: 'research-report-delivery',
      visualFiles: [{ objectId: image.object.id }],
      citations: [expect.objectContaining({ doi: '10.1000/revision' })],
    });
    expect(
      (await extractScienceDeliveryArtifacts([ordinary, references], signal))
        .visualFiles,
    ).toEqual([]);
    const empty = makeFile(
      '/work/empty.json',
      Buffer.from(
        JSON.stringify({
          type: 'research-figure-bundle',
          preview: { panelId: 'main', figure: { curves: [] } },
        }),
      ),
      'json',
    );
    expect(
      await extractScienceDeliveryArtifacts([empty], signal),
    ).toMatchObject({
      manifestType: undefined,
      visualFiles: [],
    });
  });

  it('extracts both DOI aliases from a reference list inside the expanded ZIP limit', async () => {
    const signal = new AbortController().signal;
    const prefix = JSON.stringify({
      citations: [],
      references: [
        { doi: ' ', DOI: 'invalid-alias' },
        { doi: '10.1000/primary', DOI: 'invalid-conflicting-alias' },
      ],
      notes: randomBytes(115_000).toString('hex'),
    });
    const archive = await createFileArchive([
      {
        path: 'references.json',
        bytes: Buffer.from(prefix.padEnd(8_000_001)),
      },
    ]);
    expect(archive.byteLength).toBeLessThan(8_000_000);
    const extracted = await extractScienceDeliveryArtifacts(
      [makeFile('/work/reproduction.zip', archive, 'zip')],
      signal,
    );
    expect(extracted.manifestType).toBe('research-report-delivery');
    expect(extracted.citations.map(({ doi }) => doi)).toEqual([
      'invalid-alias',
      '10.1000/primary',
      'invalid-conflicting-alias',
    ]);
    const verifier = createCitationL1Verifier({
      retractionWatchReader: createInMemoryRetractionWatchReader([]),
      fetcher: async () => ({ kind: 'not_found', status: 404 }),
    });
    await expect(
      verifier.verifyBatch(extracted.citations, signal),
    ).resolves.toMatchObject({
      verdict: 'blocked',
      summary: {
        blockedError: {
          blockedCitations: expect.arrayContaining([
            expect.objectContaining({
              doi: 'invalid-alias',
              status: 'blocked_fabricated',
            }),
            expect.objectContaining({
              doi: 'invalid-conflicting-alias',
              status: 'blocked_fabricated',
            }),
          ]),
        },
      },
    });
  });

  it('handles a large ordinary JSON catalog without inferring a research delivery', async () => {
    const catalog = Buffer.from(
      JSON.stringify({
        references: Array.from({ length: 140_000 }, (_, i) => ({
          doi: `10.1000/ref-${i}`,
        })),
      }),
    );
    expect(catalog.length).toBeGreaterThan(2 * 1024 * 1024);
    const result = await extractScienceDeliveryArtifacts(
      [makeFile('/work/catalog.json', catalog, 'json')],
      new AbortController().signal,
    );
    expect(result).toMatchObject({ manifestType: undefined, visualFiles: [] });
  });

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

  it('admits ordinary files independently and verifies declared science only with the live pack grant', async () => {
    const metrics: DeliveryScienceGateMetricEvent[] = [];
    const verifierSpy = vi.fn(async () => ({
      kind: 'rate_limited' as const,
      status: 429 as const,
      retryAfterMs: 1_000,
    }));
    const verifier = createCitationL1Verifier({
      retractionWatchReader: createInMemoryRetractionWatchReader([]),
      crossrefMaxRps: 1,
      openAlexMaxRps: 10,
      timeoutMs: 100,
      batchConcurrency: 1,
      now: () => 42,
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

    // Ordinary files do not need the pack gate; declared science needs a live grant.
    const readDisabledPack = vi.fn(async () => ({ enabled: false as const }));
    const disabledEvaluator = createDeliveryScienceGateEvaluator({
      verifier,
      onMetric: (m) => metrics.push(m),
      readPackState: readDisabledPack,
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
    expect(readDisabledPack).not.toHaveBeenCalled();
    await expect(
      disabledEvaluator({
        candidate,
        scope,
        files: [researchReport()],
        sql: fakeSql,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'pack_not_enabled' });
    expect(readDisabledPack).toHaveBeenCalledTimes(1);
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
    const ordinaryResult = await enabledEvaluator({
      candidate,
      scope,
      sql: fakeSql,
      signal: new AbortController().signal,
      files: [
        makeFile(
          '/work/ordinary.md',
          Buffer.from('DOI:10.1038/s41586-020-2649-2'),
          'markdown',
        ),
        makeFile('/work/ordinary.zip', Buffer.from('bad archive'), 'zip'),
      ],
    });
    expect(ordinaryResult).toBeNull();
    expect(verifierSpy).not.toHaveBeenCalled();
    const enabledResult = await enabledEvaluator({
      candidate,
      scope,
      files: [
        researchReport(),
        makeFile(
          '/work/report.md',
          Buffer.from('doi:10.1038/s41586-020-2649-2\ndoi:10.1063/5.0005082'),
          'markdown',
        ),
      ],
      sql: fakeSql,
      signal: new AbortController().signal,
    });
    expect(enabledResult?.verdict).toBe('warn');
    expect(verifierSpy).toHaveBeenCalledTimes(1);
    expect(metrics).toMatchObject([
      {
        name: 'science.citation_l1.upstream_429',
        sources: ['crossref'],
        count: 1,
      },
      {
        name: 'science.citation_l1.local_limiter_rejected',
        sources: ['crossref'],
        count: 1,
      },
      { name: 'science.citation_l1.verdict', verdict: 'warn' },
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
        researchReport(),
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
    expect(corruptResult?.citationSummary).toMatchObject({
      verifiedCount: 0,
      totalCitations: 0,
      warnCount: 0,
      warningIds: [],
      entries: [],
      archiveWarnings: [
        { path: '/work/corrupt-bundle.zip', code: expect.any(String) },
      ],
    });
    expect(() =>
      ScienceGateEvaluationSchema.parse(corruptResult),
    ).not.toThrow();

    // A full citation batch keeps every DOI when the archive inspection fails.
    const twoHundredDois = Array.from(
      { length: 200 },
      (_, i) =>
        `Ref ${i + 1}: https://doi.org/10.1016/j.mat.2024.${String(i + 1).padStart(6, '0')}`,
    ).join('\n');
    const fastOkVerifier = createCitationL1Verifier({
      retractionWatchReader: createInMemoryRetractionWatchReader([]),
      crossrefMaxRps: 1_000,
      openAlexMaxRps: 1_000,
      fetcher: async (url) => ({
        kind: 'ok',
        status: 200,
        byteLength: 64,
        data:
          url.origin === CROSSREF_ORIGIN
            ? { message: { title: ['Valid Paper'] } }
            : { title: 'Valid Paper', is_retracted: false },
      }),
    });
    const fullAndCorruptEvaluator = createDeliveryScienceGateEvaluator({
      verifier: fastOkVerifier,
      onMetric: () => {},
      readPackState: async () => ({
        enabled: true,
        packId: MATERIALS_SCIENCE_PACK_ID,
        packVersion: '1.0.0',
        releaseDigest: 'sha256:' + 'a'.repeat(64),
        memoryTierMiB: 4096,
        revision: 1,
      }),
    });
    const fullAndCorrupt = await fullAndCorruptEvaluator({
      candidate: {
        organizationId: ORG_ID,
        workspaceId: WORKSPACE_ID,
        ownerId: OWNER_ID,
        threadId: randomUUID(),
        runId: RUN_ID,
      } as unknown as DEntryNativeRunCandidate,
      scope: {
        organizationId: ORG_ID,
        workspaceId: WORKSPACE_ID,
        personId: OWNER_ID,
        vmId: randomUUID(),
        vmInstanceId: randomUUID(),
        leaseEpoch: 1,
        employeeInstanceId: EMPLOYEE_ID,
        employeeRelease: randomUUID(),
      },
      files: [
        researchReport(),
        makeFile(
          '/work/report-200.md',
          Buffer.from(twoHundredDois),
          'markdown',
        ),
        makeFile(
          '/work/corrupt-extra.zip',
          Buffer.from('broken-zip-payload'),
          'zip',
        ),
      ],
      sql: {} as never,
      signal: new AbortController().signal,
    });
    expect(fullAndCorrupt?.verdict).toBe('warn');
    expect(fullAndCorrupt?.citationSummary.entries).toHaveLength(200);
    expect(fullAndCorrupt?.citationSummary.totalCitations).toBe(200);
    expect(fullAndCorrupt?.citationSummary).toMatchObject({
      verifiedCount: 200,
      warnCount: 0,
      warningIds: [],
      archiveWarnings: [
        { path: '/work/corrupt-extra.zip', code: expect.any(String) },
      ],
    });
    expect(() =>
      ScienceGateEvaluationSchema.parse(fullAndCorrupt),
    ).not.toThrow();

    // Regression [P1-2]: Long citation ID (>120 chars) hitting batch budget timeout
    // MUST clamp entry.id and warningId to <= 120 chars and pass ScienceGateEvaluationSchema!
    const longDoi = `10.1016/${'a'.repeat(145)}`;
    const budgetVerifier = createCitationL1Verifier({
      retractionWatchReader: createInMemoryRetractionWatchReader([]),
      batchBudgetMs: 1,
      fetcher: async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { kind: 'timeout' };
      },
    });
    const budgetEvaluator = createDeliveryScienceGateEvaluator({
      verifier: budgetVerifier,
      onMetric: () => {},
      readPackState: async () => ({
        enabled: true,
        packId: MATERIALS_SCIENCE_PACK_ID,
        packVersion: '1.0.0',
        releaseDigest: 'sha256:' + 'a'.repeat(64),
        memoryTierMiB: 4096,
        revision: 1,
      }),
    });
    const budgetResult = await budgetEvaluator({
      candidate: {
        organizationId: ORG_ID,
        workspaceId: WORKSPACE_ID,
        ownerId: OWNER_ID,
        threadId: randomUUID(),
        runId: RUN_ID,
      } as unknown as DEntryNativeRunCandidate,
      scope: {
        organizationId: ORG_ID,
        workspaceId: WORKSPACE_ID,
        personId: OWNER_ID,
        vmId: randomUUID(),
        vmInstanceId: randomUUID(),
        leaseEpoch: 1,
        employeeInstanceId: EMPLOYEE_ID,
        employeeRelease: randomUUID(),
      },
      files: [
        researchReport(),
        makeFile(
          `/work/${'nested-dir-'.repeat(14)}long-budget.md`,
          Buffer.from(
            `Primary: doi:${longDoi}\nSecondary: doi:10.1016/${'b'.repeat(145)}\n`,
          ),
          'markdown',
        ),
      ],
      sql: {} as never,
      signal: new AbortController().signal,
    });
    expect(budgetResult?.verdict).toBe('warn');
    expect(budgetResult?.citationSummary.totalCitations).toBe(2);
    for (const entry of budgetResult?.citationSummary.entries ?? []) {
      expect(entry.id.length).toBeLessThanOrEqual(120);
    }
    for (const wid of budgetResult?.citationSummary.warningIds ?? []) {
      expect(wid.length).toBeLessThanOrEqual(120);
    }
    expect(() => ScienceGateEvaluationSchema.parse(budgetResult)).not.toThrow();

    // Direct verifier check: caller-supplied 150-char ID hitting budget timeout
    // MUST clamp entry.id <= 120 and validate against ScienceGateEvaluationSchema.
    const directBudget = await budgetVerifier.verifyBatch(
      [
        { id: 'c'.repeat(150), doi: longDoi },
        { id: 'd'.repeat(150), doi: `10.1016/${'e'.repeat(145)}` },
      ],
      new AbortController().signal,
    );
    expect(directBudget.verdict).toBe('warn');
    for (const entry of directBudget.summary.entries) {
      expect(entry.id.length).toBeLessThanOrEqual(120);
    }
    for (const wid of directBudget.summary.warningIds) {
      expect(wid.length).toBeLessThanOrEqual(120);
    }
    // Regression [P1-2]: Report DOIs with ?query/#fragment, Markdown bold/italic,
    // and adjacent CJK punctuation MUST strip delimiters and never false-block!
    const cjkAndQueryExtracted = await extractScienceDeliveryArtifacts(
      [
        makeFile(
          '/work/cjk-report.md',
          Buffer.from(
            [
              '参考文献：见 **https://doi.org/10.1038/s41586-020-2649-2?utm_source=allrice#fig2**。',
              '另见（doi:10.1103/PhysRevB.100.014101），以及 _https://doi.org/10.1002/adma_202000001_；',
              '还有 [SICI](https://doi.org/10.1002/(SICI)1521-3773(1999)38:1#top)。',
            ].join('\n'),
          ),
          'markdown',
        ),
      ],
      new AbortController().signal,
    );
    expect(cjkAndQueryExtracted.citations.map((c) => c.doi)).toEqual([
      '10.1038/s41586-020-2649-2',
      '10.1002/adma_202000001',
      '10.1002/(sici)1521-3773(1999)38:1',
      '10.1103/physrevb.100.014101',
    ]);

    expect(() =>
      ScienceGateEvaluationSchema.parse({
        packId: MATERIALS_SCIENCE_PACK_ID,
        packVersion: '1.0.0',
        manifestType: 'research-report-delivery',
        inputTreeDigest: `sha256:${'0'.repeat(64)}`,
        outputTreeDigest: `sha256:${'1'.repeat(64)}`,
        verdict: directBudget.verdict,
        citationSummary: directBudget.summary,
        envLock: {},
      }),
    ).not.toThrow();
  });
});
