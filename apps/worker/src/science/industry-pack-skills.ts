import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { skillBytesChecksum } from '@allrice/database';
import { z } from 'zod';

const MAX_PACK_ASSET_BYTES = 900_000;
const PACK_REL_DIR = 'skills/industry/materials-phase1';

/**
 * Compiled SHA-256 pin of skills/industry/materials-phase1/pack-manifest.json.
 * Prevents synchronized disk drift or tampering of pack-manifest.json + SKILL.md.
 */
export const MATERIALS_SCIENCE_PACK_MANIFEST_SHA256 =
  'sha256:ecd986d5eee5b3bf908534949de8a20abac82415479338d5023d5728b4cc2145' as const;

const SAFE_RESOURCE_PATH =
  /^(?:references|assets|scripts)\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u;

const ManifestResourceSchema = z.object({
  path: z
    .string()
    .regex(SAFE_RESOURCE_PATH)
    .refine(
      (rel) => !rel.split('/').some((part) => part === '.' || part === '..'),
      'invalid resource path',
    ),
  bytes: z.number().int().nonnegative().max(MAX_PACK_ASSET_BYTES),
  checksum: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
});

const ManifestSkillSchema = z.object({
  id: z.uuid(),
  name: z
    .string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)
    .max(64),
  shortDescription: z.string().trim().min(1).max(500),
  sourceChecksum: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  contentChecksum: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  directory: z
    .string()
    .regex(/^skills\/industry\/materials-phase1\/[a-z0-9-]+$/u),
  resources: z.array(ManifestResourceSchema).max(32),
});

const PackManifestSchema = z.object({
  schemaVersion: z.literal(1),
  packId: z.literal('materials-science-phase1'),
  version: z.string().regex(/^\d+\.\d+\.\d+$/u),
  skills: z.array(ManifestSkillSchema).min(1).max(32),
});

export interface IndustrySkillEntry {
  readonly name: string;
  readonly description: string;
  readonly revision: string;
  readonly userInvocable: true;
  readonly modelInvocable: true;
  readonly content: string;
}

let cachedDefaultCanonicalPackRoot: Promise<string> | undefined;
const cachedSkillsByRoot = new Map<
  string,
  Promise<readonly IndustrySkillEntry[]>
>();

/** Clears the in-process verified industry skill cache (intended for tests). */
export function clearMaterialsSciencePackSkillsCache(): void {
  cachedDefaultCanonicalPackRoot = undefined;
  cachedSkillsByRoot.clear();
}

async function readRegularFileStrictlyUnder(
  canonicalPackRoot: string,
  relativePath: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  signal?.throwIfAborted();
  if (
    !relativePath ||
    relativePath.startsWith('/') ||
    relativePath.includes('\\') ||
    relativePath.includes('\0')
  ) {
    throw new Error(`INDUSTRY_SKILL_PATH_INVALID:${relativePath}`);
  }
  const parts = relativePath.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`INDUSTRY_SKILL_PATH_ESCAPED:${relativePath}`);
  }
  const packPrefix = `${canonicalPackRoot}${sep}`;
  const absolutePath = resolve(canonicalPackRoot, ...parts);
  if (!absolutePath.startsWith(packPrefix)) {
    throw new Error(`INDUSTRY_SKILL_PATH_ESCAPED:${relativePath}`);
  }

  let current = canonicalPackRoot;
  for (const part of parts) {
    current = resolve(current, part);
    const entryStat = await lstat(current);
    if (entryStat.isSymbolicLink()) {
      throw new Error(`INDUSTRY_SKILL_SYMLINK_REJECTED:${relativePath}`);
    }
  }

  const expected = await lstat(absolutePath);
  if (
    !expected.isFile() ||
    expected.nlink !== 1 ||
    expected.size > MAX_PACK_ASSET_BYTES
  ) {
    throw new Error(`INDUSTRY_SKILL_FILE_UNSAFE:${relativePath}`);
  }
  signal?.throwIfAborted();

  const handle = await open(
    absolutePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    signal?.throwIfAborted();
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > MAX_PACK_ASSET_BYTES ||
      stat.dev !== expected.dev ||
      stat.ino !== expected.ino
    ) {
      throw new Error(`INDUSTRY_SKILL_FILE_UNSAFE:${relativePath}`);
    }
    const bytes = await handle.readFile({ signal });
    signal?.throwIfAborted();
    return bytes;
  } finally {
    await handle.close();
  }
}

