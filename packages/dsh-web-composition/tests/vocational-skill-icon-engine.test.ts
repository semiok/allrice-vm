import { readFileSync } from 'node:fs';
import {
  brandMediaModule,
  brandMediaRelease,
  INDUSTRY_PACK_RELEASES,
  OfficialSkillSourceSchema,
} from '@allrice/contracts';
import { subagentPlugin } from '@allrice/contracts/employee-application-plugin';
import { mcpServiceCatalog } from '@allrice/contracts/mcp-services';
import { teamTaskPlugin } from '@allrice/contracts/team-task-plugin';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { approvedGlyphs } from '../src/vocational-skill-icons/approved-glyphs';
import { vocationalGlyphs } from '../src/vocational-skill-icons/glyphs';
import {
  mcp,
  officialSkills,
  packMembers,
  packs,
  plugins,
} from '../src/vocational-skill-icons/icon-map';
import { vocationalIconPalettes } from '../src/vocational-skill-icons/palettes';
import {
  resolveVocationalIcon,
  type VocationalIconInput,
} from '../src/vocational-skill-icons/resolve-icon';

function readJson(path: string) {
  return JSON.parse(
    readFileSync(new URL('../../../' + path, import.meta.url), 'utf8'),
  );
}

function luminance(hex: string) {
  const linear = [1, 3, 5].map((index) => {
    const srgb = Number.parseInt(hex.slice(index, index + 2), 16) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  const [red = 0, green = 0, blue = 0] = linear;
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(foreground: string, background: string) {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function expectAccessiblePalette(
  name: string,
  icon: ReturnType<typeof resolveVocationalIcon>,
) {
  const { light, dark } = vocationalIconPalettes[icon.palette];
  expect(contrast(light.fg, light.bg), name + ' light').toBeGreaterThanOrEqual(
    4.5,
  );
  expect(contrast(dark.fg, dark.bg), name + ' dark').toBeGreaterThanOrEqual(7);
}

describe('AllRice Icon Engine', () => {
  it('renders the full approved library and 150+ local vector shapes', () => {
    expect(Object.keys(approvedGlyphs)).toHaveLength(86);
    const artwork = Object.values(vocationalGlyphs).map((glyph) =>
      renderToStaticMarkup(glyph),
    );
    expect(new Set(artwork).size).toBeGreaterThanOrEqual(150);
    for (const markup of artwork) {
      expect(markup).toMatch(/<(?:path|rect|circle|ellipse|g)\b/);
      expect(markup).not.toMatch(
        /<(?:script|use|image|foreignObject)\b|\b(?:href|on\w+)=|url\(/i,
      );
    }
    expect(Object.keys(vocationalIconPalettes)).toHaveLength(12);
    for (const [palette, { light, dark }] of Object.entries(
      vocationalIconPalettes,
    )) {
      expect(
        contrast(light.fg, light.bg),
        palette + ' light',
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrast(dark.fg, dark.bg),
        palette + ' dark',
      ).toBeGreaterThanOrEqual(7);
    }
  });

  it('covers the real vocational catalogs, built-in plugins, MCP services and industry members', () => {
    const catalog = ['catalog', 'managed-catalog'].flatMap((file) =>
      (readJson(`skills/vocational/${file}.json`).skills as unknown[]).map(
        (item) => OfficialSkillSourceSchema.parse(item),
      ),
    );
    const input: VocationalIconInput[] = [
      ...catalog.map(
        ({ id, name, title, shortDescription, tags, category }) => ({
          kind: 'official-skill' as const,
          skillId: id,
          name,
          title,
          description: shortDescription,
          tags,
          category,
        }),
      ),
      ...[teamTaskPlugin, subagentPlugin].map(({ id, name, description }) => ({
        kind: 'plugin' as const,
        moduleId: id,
        title: name,
        description,
      })),
      {
        kind: 'plugin',
        moduleId: brandMediaRelease.moduleId,
        title: brandMediaModule.displayName,
      },
      ...mcpServiceCatalog.map(({ appKey, name, description, category }) => ({
        kind: 'mcp' as const,
        appKey,
        title: name,
        description,
        category,
      })),
    ];

    for (const release of Object.values(INDUSTRY_PACK_RELEASES)) {
      const { catalog, packId, displayName } = release;
      input.push({ kind: 'pack', packId, title: displayName });
      const memberGroups = [
        ['software', catalog.software],
        ['dataset', catalog.datasets],
        ['model', catalog.models],
        ['skill', catalog.skills],
        ['rule', catalog.qualityRules],
        ['example', catalog.examples],
      ] as const;
      if (packId === 'allrice.materials-science') {
        const manifest = readJson(
          'skills/industry/materials-phase1/pack-manifest.json',
        );
        // The source manifest names the phase-1 artifact. The UI uses the
        // product pack ID and the release catalog's namespaced member IDs.
        expect(manifest.packId).toBe('materials-science-phase1');
        expect(
          manifest.skills
            .map(({ id, name }: { id: string; name: string }) => [name, id])
            .sort(),
        ).toEqual(
          catalog.skills.map(({ name, skillUuid }) => [name, skillUuid]).sort(),
        );
        const members = memberGroups.flatMap(([type, list]) =>
          list.map(({ id }) => `${type}:${id}`),
        );
        expect(members).toHaveLength(34);
        expect(Object.keys(packMembers[packId] ?? {}).sort()).toEqual(
          members.sort(),
        );
      }
      for (const [type, list] of memberGroups) {
        for (const item of list) {
          input.push({
            kind: 'member',
            packId,
            memberId: `${type}:${item.id}`,
            title: 'title' in item ? item.title : item.name,
            description: item.summary,
          });
        }
      }
    }

    const approvedChoices = [
      ...Object.values(officialSkills).map(([, choice]) => choice),
      ...Object.values(plugins),
      ...Object.values(mcp),
      ...Object.values(packs),
      ...Object.values(packMembers).flatMap((members) =>
        Object.values(members),
      ),
    ];
    expect(
      new Set(approvedChoices.map(([glyph]) => glyph)).size,
    ).toBeGreaterThanOrEqual(79);

    const resolved = input.map((entry) => {
      const icon = resolveVocationalIcon(entry);
      expect(['explicit', 'brand', 'semantic'], entry.title).toContain(
        icon.source,
      );
      expect(vocationalGlyphs[icon.glyph], entry.title).toBeDefined();
      expectAccessiblePalette(entry.title, icon);
      return icon.glyph;
    });
    for (const [glyph] of approvedChoices) {
      expect(resolved).toContain(glyph);
    }
    for (const [name, [id]] of Object.entries(officialSkills)) {
      expect(catalog.find((item) => item.name === name)?.id).toBe(id);
    }
  });

  it('prefers stable official IDs and isolates MCP brands and pack members', () => {
    const [skillId] = officialSkills.office;
    const renamed = { title: '招聘简历筛选', description: '小红书爆文分析' };
    expect(
      resolveVocationalIcon({
        ...renamed,
        kind: 'official-skill',
        skillId,
        name: 'office-renamed',
      }),
    ).toEqual({ glyph: 'office', palette: 'blue', source: 'explicit' });
    expect(
      resolveVocationalIcon({ ...renamed, kind: 'skill', skillId }),
    ).toEqual({
      glyph: 'resume-screening',
      palette: 'violet',
      source: 'semantic',
    });
    expect(
      resolveVocationalIcon({
        ...renamed,
        kind: 'plugin',
        moduleId: 'agent-team',
      }),
    ).toEqual({ glyph: 'agent-team', palette: 'blue', source: 'explicit' });
    expect(
      resolveVocationalIcon({ ...renamed, kind: 'mcp', appKey: 'google-mail' }),
    ).toEqual({ glyph: 'gmail', palette: 'coral', source: 'brand' });
    expect(
      resolveVocationalIcon({ ...renamed, kind: 'mcp', appKey: 'gmail' })
        .source,
    ).toBe('explicit');
    expect(
      resolveVocationalIcon({
        ...renamed,
        kind: 'member',
        packId: 'unrelated',
        memberId: 'software:qe',
      }).source,
    ).toBe('semantic');
  });

  it.each([
    ['合同风险审查', 'contract-review', 'coral'],
    ['小红书爆文分析', 'viral-trend', 'orange'],
    ['招聘简历筛选', 'resume-screening', 'violet'],
  ])('assigns %s a recognizable shape and palette', (title, glyph, palette) => {
    expect(resolveVocationalIcon({ kind: 'skill', title })).toEqual({
      glyph,
      palette,
      source: 'semantic',
    });
  });

  it('normalizes Unicode and applies name, tags and description weights in order', () => {
    const metadata = {
      kind: 'skill' as const,
      skillId: 'author-skill',
      title: ' ＡＰＩ  网关 ',
      tags: ['招聘'],
    };
    const icon = resolveVocationalIcon(metadata);
    expect(['api', 'webhook']).toContain(icon.glyph);
    expect(icon.source).toBe('semantic');
    expect(resolveVocationalIcon({ ...metadata, title: 'api 网关' })).toEqual(
      icon,
    );
    expect(
      resolveVocationalIcon({
        kind: 'skill',
        title: '星屿',
        tags: ['招聘'],
        description: '小红书爆文分析',
      }).glyph,
    ).toBe('resume-screening');
    expect(
      resolveVocationalIcon({ kind: 'skill', title: '数字项目 Digital' })
        .source,
    ).toBe('hash');
  });

  it('spreads a category over several shapes with stable picks across metadata updates', () => {
    const icons = Array.from({ length: 20 }, (_, index) => {
      const entry = {
        kind: 'mcp' as const,
        appKey: `future-${index}`,
        title: '星屿',
        category: 'engineering_projects',
      };
      const icon = resolveVocationalIcon(entry);
      expect(icon.source).toBe('category');
      expect(
        resolveVocationalIcon({ ...entry, description: '重整旧事' }),
      ).toEqual(icon);
      return icon.glyph;
    });
    expect(new Set(icons).size).toBeGreaterThanOrEqual(4);
  });

  it('keeps voc1 shape and color pinned to immutable Unicode IDs through refresh and edits', () => {
    const initial = {
      kind: 'skill' as const,
      skillId: '技能:星屿',
      title: '星屿',
    };
    const original = resolveVocationalIcon(initial);
    expect(original.source).toBe('hash');
    expect(resolveVocationalIcon(JSON.parse(JSON.stringify(initial)))).toEqual(
      original,
    );
    expect(
      resolveVocationalIcon({
        ...initial,
        title: '朔湾',
        description: '归拢旧事',
      }),
    ).toEqual(original);
    expect(resolveVocationalIcon({ kind: 'skill', title: '星屿' })).toEqual({
      glyph: '_branch',
      palette: 'teal',
      source: 'hash',
    });
    expect(
      resolveVocationalIcon({
        kind: 'mcp',
        appKey: '__proto__',
        title: '星屿',
        category: 'constructor',
      }).source,
    ).toBe('hash');
  });
});
