import { createFileArchive } from '@allrice/file-archives';
import { readPersonalSkillArchive } from '@allrice/skill-import';
import { expect, it } from 'vitest';
import { employeeMarketRoleSkills } from '../employees/employee-market-role-skills.ts';
import { skillBytesChecksum } from '../skill-bundles.ts';
import {
  readOfficialSkillBody,
  readOfficialResource,
  readOfficialSkillSources,
} from './vocational-skill-sources.ts';

it.each(['docx', 'xlsx', 'pptx'])(
  'loads the verified Office %s guide in the native skill body',
  async (format) => {
    const { skills, read } = await readOfficialSkillSources();
    const office = skills.find(({ name }) => name === 'office')!;
    const path = `references/${format}.md`;
    const guide = office.resources.find((resource) => resource.path === path)!;
    const verified = await readOfficialResource(office, guide, read);
    const body = await readOfficialSkillBody(office, read);
    expect(body).toContain(path);
    expect(body).toContain(verified.toString('utf8').trim());
  },
);

async function checkImports({
  skills,
  read,
}: Awaited<ReturnType<typeof readOfficialSkillSources>>) {
  for (const source of skills) {
    const raw = await read(source.directory + '/SKILL.md');
    expect(skillBytesChecksum(raw.toString('utf8')), source.name).toBe(
      source.sourceChecksum,
    );
    const resources = await Promise.all(
      source.resources.map(async ({ path, bytes, checksum }) => {
        const content = await read(source.directory + '/' + path);
        expect(content.byteLength, path).toBe(bytes);
        expect(content.byteLength, path).toBeLessThan(64_000);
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
}

it('opens every published vocational package with the actual rc.2 personal Skill importer', async () => {
  const selected = await readOfficialSkillSources();
  const { skills } = selected;
  expect(
    skills.filter(({ tier }) => tier === 'builtin').map(({ name }) => name),
  ).toEqual(['office', 'web-research', 'skill-creator']);
  expect(
    skills
      .filter(({ tier }) => tier === 'preinstalled')
      .map(({ name }) => name),
  ).toEqual(['doc-coauthoring', 'research-synthesis']);
  expect(skills.filter(({ tier }) => tier === 'market')).toHaveLength(24);
  const brand = skills.find(({ name }) => name === 'brand-topic');
  expect(brand).toMatchObject({
    title: '品牌选题',
    category: '市场营销',
    tier: 'market',
    resources: [
      { path: 'references/brand-brief.md' },
      { path: 'references/output-contract.md' },
      { path: 'references/publish-checklist.md' },
      { path: 'references/retrospective.md' },
    ],
  });
  expect(skills.every(({ requiredToolRefs }) => !requiredToolRefs.length)).toBe(
    true,
  );
  const names = skills.map(({ name }) => name);
  expect(names).toEqual(
    expect.arrayContaining([
      'frontend-design',
      'alphaear-stock',
      'social-content-writing',
      'brand-positioning-pr',
      'growth-campaign-copy',
      'qa-blackbox-testing',
    ]),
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
  await checkImports(selected);
  const brandBody = await readOfficialSkillBody(brand!, selected.read);
  for (const { path } of brand!.resources)
    expect(brandBody).toContain(`<skill-resource path="${path}">`);
  const office = skills.find(({ name }) => name === 'office')!;
  const officeBody = await readOfficialSkillBody(office, selected.read);
  expect(officeBody).toContain(
    'For ordinary Office work, call `present({"files":[{"path":"report.docx"}]})`',
  );
  expect(officeBody).toContain(
    'present({"files":[{"path":"report.docx"},{"path":"references.json"}]})',
  );
  expect(officeBody).toContain(
    'the revised DOCX and its same-directory `manifest.json` with top-level `citations`',
  );
  for (const name of ['office', 'web-research']) {
    const skill = skills.find((candidate) => candidate.name === name)!;
    const body = await readOfficialSkillBody(skill, selected.read);
    expect(body).toContain('当前已加载');
    expect(body).not.toContain('请使用原生 `skill` 加载 `' + name + '`');
  }
  const synthesis = skills.find(({ name }) => name === 'research-synthesis')!;
  const synthesisBody = await readOfficialSkillBody(synthesis, selected.read);
  expect(synthesisBody).toContain(
    'For a formal scholarly literature review, follow the formal research delivery contract in `scientific-analysis` when it is listed',
  );
}, 15_000);

it('validates all seven real managed packages and requires their complete tool sets', async () => {
  const toolSets = {
    'wechat-research': ['wechat.article.search', 'wechat.article.read'],
    'browser-research': ['browser.workspace', 'browser.run'],
    'scientific-analysis': [
      'workspace.document.read',
      'workspace.skill.read',
      'python.execute',
      'workspace.export.create',
    ],
    'operations-review': [
      'workspace.document.read',
      'workspace.skill.read',
      'python.execute',
      'workspace.export.create',
    ],
    'business-reconciliation': [
      'workspace.document.read',
      'workspace.skill.read',
      'cloud.process.execute',
      'workspace.reconciliation.export',
    ],
    'market-data': ['market.quote', 'market.history'],
    'project-development': ['workspace.project', 'workspace.skill.read'],
  };
  const supported = new Set(Object.values(toolSets).flat());
  expect(supported.size).toBe(13);
  const enabled = await readOfficialSkillSources(undefined, supported);
  expect(enabled.skills).toHaveLength(36);
  expect(Object.keys(employeeMarketRoleSkills)).toHaveLength(10);
  const names = enabled.skills.map(({ name }) => name);
  expect(names).toEqual(
    expect.arrayContaining([
      ...new Set(Object.values(employeeMarketRoleSkills).flat()),
    ]),
  );
  const managed = enabled.skills.filter(
    ({ requiredToolRefs }) => requiredToolRefs.length > 0,
  );
  expect(
    Object.fromEntries(
      managed.map(({ name, requiredToolRefs }) => [name, requiredToolRefs]),
    ),
  ).toEqual(toolSets);
  await checkImports({ ...enabled, skills: managed });

  const science = managed.find(({ name }) => name === 'scientific-analysis')!;
  expect(science.version).toBe('1.2.0');
  const body = await readOfficialSkillBody(science, enabled.read);
  for (const text of [
    '严禁探测 `/opt/science`',
    'D-entry 的 auto/cloud 均为无网云端',
    '拒绝只画均值柱图',
    '前提敏感性检验',
    '实验参考线',
    'Pillow 局部裁剪',
    '不假定有 LibreOffice',
    '只承诺文本型 DOCX',
    '图片路径写入正文也不会嵌图',
    '日常问答、简短概念查询和普通办公按原需求作答',
    '交稿前 30 秒物理直觉自检',
    '10 秒学术摘要',
    '首版主图批和含引用的 DOCX 报告批各自带 `references.json`',
    '主件沿用被修订成果的类型',
    '300 dpi',
    '8192 px',
    '不追加用户未要求的成果',
    '只交图',
    'https://doi.org/<DOI>',
    '不加第三件',
  ])
    expect(body).toContain(text);
  expect(body).not.toContain('本地优先');
  supported.delete('workspace.skill.read');
  const restricted = await readOfficialSkillSources(undefined, supported);
  expect(
    restricted.skills
      .filter(({ requiredToolRefs }) => requiredToolRefs.length > 0)
      .map(({ name }) => name),
  ).toEqual(['wechat-research', 'browser-research', 'market-data']);
}, 15_000);