async function resolveDefaultPackRoot(signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  let cursor = dirname(fileURLToPath(import.meta.url));
  const segments = PACK_REL_DIR.split('/');
  for (let i = 0; i < 6; i += 1) {
    try {
      let current = cursor;
      let valid = true;
      for (const segment of segments) {
        current = join(current, segment);
        const dirStat = await lstat(current);
        if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
          valid = false;
          break;
        }
      }
      if (valid) {
        const manifestStat = await lstat(join(current, 'pack-manifest.json'));
        if (manifestStat.isFile() && !manifestStat.isSymbolicLink()) {
          return current;
        }
      }
    } catch {
      // Try parent directory.
    }
    const parent = resolve(cursor, '..');
    if (parent === cursor) break;
    cursor = parent;
  }
  throw new Error('MATERIALS_SCIENCE_SKILL_PACK_UNAVAILABLE');
}

function extractSkillBody(rawText: string, skillName: string): string {
  const normalized = rawText.replaceAll('\r\n', '\n');
  if (!normalized.startsWith('---\n')) {
    throw new Error(`INDUSTRY_SKILL_FRONTMATTER_INVALID:${skillName}`);
  }
  const end = normalized.indexOf('\n---\n', 4);
  if (end <= 4) {
    throw new Error(`INDUSTRY_SKILL_FRONTMATTER_INVALID:${skillName}`);
  }
  const frontmatter = normalized.slice(4, end);
  const nameMatch = /^name:\s*(?:"([^"]+)"|'([^']+)'|([^\s#]+))\s*$/m.exec(
    frontmatter,
  );
  const declaredName = nameMatch?.[1] ?? nameMatch?.[2] ?? nameMatch?.[3];
  if (declaredName !== skillName) {
    throw new Error(`INDUSTRY_SKILL_FRONTMATTER_NAME_MISMATCH:${skillName}`);
  }
  const body = normalized.slice(end + 5).trim();
  if (!body) {
    throw new Error(`INDUSTRY_SKILL_BODY_EMPTY:${skillName}`);
  }
  return body;
}

function shouldIncludeResourceInModelBody(resourcePath: string): boolean {
  // Mirror official vocational skills: include actionable contracts/scripts
  // while keeping upstream copies and LICENSE texts out of model context.
  return (
    !resourcePath.startsWith('references/upstream') &&
    !resourcePath.startsWith('references/LICENSE')
  );
}

async function verifyPackRootDirectory(
  packRoot: string,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const rootLstat = await lstat(packRoot);
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw new Error('INDUSTRY_SKILL_PACK_ROOT_UNSAFE');
  }
  const canonicalPackRoot = await realpath(packRoot);
  signal?.throwIfAborted();
  return canonicalPackRoot;
}

