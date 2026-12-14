import {
  cp,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import SkillRegistry from '@deepseek-ai/dsh-skill';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import {
  installPrincipalSkillProvider,
  PrincipalSkillClient,
} from '../../../../packages/d-entry-principal/src/skill-provider.ts';
import type {
  DEntryScopeIssue,
  PrincipalSkillRead,
  PrincipalSkillResult,
  ScopeFrame,
} from '@allrice/d-entry-principal/types';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearMaterialsSciencePackSkillsCache,
  readMaterialsSciencePackSkills,
} from './industry-pack-skills.js';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const REAL_PACK_ROOT = join(REPO_ROOT, 'skills/industry/materials-phase1');
const EXPECTED_MAT_SKILLS = [
  'mat-ase-structures',
  'mat-pymatgen-analysis',
  'mat-qe-dft-convergence',
  'mat-lammps-elastic-md',
  'mat-mlip-mace-chgnet',
  'mat-xrd-phase-rietveld',
  'mat-pycalphad-phase-diagram',
  'mat-offline-refdb-verify',
  'mat-raman-spectroscopy',
  'mat-eis-impedance-fit',
];

const tempDirs: string[] = [];

async function copyPackToTemp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'allrice-industry-skills-'));
  tempDirs.push(dir);
  const packDir = join(dir, 'materials-phase1');
  await cp(REAL_PACK_ROOT, packDir, { recursive: true });
  return packDir;
}

