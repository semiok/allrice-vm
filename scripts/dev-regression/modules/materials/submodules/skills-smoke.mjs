import fs from 'node:fs';
import path from 'node:path';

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
    if (
      !String(skill.requirements?.envMount ?? '').startsWith('/opt/science/')
    ) {
      errors.push(
        `${expectedName}: invalid envMount "${skill.requirements?.envMount}"`,
      );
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
      '10/10 phase-1 skills with valid UUID, envMount, and SKILL.md',
      result.errors.join(' | '),
    );

    // If PR-1 industry-packs route is live, cross-check API catalog parity.
    const pr1 = await ctx.gates.check('materials-industry-pack', {
      cookie: ctx.sandbox.state.userA?.cookie,
    });
    if (pr1.available) {
      const mePacks = await ctx.sandbox.apiFetch('/api/v1/me/industry-packs');
      ctx.assert.equal(
        mePacks.status,
        200,
        'GET /api/v1/me/industry-packs must return 200',
      );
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
