import { createHash } from 'node:crypto';
import {
  OfficialSkillSourceSchema,
  PersonalSkillDefinitionSchema,
  allRiceToolManifest,
  personalSkillLimits,
  type OfficialSkillSource,
} from '@allrice/contracts';
import { z } from 'zod';
import { skillBytesChecksum } from '../skill-bundles.ts';
import { createPlatformSkillAssetReader } from './catalog.ts';

const schema = z.strictObject({
  schemaVersion: z.literal(1),
  skills: z.array(OfficialSkillSourceSchema).length(31),
});
const knownTools = new Set<string>(
  allRiceToolManifest.map(({ canonicalName }) => canonicalName),
);

export async function readOfficialSkillSources(signal?: AbortSignal) {
  const read = await createPlatformSkillAssetReader(undefined, signal);
  const { skills } = schema.parse(
    JSON.parse((await read('skills/vocational/catalog.json')).toString('utf8')),
  );
  const tiers = { builtin: 0, preinstalled: 0, market: 0 };
  for (const skill of skills) {
    tiers[skill.tier]++;
    if (
      !['skills/' + skill.name, 'skills/vocational/' + skill.name].includes(
        skill.directory,
      ) ||
      skill.requiredToolRefs.some((tool) => !knownTools.has(tool)) ||
      new Set(skill.requiredToolRefs).size !== skill.requiredToolRefs.length ||
      new Set(skill.resources.map(({ path }) => path.toLowerCase())).size !==
        skill.resources.length ||
      skill.resources.reduce((size, resource) => size + resource.bytes, 0) >
        personalSkillLimits.totalResourceBytes
    )
      throw Error('invalid_official_skill_source');
  }
  if (
    tiers.builtin !== 3 ||
    tiers.preinstalled !== 6 ||
    tiers.market !== 22 ||
    new Set(skills.map(({ id }) => id)).size !== skills.length ||
    new Set(skills.map(({ name }) => name)).size !== skills.length
  )
    throw Error('invalid_official_skill_catalog');
  return { skills, read };
}

export async function readOfficialSkillDefinition(
  source: OfficialSkillSource,
  read: Awaited<ReturnType<typeof createPlatformSkillAssetReader>>,
) {
  const original = (await read(source.directory + '/SKILL.md')).toString(
    'utf8',
  );
  const end = original.indexOf('\n---\n', 4);
  const content =
    original.startsWith('---\n') && end > 0
      ? original.slice(end + 5).trim()
      : undefined;
  if (
    !content ||
    skillBytesChecksum(original) !== source.sourceChecksum ||
    skillBytesChecksum(content) !== source.contentChecksum
  )
    throw Error('official_skill_source_changed');
  return {
    original,
    definition: PersonalSkillDefinitionSchema.parse({
      name: source.name,
      description: source.shortDescription,
      content,
      checksum: source.contentChecksum,
      invocation: { modelInvocable: true, userInvocable: true },
      metadata: { displayName: source.title, version: source.version },
    }),
  };
}

type AssetReader = Awaited<ReturnType<typeof createPlatformSkillAssetReader>>;

async function readOfficialResource(
  source: OfficialSkillSource,
  resource: OfficialSkillSource['resources'][number],
  read: AssetReader,
) {
  const content = await read(source.directory + '/' + resource.path);
  if (
    content.length !== resource.bytes ||
    'sha256:' + createHash('sha256').update(content).digest('hex') !==
      resource.checksum
  )
    throw Error('official_skill_resource_changed');
  return content;
}

export async function verifyOfficialSkillPackage(
  source: OfficialSkillSource,
  read: AssetReader,
) {
  await readOfficialSkillDefinition(source, read);
  await Promise.all(
    source.resources.map((resource) =>
      readOfficialResource(source, resource, read),
    ),
  );
}

/** Only selected text resources enter the Skill load. Attribution and upstream
 * reference copies remain packaged for review, outside model context. */
export async function readOfficialSkillBody(
  source: OfficialSkillSource,
  read: Awaited<ReturnType<typeof createPlatformSkillAssetReader>>,
) {
  const { definition } = await readOfficialSkillDefinition(source, read);
  const resources = await Promise.all(
    source.resources
      .filter(
        ({ path }) =>
          path !== 'references/upstream.md' &&
          !path.startsWith('references/LICENSE'),
      )
      .map(async (resource) => {
        const { path } = resource;
        const text = new TextDecoder('utf-8', { fatal: true }).decode(
          await readOfficialResource(source, resource, read),
        );
        return (
          '<skill-resource path=' +
          JSON.stringify(path) +
          '>\n' +
          text +
          '\n</skill-resource>'
        );
      }),
  );
  return [definition.content, ...resources].join('\n\n');
}