async function loadVerifiedSkills(
  canonicalPackRoot: string,
  expectedManifestChecksum: string | null,
  signal?: AbortSignal,
): Promise<readonly IndustrySkillEntry[]> {
  const manifestBytes = await readRegularFileStrictlyUnder(
    canonicalPackRoot,
    'pack-manifest.json',
    signal,
  );
  if (
    expectedManifestChecksum !== null &&
    skillBytesChecksum(manifestBytes) !== expectedManifestChecksum
  ) {
    throw new Error('INDUSTRY_SKILL_MANIFEST_CHECKSUM_MISMATCH');
  }
  const manifest = PackManifestSchema.parse(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)),
  );

  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const entries: IndustrySkillEntry[] = [];

  for (const skill of manifest.skills) {
    signal?.throwIfAborted();
    if (seenIds.has(skill.id) || seenNames.has(skill.name)) {
      throw new Error(`INDUSTRY_SKILL_DUPLICATE:${skill.name}`);
    }
    if (skill.directory !== `${PACK_REL_DIR}/${skill.name}`) {
      throw new Error(`INDUSTRY_SKILL_DIRECTORY_MISMATCH:${skill.name}`);
    }
    seenIds.add(skill.id);
    seenNames.add(skill.name);

    const rawSkill = await readRegularFileStrictlyUnder(
      canonicalPackRoot,
      `${skill.name}/SKILL.md`,
      signal,
    );
    if (skillBytesChecksum(rawSkill) !== skill.sourceChecksum) {
      throw new Error(`INDUSTRY_SKILL_CHECKSUM_MISMATCH:${skill.name}`);
    }
    const rawSkillText = new TextDecoder('utf-8', { fatal: true }).decode(
      rawSkill,
    );
    const skillBody = extractSkillBody(rawSkillText, skill.name);
    if (skillBytesChecksum(skillBody) !== skill.contentChecksum) {
      throw new Error(`INDUSTRY_SKILL_CONTENT_CHECKSUM_MISMATCH:${skill.name}`);
    }

    const seenResources = new Set<string>();
    const bundledResources: string[] = [];
    const resourceDigests: string[] = [];
    for (const resource of skill.resources) {
      signal?.throwIfAborted();
      const lower = resource.path.toLowerCase();
      if (seenResources.has(lower)) {
        throw new Error(
          `INDUSTRY_SKILL_DUPLICATE_RESOURCE:${skill.name}:${resource.path}`,
        );
      }
      seenResources.add(lower);

      const resourceBytes = await readRegularFileStrictlyUnder(
        canonicalPackRoot,
        `${skill.name}/${resource.path}`,
        signal,
      );
      if (
        resourceBytes.byteLength !== resource.bytes ||
        skillBytesChecksum(resourceBytes) !== resource.checksum
      ) {
        throw new Error(
          `INDUSTRY_SKILL_RESOURCE_CHECKSUM_MISMATCH:${skill.name}:${resource.path}`,
        );
      }
      resourceDigests.push(`${resource.path}=${resource.checksum}`);
      if (shouldIncludeResourceInModelBody(resource.path)) {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(
          resourceBytes,
        );
        bundledResources.push(
          `<skill-resource path=${JSON.stringify(resource.path)}>\n${text}\n</skill-resource>`,
        );
      }
    }

    entries.push(
      Object.freeze({
        name: skill.name,
        description: skill.shortDescription,
        revision: skillBytesChecksum(
          JSON.stringify({
            packId: manifest.packId,
            version: manifest.version,
            sourceChecksum: skill.sourceChecksum,
            contentChecksum: skill.contentChecksum,
            resources: resourceDigests,
          }),
        ),
        userInvocable: true as const,
        modelInvocable: true as const,
        content: [skillBody, ...bundledResources].join('\n\n'),
      }),
    );
  }

  return Object.freeze(entries);
}

async function resolveVerifiedDefaultPackRoot(
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  let pending = cachedDefaultCanonicalPackRoot;
  if (!pending) {
    // Do not bind the shared default root resolution to a single caller's
    // signal; failures evict the cache entry so subsequent callers can retry.
    pending = resolveDefaultPackRoot()
      .then((resolvedRoot) => verifyPackRootDirectory(resolvedRoot))
      .catch((error) => {
        if (cachedDefaultCanonicalPackRoot === pending) {
          cachedDefaultCanonicalPackRoot = undefined;
        }
        throw error;
      });
    cachedDefaultCanonicalPackRoot = pending;
  }
  const canonicalPackRoot = await pending;
  signal.throwIfAborted();
  return canonicalPackRoot;
}

/**
 * Loads and checksum-verifies the bundled 4.2.5 materials-phase1 skills
 * (frontmatter-stripped SKILL.md plus verified actionable contracts/scripts).
 * Cached once per verified pack root per worker process and never mutates pack files.
 */
export async function readMaterialsSciencePackSkills(
  signal: AbortSignal,
  options?: {
    readonly packRoot?: string;
    readonly expectedManifestChecksum?: string | null;
  },
): Promise<readonly IndustrySkillEntry[]> {
  signal.throwIfAborted();
  const canonicalPackRoot =
    options?.packRoot !== undefined
      ? await verifyPackRootDirectory(options.packRoot, signal)
      : await resolveVerifiedDefaultPackRoot(signal);
  const expectedManifestChecksum =
    options?.expectedManifestChecksum === undefined
      ? MATERIALS_SCIENCE_PACK_MANIFEST_SHA256
      : options.expectedManifestChecksum;
  const cacheKey = `${canonicalPackRoot}\0${expectedManifestChecksum ?? '*'}`;

  let pending = cachedSkillsByRoot.get(cacheKey);
  if (!pending) {
    // Do not bind the shared cache load promise to a single caller's signal:
    // if one caller cancels mid-load, another concurrent caller should still
    // get the verified pack (or trigger a fresh load if the load truly failed).
    pending = loadVerifiedSkills(
      canonicalPackRoot,
      expectedManifestChecksum,
    ).catch((error) => {
      if (cachedSkillsByRoot.get(cacheKey) === pending) {
        cachedSkillsByRoot.delete(cacheKey);
      }
      throw error;
    });
    cachedSkillsByRoot.set(cacheKey, pending);
  }
  const skills = await pending;
  signal.throwIfAborted();
  return skills;
}
