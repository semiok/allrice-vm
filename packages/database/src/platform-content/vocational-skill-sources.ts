import { createHash } from 'node:crypto';
import {
  OfficialSkillSourceSchema,
  PersonalSkillDefinitionSchema,
  employeeToolCatalog,
  personalSkillLimits,
  type OfficialSkillSource,
} from '@allrice/contracts';
import { z } from 'zod';
import { skillBytesChecksum } from '../skill-bundles.ts';
import {
  createPlatformSkillAssetReader,
  createPlatformSkillReleaseReader,
} from './catalog.ts';

const schema = z.strictObject({
  schemaVersion: z.literal(1),
  skills: z
    .array(OfficialSkillSourceSchema.extend({ requiredToolRefs: z.tuple([]) }))
    .length(29),
});

const knownTools = new Set<string>(
  employeeToolCatalog.map(({ canonicalName }) => canonicalName),
);
const managedCatalog = z.strictObject({
  schemaVersion: z.literal(1),
  skills: z
    .array(
      OfficialSkillSourceSchema.extend({
        requiredToolRefs: z
          .array(z.string().refine((name) => knownTools.has(name)))
          .min(1)
          .max(64),
      }),
    )
    .length(7),
});

const baseCatalogPath = 'skills/vocational/catalog.json';
const managedCatalogPath = 'skills/vocational/managed-catalog.json';

function parseOfficialSkillSources(baseBytes: Buffer, managedBytes?: Buffer) {
  const base = schema.parse(JSON.parse(baseBytes.toString('utf8'))).skills;
  const managed = managedBytes
    ? managedCatalog.parse(JSON.parse(managedBytes.toString('utf8'))).skills
    : [];
  // A complete sealed tool set is required to offer a managed package. Its
  // presence still does not replace the employee's current installation grant.
  const all: OfficialSkillSource[] = [...base, ...managed];
  for (const skill of all) {
    if (
      !['skills/' + skill.name, 'skills/vocational/' + skill.name].includes(
        skill.directory,
      ) ||
      new Set(skill.requiredToolRefs).size !== skill.requiredToolRefs.length ||
      new Set(skill.resources.map(({ path }) => path.toLowerCase())).size !==
        skill.resources.length ||
      skill.resources.reduce((size, resource) => size + resource.bytes, 0) >
        personalSkillLimits.totalResourceBytes
    )
      throw Error('invalid_official_skill_source');
  }
  if (
    new Set(all.map(({ id }) => id)).size !== all.length ||
    new Set(all.map(({ name }) => name)).size !== all.length
  )
    throw Error('invalid_official_skill_catalog');
  return all;
}

function declaredOfficialSkills(
  skills: readonly OfficialSkillSource[],
  registeredTools?: ReadonlySet<string>,
) {
  return skills.filter(({ requiredToolRefs }) =>
    requiredToolRefs.every((name) => registeredTools?.has(name)),
  );
}

export async function readOfficialSkillSources(
  signal?: AbortSignal,
  registeredTools?: ReadonlySet<string>,
) {
  const read = await createPlatformSkillAssetReader(undefined, signal);
  const base = await read(baseCatalogPath);
  const managed = registeredTools?.size
    ? await read(managedCatalogPath)
    : undefined;
  return {
    skills: declaredOfficialSkills(
      parseOfficialSkillSources(base, managed),
      registeredTools,
    ),
    read,
  };
}

// The installed release is fixed before request-local readers run. Consumers
// inside PG transactions only use the validated in-memory description.
const officialRelease = (() => {
  try {
    const { read, readRelease } = createPlatformSkillReleaseReader();
    const skills = parseOfficialSkillSources(
      readRelease(baseCatalogPath),
      readRelease(managedCatalogPath),
    );
    return { value: { skills, read, readRelease } };
  } catch (cause) {
    return {
      error: new Error('official_skill_release_unavailable', { cause }),
    };
  }
})();

export function readSealedOfficialSkillSources(
  registeredTools?: ReadonlySet<string>,
) {
  if ('error' in officialRelease) throw officialRelease.error;
  const { skills, read } = officialRelease.value;
  return { skills: declaredOfficialSkills(skills, registeredTools), read };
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

export async function readOfficialResource(
  source: OfficialSkillSource,
  resource: OfficialSkillSource['resources'][number],
  read: AssetReader,
) {
  return verifyOfficialResource(
    resource,
    await read(source.directory + '/' + resource.path),
  );
}

export function readOfficialResourceAtBoot(
  source: OfficialSkillSource,
  resource: OfficialSkillSource['resources'][number],
) {
  if ('error' in officialRelease) throw officialRelease.error;
  return verifyOfficialResource(
    resource,
    officialRelease.value.readRelease(source.directory + '/' + resource.path),
  );
}

function verifyOfficialResource(
  resource: OfficialSkillSource['resources'][number],
  content: Buffer,
) {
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
