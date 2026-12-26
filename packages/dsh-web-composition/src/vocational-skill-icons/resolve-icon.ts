import {
  mcp,
  officialSkills,
  packMembers,
  packs,
  plugins,
  type IconChoice,
} from './icon-map';
import {
  categoryPools,
  fallbackPool,
  semanticRules,
  type Pool,
} from './icon-rules';

type IconMetadata = Readonly<{
  title: string;
  description?: string;
  tags?: readonly string[];
  category?: string;
}>;

export type VocationalIconInput = IconMetadata &
  (
    | { kind: 'official-skill'; skillId: string; name: string }
    | { kind: 'skill'; skillId?: string }
    | { kind: 'plugin'; moduleId: string }
    | { kind: 'mcp'; appKey: string }
    | { kind: 'pack'; packId: string }
    | { kind: 'member'; packId: string; memberId: string; example?: boolean }
  );

type Source = 'explicit' | 'brand' | 'semantic' | 'category' | 'hash';

function lookup<T>(
  table: Readonly<Record<string, T>>,
  key: string,
): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

const officialById = new Map(
  Object.values(officialSkills).map(([id, icon]) => [id, icon]),
);

// Registry of known platform aliases. Only MCP identity can use platform art.
const platformBrands: Readonly<Record<string, IconChoice>> = {
  lark: mcp.feishu,
  'github-enterprise': mcp.github,
  'google-mail': mcp.gmail,
};

function explicitIcon(input: VocationalIconInput): IconChoice | undefined {
  switch (input.kind) {
    case 'official-skill':
      return (
        officialById.get(input.skillId) ??
        lookup(officialSkills, input.name)?.[1]
      );
    case 'plugin':
      return lookup(plugins, input.moduleId);
    case 'mcp':
      return lookup(mcp, input.appKey);
    case 'pack':
      return lookup(packs, input.packId);
    case 'member': {
      const members = lookup(packMembers, input.packId);
      return members && lookup(members, input.memberId);
    }
  }
}

function stableId(input: VocationalIconInput) {
  switch (input.kind) {
    case 'skill':
    case 'official-skill':
      return input.skillId;
    case 'plugin':
      return input.moduleId;
    case 'mcp':
      return input.appKey;
    case 'pack':
      return input.packId;
    case 'member':
      return `${input.packId}/${input.memberId}`;
  }
}

function normalize(text: string) {
  return text.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
}

function keywordFields(text: string) {
  const normalized = normalize(text);
  return {
    normalized,
    // Tokenize Latin terms so e.g. "git" does not match "digital".
    latin: ` ${normalized.replace(/[^a-z0-9]+/gu, ' ').trim()} `,
  };
}

const rules = semanticRules.map(([words, shapes, colors]) => ({
  words: [...new Set(words.split(' '))].map((word) =>
    /^[a-z0-9_]+$/u.test(word)
      ? { latin: true, needle: ` ${word.replaceAll('_', ' ')} ` }
      : { latin: false, needle: normalize(word) },
  ),
  pool: [shapes, colors] as const,
}));

function semanticPool({
  title,
  tags,
  description,
}: IconMetadata): Pool | undefined {
  const fields = [
    { ...keywordFields(title), weight: 8 },
    { ...keywordFields(tags?.join(' ') ?? ''), weight: 4 },
    { ...keywordFields(description ?? ''), weight: 1 },
  ];

  let bestScore = 0;
  let best: Pool | undefined;
  for (const rule of rules) {
    let score = 0;
    for (const field of fields) {
      const hits = rule.words.filter(({ latin, needle }) =>
        (latin ? field.latin : field.normalized).includes(needle),
      ).length;
      score += Math.min(hits, 3) * field.weight;
    }
    if (score > bestScore) {
      bestScore = score;
      best = rule.pool;
    }
  }
  return best;
}

function fnv1a(text: string) {
  // The module table can execute outside a DOM. URI escapes provide UTF-8
  // bytes using language built-ins, with the same replacement for lone surrogates.
  const utf8 = encodeURIComponent(text.replace(/[\uD800-\uDFFF]/gu, '\uFFFD'));
  let hash = 2166136261;
  for (let index = 0; index < utf8.length; index++) {
    let byte = utf8.charCodeAt(index);
    if (utf8[index] === '%') {
      byte = Number.parseInt(utf8.slice(index + 1, index + 3), 16);
      index += 2;
    }
    hash = Math.imul(hash ^ byte, 16777619);
  }
  return hash >>> 0;
}

function pick<T>(
  values: readonly [T, ...T[]],
  salt: 'shape' | 'color',
  key: string,
) {
  return values[fnv1a(`voc1/${salt}/${key}`) % values.length] ?? values[0];
}

function result([glyph, palette]: IconChoice, source: Source) {
  return { glyph, palette, source };
}

export function resolveVocationalIcon(input: VocationalIconInput) {
  const explicit = explicitIcon(input);
  if (explicit) return result(explicit, 'explicit');

  const brand =
    input.kind === 'mcp' && lookup(platformBrands, normalize(input.appKey));
  if (brand) return result(brand, 'brand');

  const semantic = semanticPool(input);
  const category =
    input.category && lookup(categoryPools, normalize(input.category));
  const [shapes, colors] = semantic || category || fallbackPool;
  const key =
    normalize(stableId(input) ?? '') || normalize(input.title) || 'untitled';
  const source = semantic ? 'semantic' : category ? 'category' : 'hash';
  return result(
    [pick(shapes, 'shape', key), pick(colors, 'color', key)],
    source,
  );
}
