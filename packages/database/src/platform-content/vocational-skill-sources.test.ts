import { createFileArchive } from '@allrice/file-archives';
import { readPersonalSkillArchive } from '@allrice/skill-import';
import { expect, it } from 'vitest';
import { skillBytesChecksum } from '../skill-bundles.ts';
import {
  readOfficialSkillBody,
  readOfficialSkillSources,
} from './vocational-skill-sources.ts';

it('opens every published vocational package with the actual rc.2 personal Skill importer', async () => {
  const { skills, read } = await readOfficialSkillSources();
  expect(
    skills.filter(({ tier }) => tier === 'builtin').map(({ name }) => name),
  ).toEqual(['office', 'web-research', 'skill-creator']);
  expect(
    skills
      .filter(({ tier }) => tier === 'preinstalled')
      .map(({ name }) => name),
  ).toEqual(['doc-coauthoring', 'research-synthesis']);
  expect(skills.filter(({ tier }) => tier === 'market')).toHaveLength(19);
  expect(skills.every(({ requiredToolRefs }) => !requiredToolRefs.length)).toBe(
    true,
  );
  const names = skills.map(({ name }) => name);
  expect(names).toEqual(
    expect.arrayContaining(['frontend-design', 'alphaear-stock']),
  );
  for (const deferred of [
    'wechat-research',
    'browser-research',
    'scientific-analysis',
    'operations-review',
    'business-reconciliation',
    'market-data',
    'project-development',
  ])
    expect(names).not.toContain(deferred);
  for (const source of skills) {
    const raw = await read(source.directory + '/SKILL.md');
    expect(skillBytesChecksum(raw.toString('utf8')), source.name).toBe(
      source.sourceChecksum,
    );
    const resources = await Promise.all(
      source.resources.map(async ({ path, bytes, checksum }) => {
        const content = await read(source.directory + '/' + path);
        expect(content.byteLength, path).toBe(bytes);
        expect(skillBytesChecksum(content.toString('utf8')), path).toBe(
          checksum,
        );
        return { path, bytes: content };
      }),
    );
    const zip = await createFileArchive([
      { path: 'SKILL.md', bytes: raw },
      ...resources,
    ]);
    const candidates = await readPersonalSkillArchive(zip);
    expect(candidates, source.name).toHaveLength(1);
    const [candidate] = candidates;
    expect(candidate?.issues, source.name).toEqual([]);
    expect(candidate?.parsed?.definition.name).toBe(source.name);
    expect(candidate?.parsed?.definition.checksum).toBe(source.contentChecksum);
    expect(candidate?.resources).toHaveLength(resources.length);
    const body = await readOfficialSkillBody(source, read);
    expect(body.startsWith(candidate!.parsed!.definition.content)).toBe(true);
  }
}, 15_000);
