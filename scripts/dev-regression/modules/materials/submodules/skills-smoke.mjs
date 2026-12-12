import fs from 'node:fs';
import path from 'node:path';
import { readExpectedIdentityHeaders } from '../../../core/workbench-helpers.mjs';

export const EXPECTED_PHASE1_SKILL_NAMES = Object.freeze([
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
]);

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHECKSUM_PATTERN = /^sha256:[a-f0-9]{64}$/;

export function verifyMaterialsPhase1Manifest(repoRoot) {
  const manifestPath = path.join(
    repoRoot,
    'skills/industry/materials-phase1/pack-manifest.json',
  );
  if (!fs.existsSync(manifestPath)) {
    return {
      ok: false,
      errors: [`Missing pack-manifest.json at ${manifestPath}`],
      skills: [],
    };
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const skills = Array.isArray(manifest.skills) ? manifest.skills : [];
  const volumes = Array.isArray(manifest.vm?.readOnlyVolumes)
    ? manifest.vm.readOnlyVolumes
    : [];
  const declaredMounts = new Set(volumes.map((v) => v?.guestMount));
  const errors = [];

  if (skills.length !== EXPECTED_PHASE1_SKILL_NAMES.length) {
    errors.push(
      `Expected ${EXPECTED_PHASE1_SKILL_NAMES.length} phase-1 skills, got ${skills.length}`,
    );
  }
  const byName = new Map(skills.map((s) => [s.name, s]));
  for (const expectedName of EXPECTED_PHASE1_SKILL_NAMES) {
    const skill = byName.get(expectedName);
    if (!skill) {
      errors.push(
        `Missing phase-1 skill "${expectedName}" in pack-manifest.json`,
      );
      continue;
    }
    if (!UUID_PATTERN.test(String(skill.id ?? ''))) {
      errors.push(`${expectedName}: invalid UUID "${skill.id}"`);
    }
    if (!CHECKSUM_PATTERN.test(String(skill.sourceChecksum ?? ''))) {
      errors.push(`${expectedName}: invalid sourceChecksum`);
    }
    if (!CHECKSUM_PATTERN.test(String(skill.contentChecksum ?? ''))) {
      errors.push(`${expectedName}: invalid contentChecksum`);
    }
    const envMount = String(skill.requirements?.envMount ?? '');
    if (!envMount.startsWith('/opt/science/')) {
      errors.push(`${expectedName}: invalid envMount "${envMount}"`);
    } else if (!declaredMounts.has(envMount)) {
      errors.push(
        `${expectedName}: envMount "${envMount}" missing from vm.readOnlyVolumes`,
      );
    }
    const refdataMounts = Array.isArray(skill.requirements?.refdataMounts)
      ? skill.requirements.refdataMounts
      : [];
    if (refdataMounts.length === 0) {
      errors.push(`${expectedName}: missing requirements.refdataMounts`);
    }
    for (const refMount of refdataMounts) {
      if (
        !String(refMount).startsWith('/opt/refdata/') ||
        !declaredMounts.has(refMount)
      ) {
        errors.push(
          `${expectedName}: undeclared refdataMount "${refMount}" in vm.readOnlyVolumes`,
        );
      }
    }
    const skillDir = path.join(repoRoot, skill.directory ?? '');
    if (!fs.existsSync(path.join(skillDir, 'SKILL.md'))) {
      errors.push(`${expectedName}: missing ${skill.directory}/SKILL.md`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    packId: manifest.packId,
    version: manifest.version,
    skills: skills.map((s) => ({
      id: s.id,
      name: s.name,
      envMount: s.requirements?.envMount,
      deliverableType: s.deliverableType,
    })),
  };
}

export async function run(ctx) {
  await ctx.case('materials-phase1-ten-skills-manifest-parity', async (t) => {
    const result = verifyMaterialsPhase1Manifest(ctx.env.repoRoot);
    t.attachMetric('phase1SkillCount', result.skills.length);
    ctx.assert.ok(
      result.ok,
      `Materials phase-1 manifest check failed: ${result.errors[0] ?? ''}`,
      '10/10 phase-1 skills with valid UUID, envMount, refdataMounts, checksums, and SKILL.md',
      result.errors.join(' | '),
    );

    // If PR-1 industry-packs route is live, cross-check API catalog parity.
    const pr1 = await ctx.gates.check('materials-industry-pack', {
      cookie: ctx.sandbox.state.userA?.cookie,
    });
    if (pr1.available) {
      const workspaceId = ctx.sandbox.state.workspaceId;
      const identityHeaders = await readExpectedIdentityHeaders(ctx);
      const query = workspaceId
        ? `?workspaceId=${encodeURIComponent(workspaceId)}`
        : '';
      const mePacks = await ctx.sandbox.apiFetch(
        `/api/v1/me/industry-packs${query}`,
        { headers: identityHeaders },
      );
      ctx.assert.equal(
        mePacks.status,
        200,
        'GET /api/v1/me/industry-packs must return 200',
      );
      ctx.assert.ok(
        Array.isArray(mePacks.json?.packs),
        'GET /api/v1/me/industry-packs must return a packs[] array',
        '{ packs: [...] }',
        JSON.stringify(mePacks.json),
      );
      const sciencePack = mePacks.json.packs.find(
        (p) => p.packId === 'allrice.materials-science',
      );
      if (!sciencePack) {
        if (ctx.shared?.materialsPackEnabled) {
          ctx.assert.ok(
            false,
            '/api/v1/me/industry-packs missing allrice.materials-science even though pack is enabled on regression org',
            'packId=allrice.materials-science',
            JSON.stringify(mePacks.json.packs),
          );
        }
        t.skip(
          'Repo pack-manifest.json verified (10/10 skills), but allrice.materials-science is not enabled on regression org in standalone run; skipping live /api/v1/me/industry-packs catalog parity check instead of vacuous pass',
        );
      }
      ctx.assert.ok(
        Array.isArray(sciencePack.catalog?.skills),
        '/api/v1/me/industry-packs allrice.materials-science entry must expose catalog.skills[]',
        'Array of 10 phase-1 skills',
        JSON.stringify(sciencePack.catalog ?? null),
      );
      const apiSkillNames = new Set(
        sciencePack.catalog.skills.map((s) => s.name),
      );
      for (const expectedName of EXPECTED_PHASE1_SKILL_NAMES) {
        ctx.assert.ok(
          apiSkillNames.has(expectedName),
          `/api/v1/me/industry-packs catalog missing "${expectedName}"`,
          expectedName,
          JSON.stringify([...apiSkillNames]),
        );
      }
    }
    t.note(
      `10/10 phase-1 skills verified (${result.packId}@${result.version})`,
    );
  });

  await ctx.case('materials-phase1-arm64-guest-benchmark', async (t) => {
    const benchScript = path.join(
      ctx.env.repoRoot,
      'scripts/run-materials-phase1-arm64-benchmarks.sh',
    );
    ctx.assert.ok(
      fs.existsSync(benchScript),
      'ARM64 benchmark script must exist in repository',
      'scripts/run-materials-phase1-arm64-benchmarks.sh exists',
      'missing',
    );
    t.skip(
      'requires live ARM64 Guest with /opt/science + /opt/refdata mounts to execute benchmark.py',
    );
  });
}
