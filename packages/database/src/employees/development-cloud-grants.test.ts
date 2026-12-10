import { vocationalManagedTools } from '@allrice/contracts';
import { describe, expect, it } from 'vitest';
import { readOfficialSkillSources } from '../platform-content/vocational-skill-sources.ts';
import {
  cloudGrantPrepareLockKey,
  managedVocationalBrowserSkills,
} from './development-cloud-grants.ts';

describe('development cloud grant in-memory catalog and lock key', () => {
  it('keeps managedVocationalBrowserSkills strictly aligned with skills/vocational/managed-catalog.json', async () => {
    const { skills } = await readOfficialSkillSources(
      undefined,
      vocationalManagedTools,
    );
    const catalogBrowserSkills = skills
      .filter(({ requiredToolRefs }) =>
        requiredToolRefs.some(
          (ref) => ref === 'browser.workspace' || ref === 'browser.run',
        ),
      )
      .map(({ id, name, tier, requiredToolRefs }) => ({
        id,
        name,
        tier,
        requiredToolRefs,
      }));
    expect(managedVocationalBrowserSkills).toEqual(catalogBrowserSkills);
  });

  it('normalizes UUID casing in cloudGrantPrepareLockKey', () => {
    const lower = cloudGrantPrepareLockKey(
      'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      '11111111-2222-4333-8444-555555555555',
      'browser',
    );
    const upper = cloudGrantPrepareLockKey(
      'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE',
      '11111111-2222-4333-8444-555555555555',
      'browser',
    );
    expect(upper).toBe(lower);
    expect(lower).toBe(
      'cloud-grant-prepare:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee:11111111-2222-4333-8444-555555555555:browser',
    );
  });
});