afterEach(async () => {
  clearMaterialsSciencePackSkillsCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('industry-pack-skills (4.2.5 materials-phase1)', () => {
  it('loads and verifies all 10 mat-* skills, strips frontmatter, embeds delivery-contract + benchmark.py, and excludes upstream/LICENSE copies', async () => {
    const signal = new AbortController().signal;
    const first = await readMaterialsSciencePackSkills(signal);
    expect(first).toHaveLength(10);
    expect(first.map((s) => s.name)).toEqual(EXPECTED_MAT_SKILLS);

    // Cached reference returned on second read (both default canonicalPackRoot and skill bundle cached).
    const second = await readMaterialsSciencePackSkills(signal);
    expect(second).toBe(first);

    // Aborted signal still rejects immediately even when caches are warm.
    const aborted = new AbortController();
    const abortReason = new Error('WARM_CACHE_ABORT');
    aborted.abort(abortReason);
    await expect(readMaterialsSciencePackSkills(aborted.signal)).rejects.toBe(
      abortReason,
    );

    // Clearing cache resets both default root resolution and verified entries.
    clearMaterialsSciencePackSkillsCache();
    const afterClear = await readMaterialsSciencePackSkills(signal);
    expect(afterClear).not.toBe(first);
    expect(afterClear).toEqual(first);

    for (const skill of first) {
      expect(skill.userInvocable).toBe(true);
      expect(skill.modelInvocable).toBe(true);
      expect(skill.revision).toMatch(/^sha256:[a-f0-9]{64}$/u);
      expect(skill.description.length).toBeGreaterThan(10);
      expect(skill.description.length).toBeLessThanOrEqual(500);
      expect(skill.description).toContain('/opt/science/');
      for (const instruction of [
        'MPLBACKEND=Agg MPLCONFIGDIR=/tmp/mpl PYTHONDONTWRITEBYTECODE=1 PYTHONUTF8=1',
        '/opt/refdata/materials-fonts/NotoSansCJKsc-Regular.otf',
        'fm.fontManager.addfont(font)',
        'fallback_to_default=False',
        'bash 断网',
        'web_search',
        'materials_project_query',
        'work/sub_<task>/',
        '亲自读盘',
        'Pillow 局部裁剪',
        '交稿前 30 秒物理直觉自检',
        '10 秒学术摘要',
        'sources.md',
        'https://doi.org/<DOI>',
        'replacesFeedbackIds',
        'citations',
      ])
        expect(skill.content, skill.name).toContain(instruction);
      expect(skill.content).not.toContain('/opt/allrice/science');
      if (
        ['mat-xrd-phase-rietveld', 'mat-raman-spectroscopy'].includes(
          skill.name,
        )
      ) {
        expect(skill.content).toContain('不预装 Matplotlib');
        expect(skill.content).toContain('紧凑 CSV/JSON');
      }
      if (skill.name === 'mat-eis-impedance-fit') {
        expect(skill.content).toContain(
          '/opt/science/materials-phase1-native/electrochemical-impedance/bin/python plot.py',
        );
        expect(skill.content).toContain('sameSpectrumComparison');
        expect(skill.content).toContain('负相角');
        expect(skill.content).toContain('"svg.fonttype": "path"');
      }
      // Frontmatter stripped; actionable resources embedded.
      expect(skill.content.startsWith('---\n')).toBe(false);
      expect(skill.content).toContain(
        '<skill-resource path="references/delivery-contract.md">',
      );
      for (const instruction of [
        '日常问答、概念查询、普通办公及用户限定的单件任务按原范围完成',
        '原生 `present` 的独立矢量副件用 PDF',
        '300 dpi，单边不超过 8192 px',
        '首版主图批和含引用的 DOCX 报告批各自带 `references.json`',
        '同目录修订主件与 `manifest.json`，不加第三件',
        '主件沿用被修订成果的类型',
      ])
        expect(skill.content, skill.name).toContain(instruction);
      expect(skill.content).toContain(
        '<skill-resource path="scripts/benchmark.py">',
      );
      // Upstream copies & LICENSE texts are not embedded as skill-resource blocks.
      expect(skill.content).not.toContain(
        '<skill-resource path="references/upstream',
      );
      expect(skill.content).not.toContain(
        '<skill-resource path="references/LICENSE',
      );
    }
  });

  it('exposes all 10 mat-* skills into real DSH SkillRegistry via installPrincipalSkillProvider and serves SKILL.md + scripts/benchmark.py on get()', async () => {
    const signal = new AbortController().signal;
    const skills = await readMaterialsSciencePackSkills(signal);

    const ctx = new Context();
    await ctx.plugin(SystemPrompt, {});
    await ctx.plugin(SkillRegistry, {});
    await ctx.plugin(ToolRuntime, {});
    ctx.provide('agents', {} as Context['agents']);

    const scopeAbort = new AbortController();
    const issue: DEntryScopeIssue = {
      scopeId: 'scope-science-e2e',
      access: 'page',
      identity: {
        organizationId: '11111111-1111-4111-8111-111111111111',
        workspaceId: '22222222-2222-4222-8222-222222222222',
        personId: '33333333-3333-4333-8333-333333333333',
        employeeInstanceId: '44444444-4444-4444-8444-444444444444',
        employeeVersionId: '55555555-5555-4555-8555-555555555555',
        employeeRevision: 1,
        threadId: null,
      },
    };

    let packEnabled = true;

    const handleSkillRead = (
      read: PrincipalSkillRead,
    ): PrincipalSkillResult => {
      const visible = packEnabled ? skills : [];
      if (read.kind === 'list') {
        return {
          kind: 'catalog',
          entries: visible.map(
            ({
              name,
              description,
              revision,
              userInvocable,
              modelInvocable,
            }) => ({
              name,
              description,
              revision,
              userInvocable,
              modelInvocable,
            }),
          ),
        };
      }
      const match = visible.find(
        (s) => s.name === read.name && s.revision === read.revision,
      );
      if (!match) return { kind: 'unavailable' };
      const offset = read.offset ?? 0;
      return { kind: 'body', content: match.content.slice(offset) };
    };

    const scopes = new Map();
    const providerControl = installPrincipalSkillProvider(ctx, scopes);
    // Wait for Cordis inject(['skills', 'agents', 'tools']) to register the provider.
    await ctx.inject(['skills', 'agents', 'tools'], () => {});
    const client = new PrincipalSkillClient(
      issue.scopeId,
      scopeAbort.signal,
      (frame: ScopeFrame) => {
        if (frame.type === 'skill-read') {
          queueMicrotask(() => {
            client.receive({
              type: 'skill-result',
              id: frame.id,
              result: handleSkillRead(frame.read),
            });
          });
        }
      },
      providerControl.invalidate,
    );
    const scope = {
      issue,
      current: <T>(read: () => Promise<T>) => read(),
      abort: scopeAbort,
      skills: client,
    };
    scopes.set(issue.scopeId, scope);

    try {
      // 1. Enabled pack -> all 10 mat-* skills appear in DSH SkillRegistry (<available_skills>)!
      const listed = await providerControl.run(
        scope,
        signal,
        () => ctx.skills.list({ cwd: '/work', signal }),
        false,
      );
      expect(listed.map((s) => s.name)).toEqual(
        [...EXPECTED_MAT_SKILLS].sort(),
      );

      // 2. Reading a skill via DSH SkillRegistry returns verified SKILL.md + benchmark.py!
      const loaded = await providerControl.run(
        scope,
        signal,
        () => ctx.skills.get('mat-pymatgen-analysis', { cwd: '/work', signal }),
        false,
      );
      expect(loaded?.name).toBe('mat-pymatgen-analysis');
      expect(loaded?.content).toContain(
        '/opt/science/materials-crystal/crystal/bin/python',
      );
      expect(loaded?.content).toContain(
        '<skill-resource path="scripts/benchmark.py">',
      );
      expect(loaded?.content).toContain('def main()');

      // Pending solver dependencies still allow reading guidance by name.
      for (const [name, dependency, input] of [
        ['mat-qe-dft-convergence', 'chem-qe', 'SCF 输入'],
        ['mat-lammps-elastic-md', 'chem-lammps 和 chem-eam', 'LAMMPS 结构文件'],
        ['mat-mlip-mace-chgnet', 'chem-mlip-cpu', '扩展 XYZ'],
      ] as const) {
        const skill = await providerControl.run(
          scope,
          signal,
          () => ctx.skills.get(name, { cwd: '/work', signal }),
          false,
        );
        expect(skill?.content).toContain(`${dependency} 待挂载`);
        expect(skill?.content).toContain('不执行待挂载求解器或其基准');
        expect(skill?.content).toContain(input);
        if (name === 'mat-mlip-mace-chgnet') {
          expect(skill?.content).toContain(
            '/opt/science/materials-mattersim/mattersim-cpu/bin/python',
          );
          expect(skill?.content).toContain(
            '/opt/refdata/materials-phase1-models/mattersim-v1.0.0-1M.pth',
          );
          expect(skill?.content).toContain('不得用它替代指定的 MACE 或 CHGNet');
        }
      }

      // 3. Disabling pack + sending skills-changed invalidates DSH cache -> ZERO mat-* skills leaked!
      packEnabled = false;
      client.receive({ type: 'skills-changed' });
      const afterDisable = await providerControl.run(
        scope,
        signal,
        () => ctx.skills.list({ cwd: '/work', signal }),
        false,
      );
      expect(afterDisable).toEqual([]);
    } finally {
      scopeAbort.abort();
      await ctx.fiber.dispose();
    }
  });

  it('fails closed on SKILL.md tamper, script resource tamper, symlinks, hardlinks, path traversal, and recovers cache after failure', async () => {
    const signal = new AbortController().signal;

    // 1. Tampered SKILL.md -> checksum mismatch (and cache does not remain poisoned!)
    const tamperedSkillDir = await copyPackToTemp();
    const skillPath = join(tamperedSkillDir, 'mat-ase-structures/SKILL.md');
    const originalSkill = await readFile(skillPath, 'utf8');
    await writeFile(skillPath, `${originalSkill}\n<!-- tampered -->\n`, 'utf8');
    await expect(
      readMaterialsSciencePackSkills(signal, { packRoot: tamperedSkillDir }),
    ).rejects.toThrow('INDUSTRY_SKILL_CHECKSUM_MISMATCH:mat-ase-structures');

    // Restore original file -> subsequent load succeeds (error did not poison cache).
    await writeFile(skillPath, originalSkill, 'utf8');
    const recovered = await readMaterialsSciencePackSkills(signal, {
      packRoot: tamperedSkillDir,
    });
    expect(recovered).toHaveLength(10);

    // 2. Tampered scripts/benchmark.py -> resource checksum mismatch
    const tamperedScriptDir = await copyPackToTemp();
    const scriptPath = join(
      tamperedScriptDir,
      'mat-ase-structures/scripts/benchmark.py',
    );
    await writeFile(scriptPath, '# evil\n', 'utf8');
    await expect(
      readMaterialsSciencePackSkills(signal, { packRoot: tamperedScriptDir }),
    ).rejects.toThrow(
      'INDUSTRY_SKILL_RESOURCE_CHECKSUM_MISMATCH:mat-ase-structures:scripts/benchmark.py',
    );

    // 3. Symlink on SKILL.md -> rejected (O_NOFOLLOW + lstat)
    const symlinkFileDir = await copyPackToTemp();
    const outsideFile = join(symlinkFileDir, '../outside-skill.md');
    await writeFile(outsideFile, originalSkill, 'utf8');
    await unlink(join(symlinkFileDir, 'mat-ase-structures/SKILL.md'));
    await symlink(
      outsideFile,
      join(symlinkFileDir, 'mat-ase-structures/SKILL.md'),
    );
    await expect(
      readMaterialsSciencePackSkills(signal, { packRoot: symlinkFileDir }),
    ).rejects.toThrow('INDUSTRY_SKILL_SYMLINK_REJECTED');

    // 4. Symlink on skill directory -> rejected
    const symlinkSubdirDir = await copyPackToTemp();
    const movedDir = join(symlinkSubdirDir, '../moved-ase');
    await cp(join(symlinkSubdirDir, 'mat-ase-structures'), movedDir, {
      recursive: true,
    });
    await rm(join(symlinkSubdirDir, 'mat-ase-structures'), {
      recursive: true,
      force: true,
    });
    await symlink(movedDir, join(symlinkSubdirDir, 'mat-ase-structures'));
    await expect(
      readMaterialsSciencePackSkills(signal, { packRoot: symlinkSubdirDir }),
    ).rejects.toThrow('INDUSTRY_SKILL_SYMLINK_REJECTED');

    // 5. Symlink on pack root itself -> rejected
    const realDir = await copyPackToTemp();
    const linkPackRoot = `${realDir}-symlink`;
    await symlink(realDir, linkPackRoot);
    await expect(
      readMaterialsSciencePackSkills(signal, { packRoot: linkPackRoot }),
    ).rejects.toThrow('INDUSTRY_SKILL_PACK_ROOT_UNSAFE');

    // 6. Hardlink (nlink > 1) -> rejected
    const hardlinkDir = await copyPackToTemp();
    await link(
      join(hardlinkDir, 'mat-ase-structures/SKILL.md'),
      join(hardlinkDir, 'mat-ase-structures/SKILL.hardlink.md'),
    );
    await expect(
      readMaterialsSciencePackSkills(signal, { packRoot: hardlinkDir }),
    ).rejects.toThrow('INDUSTRY_SKILL_FILE_UNSAFE');

    // 7. Synchronized tamper of BOTH pack-manifest.json and SKILL.md -> rejected by compiled manifest SHA-256 pin!
    const syncTamperDir = await copyPackToTemp();
    const syncManifestPath = join(syncTamperDir, 'pack-manifest.json');
    const syncSkillPath = join(syncTamperDir, 'mat-ase-structures/SKILL.md');
    const syncManifest = JSON.parse(
      await readFile(syncManifestPath, 'utf8'),
    ) as {
      skills: Array<{
        name: string;
        sourceChecksum: string;
        contentChecksum: string;
        resources: Array<{ path: string }>;
      }>;
    };
    const forgedSkill = originalSkill + '\n# synchronized forge\n';
    await writeFile(syncSkillPath, forgedSkill, 'utf8');
    const aseEntry = syncManifest.skills.find(
      (s) => s.name === 'mat-ase-structures',
    )!;
    const { skillBytesChecksum } = await import('@allrice/database');
    aseEntry.sourceChecksum = skillBytesChecksum(forgedSkill);
    const forgedBody = forgedSkill
      .replaceAll('\r\n', '\n')
      .slice(forgedSkill.replaceAll('\r\n', '\n').indexOf('\n---\n', 4) + 5)
      .trim();
    aseEntry.contentChecksum = skillBytesChecksum(forgedBody);
    await writeFile(
      syncManifestPath,
      JSON.stringify(syncManifest, null, 2),
      'utf8',
    );
    await expect(
      readMaterialsSciencePackSkills(signal, { packRoot: syncTamperDir }),
    ).rejects.toThrow('INDUSTRY_SKILL_MANIFEST_CHECKSUM_MISMATCH');

    // 8. Frontmatter name mismatch -> rejected even if manifest checksum pin is disabled
    const badFrontmatterDir = await copyPackToTemp();
    const badFmManifestPath = join(badFrontmatterDir, 'pack-manifest.json');
    const badFmSkillPath = join(
      badFrontmatterDir,
      'mat-ase-structures/SKILL.md',
    );
    const badFmText = originalSkill.replace(
      'name: mat-ase-structures',
      'name: mat-impostor',
    );
    await writeFile(badFmSkillPath, badFmText, 'utf8');
    const badFmManifest = JSON.parse(
      await readFile(badFmManifestPath, 'utf8'),
    ) as typeof syncManifest;
    const badFmEntry = badFmManifest.skills.find(
      (s) => s.name === 'mat-ase-structures',
    )!;
    badFmEntry.sourceChecksum = skillBytesChecksum(badFmText);
    await writeFile(
      badFmManifestPath,
      JSON.stringify(badFmManifest, null, 2),
      'utf8',
    );
    await expect(
      readMaterialsSciencePackSkills(signal, {
        packRoot: badFrontmatterDir,
        expectedManifestChecksum: null,
      }),
    ).rejects.toThrow(
      'INDUSTRY_SKILL_FRONTMATTER_NAME_MISMATCH:mat-ase-structures',
    );

    // 9. Path traversal in manifest resources -> rejected by Zod schema even without manifest hash pin
    const traversalDir = await copyPackToTemp();
    const manifestPath = join(traversalDir, 'pack-manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      skills: Array<{ resources: Array<{ path: string }> }>;
    };
    manifest.skills[0]!.resources[0]!.path = 'references/../../etc/passwd';
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    await expect(
      readMaterialsSciencePackSkills(signal, {
        packRoot: traversalDir,
        expectedManifestChecksum: null,
      }),
    ).rejects.toThrow();

    // 10. Non-existent directory -> fails cleanly
    const missingDir = join(traversalDir, 'nonexistent');
    await mkdir(join(traversalDir, 'empty'), { recursive: true });
    await expect(
      readMaterialsSciencePackSkills(signal, { packRoot: missingDir }),
    ).rejects.toThrow();
  });
});
