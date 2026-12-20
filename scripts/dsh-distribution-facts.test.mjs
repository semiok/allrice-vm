import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  distributionFacts,
  nativeSessionReplayDigest,
  verifyNativeSessionReplay,
  renderDistributionFacts,
  upstreamProvenance,
} from './dsh-distribution-facts.mjs';

const source = JSON.parse(
  readFileSync(
    new URL('../apps/worker/dsh/distribution.json', import.meta.url),
    'utf8',
  ),
);

describe('authoritative DSH distribution facts', () => {
  it('reads the reviewed installed generation', () => {
    const facts = distributionFacts(source);
    expect(facts.installed.generation).toBe(source.installedGeneration);
    expect(facts.candidate?.generation ?? null).toBe(
      source.upgradeCandidateGeneration,
    );
    expect(upstreamProvenance(source)).toEqual(
      JSON.parse(
        readFileSync(
          new URL('../apps/worker/dsh/upstream.json', import.meta.url),
        ),
      ),
    );
  });

  it('keeps installed provenance stable while selecting a distinct candidate', () => {
    const next = globalThis.structuredClone(source);
    const version = '8.7.6';
    const commit = 'c'.repeat(40);
    const generation = `dsh-${version}-${commit.slice(0, 7)}`;
    next.generations.push({
      ...distributionFacts(source).installed,
      generation,
      version,
      commit,
    });
    next.upgradeCandidateGeneration = generation;
    expect(upstreamProvenance(next)).toEqual(upstreamProvenance(source));
    expect(distributionFacts(next).candidate).toMatchObject({
      generation,
      version,
    });
    expect(renderDistributionFacts(next)).toContain(`"version": "${version}"`);
  });

  it('attests an RC to GA edge with the same contract and a directed edge to the next generation', async () => {
    const rc = distributionFacts(source).installed;
    const ga = {
      ...rc,
      generation: 'dsh-0.3.0-3333333',
      version: '0.3.0',
      commit: '3'.repeat(40),
    };
    const next = {
      ...ga,
      generation: 'dsh-0.4.0-4444444',
      version: '0.4.0',
      commit: '4'.repeat(40),
    };
    const distribution = {
      ...source,
      installedGeneration: ga.generation,
      generations: [...source.generations, ga, next],
    };
    const root = fileURLToPath(new URL('../', import.meta.url));
    const edge = {
      birthGeneration: rc.generation,
      runtimeGeneration: ga.generation,
      profileId: 'account',
      birthJournalContract: 2,
      journalContract: 2,
    };
    edge.replayEvidence = await nativeSessionReplayDigest(root, edge);
    const facts = { nativeSessionCompatibility: [edge] };
    await expect(
      verifyNativeSessionReplay(root, distribution, facts),
    ).resolves.toBeUndefined();
    await expect(
      verifyNativeSessionReplay(root, distribution, {
        nativeSessionCompatibility: [{ ...edge, profileId: 'restricted' }],
      }),
    ).rejects.toThrow();
    expect(() =>
      renderDistributionFacts(distribution, {
        nativeSessionCompatibility: [
          { ...edge, birthGeneration: ga.generation },
        ],
      }),
    ).toThrow();
    expect(() =>
      renderDistributionFacts(distribution, {
        nativeSessionCompatibility: [{ ...edge, birthJournalContract: 3 }],
      }),
    ).toThrow();
    expect(
      renderDistributionFacts(
        { ...distribution, installedGeneration: next.generation },
        {
          nativeSessionCompatibility: [
            {
              ...edge,
              birthGeneration: ga.generation,
              runtimeGeneration: next.generation,
              journalContract: 3,
            },
          ],
        },
      ),
    ).toContain(next.generation);
  });

  it('cannot silently install an evaluation-only composition', () => {
    const next = globalThis.structuredClone(source);
    const candidate = next.generations.find(
      (g) => g.generation === next.installedGeneration,
    );
    candidate.frozenProfileAllowed = false;
    candidate.sourceArchiveSha256 = null;
    expect(() => distributionFacts(next)).toThrow(
      'installed generation must be pinned and allowed',
    );
  });

  it('generates a valid null candidate without changing the installed projection', () => {
    const next = { ...source, upgradeCandidateGeneration: null };
    expect(distributionFacts(next).candidate).toBeNull();
    expect(upstreamProvenance(next)).toEqual(upstreamProvenance(source));
    expect(renderDistributionFacts(next)).toContain(
      'export const DSH_UPGRADE_CANDIDATE = null;',
    );
  });

  it('rejects duplicate identities, unknown pointers and automatic promotion', () => {
    const duplicate = globalThis.structuredClone(source);
    duplicate.generations.push(duplicate.generations[0]);
    expect(() => distributionFacts(duplicate)).toThrow(
      'duplicate DSH generation',
    );
    const unknown = globalThis.structuredClone(source);
    unknown.installedGeneration = 'dsh-unknown';
    expect(() => distributionFacts(unknown)).toThrow(
      'unknown DSH installedGeneration',
    );
    const automatic = globalThis.structuredClone(source);
    automatic.promotionPolicy.automaticProductionPromotion = true;
    expect(() => distributionFacts(automatic)).toThrow();
  });
});
