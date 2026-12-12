import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ChecksumSchema,
  SkillResourcePathSchema,
  UuidSchema,
  personalSkillLimits,
} from '@allrice/contracts';
import { skillBytesChecksum } from '@allrice/database';
import { createFileArchive } from '@allrice/file-archives';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { readPersonalSkillArchive } from './personal-skill-package.ts';

const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));
const packRoot = join(repositoryRoot, 'skills/industry/materials-phase1');

const allowedSpdxLicenses = new Set([
  'MIT',
  'Apache-2.0',
  'LGPL-2.1-or-later',
  'LGPL-3.0-or-later',
]);

const secretPatterns: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: 'openai-key', pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/u },
  { name: 'github-classic-token', pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/u },
  { name: 'github-fine-token', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/u },
  { name: 'aws-access-key', pattern: /\bAKIA[0-9A-Z]{16}\b/u },
  {
    name: 'private-key-block',
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/u,
  },
  {
    name: 'hardcoded-api-key-assign',
    pattern:
      /\b(?:MP_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|HF_TOKEN)\s*=\s*['"][A-Za-z0-9._-]{8,}['"]/u,
  },
  {
    name: 'bearer-token',
    pattern: /\bBearer\s+[A-Za-z0-9._-]{24,}\b/u,
  },
];

const volumeSchema = z.strictObject({
  artifactId: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
  role: z.enum(['env', 'data']),
  guestMount: z.string().regex(/^\/opt\/(?:science|refdata)\/[a-z0-9-]+$/u),
  mode: z.enum(['ro,nosuid,nodev', 'ro,noexec,nosuid,nodev']),
  status: z.enum(['sealed', 'pending']),
  imageName: z.string().min(1).optional(),
  bytes: z.int().positive().optional(),
  digest: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
});

const upstreamSchema = z.strictObject({
  author: z.string().min(1),
  repo: z.string().url(),
  commitSha: z.string().regex(/^[a-f0-9]{40}$/u),
  skillPath: z.string().min(1),
  license: z.string().refine((value) => allowedSpdxLicenses.has(value)),
  licenseUrl: z.string().url(),
  bundledUpstream: SkillResourcePathSchema,
  bundledLicense: SkillResourcePathSchema,
  upstreamSha256: ChecksumSchema,
});

const excludedUpstreamSchema = z.strictObject({
  repo: z.string().url(),
  commitSha: z.string().min(1),
  license: z.string().min(1),
  reason: z.string().min(1),
});

const skillEntrySchema = z.strictObject({
  id: UuidSchema,
  name: z
    .string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)
    .max(64),
  matIds: z
    .array(z.string().regex(/^MAT\d{2}$/u))
    .min(1)
    .max(4),
  title: z.string().min(1).max(120),
  shortDescription: z.string().trim().min(1).max(500),
  version: z.string().regex(/^\d+\.\d+\.\d+$/u),
  category: z.string().min(1).max(80),
  tags: z.array(z.string().min(1).max(64)).min(1).max(12),
  deliverableType: z.enum([
    'research-computation-bundle',
    'research-characterization-bundle',
  ]),
  directory: z
    .string()
    .regex(/^skills\/industry\/materials-phase1\/[a-z0-9-]+$/u),
  sourceChecksum: ChecksumSchema,
  contentChecksum: ChecksumSchema,
  resources: z
    .array(
      z.strictObject({
        path: SkillResourcePathSchema,
        bytes: z.int().nonnegative().max(personalSkillLimits.resourceBytes),
        checksum: ChecksumSchema,
      }),
    )
    .min(3)
    .max(personalSkillLimits.packageResources),
  requirements: z.strictObject({
    envArtifactId: z.string().regex(/^[a-z0-9-]+$/u),
    envMount: z.string().regex(/^\/opt\/science\/[a-z0-9-]+$/u),
    m5TestEnvPrefix: z.string().startsWith('/opt/allrice/science/envs/'),
    refdataMounts: z
      .array(z.string().regex(/^\/opt\/refdata\/[a-z0-9-]+$/u))
      .min(1),
    recommendedMemoryMiB: z.union([z.literal(4096), z.literal(8192)]),
    heavyMemoryMiB: z.literal(8192),
    recommendedThreads: z.strictObject({
      '4GiB': z.int().min(1).max(4),
      '8GiB': z.int().min(1).max(8),
    }),
  }),
  exampleTask: z.string().min(10).max(500),
  upstreams: z.array(upstreamSchema).min(1),
  excludedUpstreams: z.array(excludedUpstreamSchema).optional(),
});

const packManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  releaseDigest: ChecksumSchema,
  packId: z.literal('materials-science-phase1'),
  version: z.string().regex(/^\d+\.\d+\.\d+$/u),
  industryId: z.literal('materials-science'),
  status: z.string().min(1),
  platform: z.literal('linux/arm64'),
  vm: z.strictObject({
    defaultMemoryMiB: z.literal(4096),
    heavyMemoryMiB: z.literal(8192),
    readOnlyVolumes: z.array(volumeSchema).min(10),
  }),
  deliverableTypes: z
    .array(
      z.strictObject({
        id: z.enum([
          'research-computation-bundle',
          'research-characterization-bundle',
        ]),
        mediaTypes: z.array(z.string().min(1)).min(1),
      }),
    )
    .min(2),
  skills: z.array(skillEntrySchema).min(8).max(10),
});

async function walkRelativeFiles(
  directory: string,
  prefix = '',
): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    if (entry.name === '__pycache__' || entry.name.endsWith('.pyc')) continue;
    const rel = prefix ? posix.join(prefix, entry.name) : entry.name;
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await walkRelativeFiles(full, rel)));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results.sort();
}

function scanSecrets(text: string): string[] {
  const hits: string[] = [];
  for (const { name, pattern } of secretPatterns) {
    if (pattern.test(text)) hits.push(name);
  }
  return hits;
}

describe('AllRice 4.2.5 materials-phase1 industry skill pack', () => {
  it('keeps the ARM64 release runner on the sealed input paths and preserves prior evidence', async () => {
    const script = join(
      repositoryRoot,
      'scripts/run-materials-phase1-arm64-benchmarks.sh',
    );
    const runner = await readFile(script, 'utf8');
    execFileSync('bash', ['-n', script]);
    for (const path of [
      'materials-cod/cod_full.parquet',
      'materials-oqmd/formation-energy.sqlite',
      'materials-characterization/jdft_3d-9-24-2025.json.zip',
      'materials-reference/sssp/efficiency/Si.pbe-n-rrkjus_psl.1.0.0.UPF',
      '/opt/science/chem-qe/bin/pw.x',
      '/opt/science/chem-lammps/bin/lmp',
      '/opt/science/chem-mlip-cpu/bin/python',
    ])
      expect(runner).toContain(path);
    expect(runner).not.toMatch(
      /\/opt\/allrice\/science|ALLOW_SYSTEM_PYTHON|PYTHON_BIN|command -v|rm -rf/u,
    );
    expect(runner).toContain(
      '2c76254f6fc379fddfce0a7e84fb5385bb135d3e399294f6eeb6680d0365b74b',
    );
    expect(runner).toContain('sha256sum --check --status');
    expect(runner).toContain('mkdir "$EVIDENCE_DIR"');
    expect(runner).toContain('unset PYTHONHOME PYTHONPATH PYTHONOPTIMIZE');
    expect(runner).toContain('export PYTHONNOUSERSITE=1');
    expect(runner).toContain(
      'any(value is not True for value in checks.values())',
    );
    const eis = await readFile(
      join(packRoot, 'mat-eis-impedance-fit/scripts/benchmark.py'),
      'utf8',
    );
    expect(eis).toContain('"validityMethod": method');
    expect(eis).toContain('"rcFallbackWithin2Pct"');
    expect(eis).toContain('"linKKWithin2Pct"');
    expect(eis).toContain(
      'residual_check: linkk_res["maxRelResidualPct"] < 2.0',
    );
    expect(eis).toContain(
      '"status": "pass" if all(checks.values()) else "fail"',
    );
    expect(eis).toMatch(
      /write_bundle\(out_dir, payload, env_lock, receipt\)\s+if receipt\["status"\] != "pass":\s+raise SystemExit/u,
    );
    expect(runner).not.toContain('echo "PASS');
    expect(runner).toContain('--require-gsas');
    expect(runner).toContain('checks.get("gsasIIImportCheck") is not True');
    const host = await readFile(
      join(
        repositoryRoot,
        'scripts/person-vm-image/run-materials-benchmark.mjs',
      ),
      'utf8',
    );
    for (const check of [
      'createReadonlyVolumeResolver',
      'assertReadonlyArtifactInspection',
      'assertReadonlyGuestMounts',
      'before.bootId',
      'after.bootId',
      'resultsSha256',
    ]) {
      expect(host).toContain(check);
    }
    const refdb = await readFile(
      join(packRoot, 'mat-offline-refdb-verify/SKILL.md'),
      'utf8',
    );
    expect(refdb).toContain('标准库增量解码');
    expect(refdb).not.toContain('必须 `ijson`');
  });

  it('rejects contradictory EIS and missing GSAS-II receipts before chart conversion', async () => {
    const runner = await readFile(
      join(repositoryRoot, 'scripts/run-materials-phase1-arm64-benchmarks.sh'),
      'utf8',
    );
    const postprocess = runner.split("<<'PY'\n")[1]!.split('\nPY\n')[0]!;
    // Execute the actual release check on correctly hashed, but invalid, fixture bundles.
    execFileSync(
      'python3',
      [
        '-B',
        '-I',
        '-c',
        `
from pathlib import Path
from tempfile import TemporaryDirectory
import hashlib, json, sys
script = sys.stdin.read()
with TemporaryDirectory() as tmp:
    for index, (skill, checks, expected) in enumerate([
        ("mat-eis-impedance-fit", {"linKKWithin2Pct": False}, "Failed or missing benchmark checks"),
        ("mat-eis-impedance-fit", {"rcFallbackWithin2Pct": False}, "Failed or missing benchmark checks"),
        ("mat-xrd-phase-rietveld", {"siLatticeWithin01Pct": True}, "Missing GSAS-II import proof"),
    ]):
        root = Path(tmp) / str(index) / skill
        files = {
            "checks/receipt.json": json.dumps({"dataSource":"sealed-refdata", "status":"pass", "checks":checks}).encode(),
            "results/plot.svg": b"<svg/>",
        }
        for name, data in files.items():
            (root/name).parent.mkdir(parents=True)
            (root/name).write_bytes(data)
        (root/"manifest.json").write_text(json.dumps({"files":{
            name: {"size":len(data), "sha256":"sha256:"+hashlib.sha256(data).hexdigest()}
            for name, data in files.items()
        }}))
        sys.argv = ["postprocess", str(root), "unused.otf"]
        try:
            exec(script, {})
        except ValueError as exc:
            if expected not in str(exc): raise
        else:
            raise AssertionError("invalid fixture was accepted")
        if any((root/name).read_bytes()!=data for name,data in files.items()):
            raise AssertionError("failure overwrote evidence")
`,
      ],
      { input: postprocess },
    );
  });

  it('validates pack-manifest.json, DSH rc.2 importer compatibility, AllRice adaptation sections, and resource integrity for all 10 skills', async () => {
    const manifestRaw = await readFile(
      join(packRoot, 'pack-manifest.json'),
      'utf8',
    );
    const manifest = packManifestSchema.parse(JSON.parse(manifestRaw));
    expect(manifest.skills).toHaveLength(10);

    // Ensure every volume role enforces exact mount flags (noexec strictly on data, never on env)
    for (const vol of manifest.vm.readOnlyVolumes) {
      if (vol.role === 'env') {
        expect(vol.guestMount.startsWith('/opt/science/')).toBe(true);
        expect(vol.mode).toBe('ro,nosuid,nodev');
      } else {
        expect(vol.guestMount.startsWith('/opt/refdata/')).toBe(true);
        expect(vol.mode).toBe('ro,noexec,nosuid,nodev');
      }
    }

    // Coverage of all required Phase 1 MAT workflows
    const coveredMatIds = new Set(manifest.skills.flatMap((s) => s.matIds));
    for (const required of [
      'MAT01',
      'MAT05',
      'MAT08',
      'MAT10',
      'MAT11',
      'MAT12',
      'MAT14',
      'MAT15',
      'MAT16',
      'MAT17',
      'MAT18',
      'MAT20',
      'MAT25',
      'MAT26',
    ]) {
      expect(coveredMatIds.has(required), `missing ${required}`).toBe(true);
    }

    expect(new Set(manifest.skills.map((s) => s.id)).size).toBe(
      manifest.skills.length,
    );
    expect(new Set(manifest.skills.map((s) => s.name)).size).toBe(
      manifest.skills.length,
    );

    const declaredVolumeMounts = new Set(
      manifest.vm.readOnlyVolumes.map((v) => v.guestMount),
    );

    for (const skill of manifest.skills) {
      expect(skill.directory).toBe(
        `skills/industry/materials-phase1/${skill.name}`,
      );
      expect(
        declaredVolumeMounts.has(skill.requirements.envMount),
        `${skill.name} undeclared envMount ${skill.requirements.envMount}`,
      ).toBe(true);
      for (const refMount of skill.requirements.refdataMounts) {
        expect(
          declaredVolumeMounts.has(refMount),
          `${skill.name} undeclared refdataMount ${refMount}`,
        ).toBe(true);
      }
      expect(skill.version).toBe(manifest.version);
      expect(skill.requirements.refdataMounts).toContain(
        '/opt/refdata/materials-fonts',
      );
      const skillDir = join(repositoryRoot, skill.directory);
      const rawSkill = await readFile(join(skillDir, 'SKILL.md'));
      const rawText = rawSkill.toString('utf8');

      // Exact source checksum
      expect(skillBytesChecksum(rawSkill), skill.name).toBe(
        skill.sourceChecksum,
      );

      // Frontmatter must never carry wildcard Claude tool grants and must align memory tier
      const fmEnd = rawText.indexOf('\n---\n', 4);
      expect(fmEnd, `${skill.name} frontmatter`).toBeGreaterThan(4);
      const fmBlock = rawText.slice(4, fmEnd);
      expect(fmBlock).not.toMatch(/\ballowed-tools\s*:/u);
      expect(
        fmBlock,
        `${skill.name} memoryTierMiB matches recommendedMemoryMiB`,
      ).toContain(`memoryTierMiB: ${skill.requirements.recommendedMemoryMiB}`);

      // Required AllRice adaptation sections
      expect(rawText, `${skill.name} envMount`).toContain(
        skill.requirements.envMount,
      );
      expect(rawText, `${skill.name} refdata`).toContain('/opt/refdata/');
      expect(rawText, `${skill.name} 4G tier`).toContain('4 GiB');
      expect(rawText, `${skill.name} 8G tier`).toContain('8 GiB');
      expect(rawText, `${skill.name} threads`).toContain('OMP_NUM_THREADS');
      expect(rawText, `${skill.name} long compute`).toContain('20 分钟');
      expect(rawText, `${skill.name} handoff`).toContain('算力接力');
      expect(rawText, `${skill.name} delivery contract`).toContain(
        'references/delivery-contract.md',
      );
      expect(rawText, `${skill.name} deliverableType`).toContain(
        skill.deliverableType,
      );
      expect(rawText, `${skill.name} manifest.json`).toContain('manifest.json');
      expect(rawText, `${skill.name} benchmark.py`).toContain(
        'scripts/benchmark.py',
      );

      // Verify exact resource inventory (no missing or unmanifested resource files)
      const actualFiles = await walkRelativeFiles(skillDir);
      const actualResourcePaths = actualFiles.filter((rel) =>
        /^(?:references|assets|scripts)\//u.test(rel),
      );
      expect(
        skill.resources.map((r) => r.path).sort(),
        `${skill.name} resource list`,
      ).toEqual(actualResourcePaths);

      let totalBytes = 0;
      const archiveEntries: Array<{ path: string; bytes: Uint8Array }> = [
        { path: 'SKILL.md', bytes: rawSkill },
      ];
      for (const resource of skill.resources) {
        const bytes = await readFile(join(skillDir, resource.path));
        expect(bytes.byteLength, `${skill.name}/${resource.path}`).toBe(
          resource.bytes,
        );
        expect(
          skillBytesChecksum(bytes),
          `${skill.name}/${resource.path}`,
        ).toBe(resource.checksum);
        totalBytes += bytes.byteLength;
        archiveEntries.push({ path: resource.path, bytes });
      }
      expect(
        totalBytes,
        `${skill.name} total resource bytes`,
      ).toBeLessThanOrEqual(personalSkillLimits.totalResourceBytes);

      // Run through the ACTUAL DSH rc.2 personal Skill importer
      const zip = await createFileArchive(archiveEntries);
      const candidates = await readPersonalSkillArchive(zip);
      expect(candidates, skill.name).toHaveLength(1);
      const [candidate] = candidates;
      expect(candidate?.issues, `${skill.name} importer issues`).toEqual([]);
      expect(candidate?.parsed?.definition.name).toBe(skill.name);
      expect(candidate?.parsed?.definition.description).toBe(
        skill.shortDescription,
      );
      expect(candidate?.parsed?.definition.checksum).toBe(
        skill.contentChecksum,
      );
      expect(candidate?.resources).toHaveLength(skill.resources.length);
    }
  }, 20_000);

  it('verifies complete upstream commit attribution, permissive LICENSE texts, exclusion records, and TSV ledger sync', async () => {
    const manifest = packManifestSchema.parse(
      JSON.parse(await readFile(join(packRoot, 'pack-manifest.json'), 'utf8')),
    );
    const tsvText = await readFile(
      join(packRoot, 'SOURCES-LICENSES.tsv'),
      'utf8',
    );
    const [header, ...rows] = tsvText.trim().split('\n');
    expect(header?.split('\t')).toEqual([
      'skill',
      'mat_ids',
      'upstream_author',
      'upstream_repo',
      'commit_sha',
      'upstream_file',
      'spdx_license',
      'license_url',
      'upstream_sha256',
      'bundled_license',
      'adaptation_notes',
    ]);

    const tsvByKey = new Map(
      rows.map((line) => {
        const cols = line.split('\t');
        return [`${cols[0]}::${cols[5]}`, cols] as const;
      }),
    );

    let expectedUpstreamCount = 0;
    for (const skill of manifest.skills) {
      const skillDir = join(repositoryRoot, skill.directory);
      const skillMd = await readFile(join(skillDir, 'SKILL.md'), 'utf8');

      const bundledUpstreamPaths = skill.resources
        .map((r) => r.path)
        .filter((p) => /^references\/upstream.*\.md$/u.test(p))
        .sort();
      const declaredUpstreamPaths = skill.upstreams
        .map((u) => u.bundledUpstream)
        .sort();
      expect(
        declaredUpstreamPaths,
        `${skill.name} all bundled upstream*.md accounted for in upstreams[]`,
      ).toEqual(bundledUpstreamPaths);

      for (const up of skill.upstreams) {
        expectedUpstreamCount += 1;
        expect(allowedSpdxLicenses.has(up.license)).toBe(true);

        // Upstream file exact hash matches SKILL.md & manifest
        const upstreamBytes = await readFile(
          join(skillDir, up.bundledUpstream),
        );
        const actualSha = skillBytesChecksum(upstreamBytes);
        expect(actualSha).toBe(up.upstreamSha256);
        expect(skillMd).toContain(up.commitSha);
        expect(skillMd).toContain(actualSha.slice(7));

        // Bundled LICENSE text must be genuine permissive license, never NC / PolyForm-NC
        const licenseText = await readFile(
          join(skillDir, up.bundledLicense),
          'utf8',
        );
        expect(licenseText.length).toBeGreaterThanOrEqual(400);
        expect(licenseText).not.toMatch(
          /NonCommercial|PolyForm Noncommercial|CC BY-NC/iu,
        );
        if (up.license === 'MIT') {
          expect(licenseText).toMatch(/Permission is hereby granted/u);
        } else if (up.license === 'Apache-2.0') {
          expect(licenseText).toContain('Apache License');
          expect(licenseText).toContain('Version 2.0');
        }

        // Exact TSV ledger match
        const row = tsvByKey.get(`${skill.name}::${up.skillPath}`);
        expect(row, `TSV missing ${skill.name}::${up.skillPath}`).toBeDefined();
        expect(row?.[4]).toBe(up.commitSha);
        expect(row?.[6]).toBe(up.license);
        expect(row?.[8]).toBe(up.upstreamSha256);
        expect(row?.[9]).toBe(`${skill.directory}/${up.bundledLicense}`);
      }
    }
    expect(rows).toHaveLength(expectedUpstreamCount);

    // Explicit compliance exclusion audit checks
    const lammps = manifest.skills.find(
      (s) => s.name === 'mat-lammps-elastic-md',
    )!;
    expect(lammps.upstreams[0]?.repo).toBe(
      'https://github.com/SFETNI/Deep-Matter-Chem-Skills',
    );
    expect(lammps.excludedUpstreams?.[0]?.license).toBe('CC-BY-NC-4.0');

    const xrd = manifest.skills.find(
      (s) => s.name === 'mat-xrd-phase-rietveld',
    )!;
    expect(xrd.upstreams[0]?.commitSha).toBe(
      '6638e54e5161173ddb3a4bedc8854827b7c8ab67',
    );
    expect(xrd.excludedUpstreams?.[0]?.license).toBe(
      'PolyForm-Noncommercial-1.0.0',
    );
  });

  it('contains zero hardcoded credentials and all benchmark scripts pass Python syntax check with no outbound network clients', async () => {
    const allFiles = await walkRelativeFiles(packRoot);
    expect(allFiles.length).toBeGreaterThanOrEqual(50);

    for (const rel of allFiles) {
      const fullPath = join(packRoot, rel);
      const text = await readFile(fullPath, 'utf8');
      expect(scanSecrets(text), `secret hit in ${rel}`).toEqual([]);

      if (rel.endsWith('/scripts/benchmark.py')) {
        // Ensure zero implicit outbound HTTP downloads in benchmark scripts
        expect(text, `network import in ${rel}`).not.toMatch(
          /^\s*(?:import|from)\s+(?:urllib|requests|httpx|aiohttp)\b/mu,
        );
        // Read-only AST syntax check via python3 (never writes __pycache__/*.pyc into repo)
        execFileSync(
          'python3',
          [
            '-B',
            '-c',
            'import ast, sys; ast.parse(open(sys.argv[1], encoding="utf-8").read(), filename=sys.argv[1])',
            fullPath,
          ],
          {
            stdio: 'pipe',
            env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
          },
        );
      }
    }
  });

  it('rejects negative fixtures: hardcoded secret, over-length description, and unbundled resource link', async () => {
    expect(scanSecrets('MP_API_KEY="abcdefgh1234567890"')).toContain(
      'hardcoded-api-key-assign',
    );
    expect(scanSecrets('token = ghp_1234567890abcdefghij123456')).toContain(
      'github-classic-token',
    );

    // Over-500 char description rejected by DSH/AllRice importer
    const overLongSkill = Buffer.from(
      `---\nname: bad-mat-skill\ndescription: "${'a'.repeat(501)}"\n---\n\n# Bad\n`,
      'utf8',
    );
    const badDescZip = await createFileArchive([
      { path: 'SKILL.md', bytes: overLongSkill },
    ]);
    const [badDesc] = await readPersonalSkillArchive(badDescZip);
    expect(badDesc?.issues).toContainEqual({
      code: 'invalid_definition',
      path: 'SKILL.md',
    });

    // Reference to missing bundled file rejected by importer
    const missingRefSkill = Buffer.from(
      '---\nname: missing-ref-skill\ndescription: "Valid short description"\n---\n\nRead references/nonexistent.md before running.\n',
      'utf8',
    );
    const missingRefZip = await createFileArchive([
      { path: 'SKILL.md', bytes: missingRefSkill },
    ]);
    const [missingRef] = await readPersonalSkillArchive(missingRefZip);
    expect(missingRef?.issues).toContainEqual({
      code: 'missing_resource',
      path: 'references/nonexistent.md',
    });
  });
});
