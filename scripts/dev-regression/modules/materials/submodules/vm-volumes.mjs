import fs from 'node:fs';
import path from 'node:path';

export const EXPECTED_M1_IMAGE_COUNT = 26;
export const EXPECTED_M1_MIN_MANIFEST_COUNT = 1180;
export const EXPECTED_ENV_MOUNT_ROOT = '/opt/science';
export const EXPECTED_DATA_MOUNT_ROOT = '/opt/refdata';
export const EXPECTED_MAX_LAUNCH_MEMORY_MIB = 16 * 1024;
const SHA256_HEX = /^[a-f0-9]{64}$/;

/** Exact 16 M1 sealed volume artifactId -> .ext4 image filename mapping (matching packages/contracts/src/science-pack.ts). */
export const SEALED_VOLUME_IMAGE_NAMES = Object.freeze({
  'materials-crystal': 'materials-env-test-crystal-20261130.ext4',
  'materials-phase1-native':
    'materials-env-test-phase1-native-verified-arm64-20261201.ext4',
  'materials-characterization-env':
    'materials-env-test-characterization-arm64-20261130.ext4',
  'materials-phase-equilibrium': 'materials-env-test-phase-arm64-20261130.ext4',
  'materials-cod-query': 'materials-env-test-cod-query-20261130.ext4',
  'materials-mattersim':
    'materials-env-test-mattersim-v122-arm64-20261201.ext4',
  'materials-reference': 'materials-data-test-reference-20261130.ext4',
  'materials-cod': 'materials-data-cod-2026-07-06-7d0b1c92.ext4',
  'materials-phase1-models':
    'materials-data-phase1-open-potentials-20261201.ext4',
  'materials-tdb': 'materials-data-tdb-alzn-sgte-2025.ext4',
  'materials-oqmd': 'materials-data-oqmd-1.8-2026-02.ext4',
  'materials-alexandria': 'materials-data-alexandria-pbe-3d-2025-07-02.ext4',
  'materials-powder-xrd': 'materials-data-mineral-xrd-zenodo-20032690.ext4',
  'materials-raman-sers': 'materials-data-sers-interlab-zenodo-3572359.ext4',
  'materials-eis-example': 'materials-data-test-eis-example-impedance-171.ext4',
  'materials-characterization':
    'materials-data-test-characterization-reference-20261130.ext4',
});

/**
 * Pure, deterministic verifier for M1 local science-packs directory
 * (/Users/snow/allrice40-dev/science-packs) and pack-manifest.json mount policy.
 * - Verifies M5-COPY-MANIFEST.json count/images/bytes/sha256
 * - Verifies every .ext4 image exists under images/ with exact byte size
 * - Verifies manifests/ total count and per-image <name>.json digest + kind (env|data)
 * - Verifies optional M1-E2FSCK.json consistency
 * - Verifies env -> /opt/science (executable, NO noexec) vs data -> /opt/refdata (noexec)
 */
export function verifyLocalSciencePacks(packsDir, options = {}) {
  const expectedImageCount =
    options.expectedImageCount ?? EXPECTED_M1_IMAGE_COUNT;
  const minManifestCount =
    options.minManifestCount ?? EXPECTED_M1_MIN_MANIFEST_COUNT;
  const errors = [];
  const warnings = [];

  if (!packsDir || !fs.existsSync(packsDir)) {
    return {
      ok: false,
      present: false,
      packsDir,
      errors: [
        `Local science-packs directory not found (fail-closed): ${packsDir}`,
      ],
      warnings,
      summary: null,
    };
  }

  const copyManifestPath = path.join(packsDir, 'M5-COPY-MANIFEST.json');
  const imagesDir = path.join(packsDir, 'images');
  const manifestsDir = path.join(packsDir, 'manifests');
  const fsckPath = path.join(packsDir, 'M1-E2FSCK.json');

  if (!fs.existsSync(copyManifestPath)) {
    errors.push(`Missing M5-COPY-MANIFEST.json in ${packsDir}`);
  }
  if (!fs.existsSync(imagesDir)) {
    errors.push(`Missing images/ directory in ${packsDir}`);
  }
  if (!fs.existsSync(manifestsDir)) {
    errors.push(`Missing manifests/ directory in ${packsDir}`);
  }
  if (errors.length > 0) {
    return {
      ok: false,
      present: true,
      packsDir,
      errors,
      warnings,
      summary: null,
    };
  }

  let copyManifest;
  try {
    copyManifest = JSON.parse(fs.readFileSync(copyManifestPath, 'utf8'));
  } catch (error) {
    return {
      ok: false,
      present: true,
      packsDir,
      errors: [`Invalid JSON in M5-COPY-MANIFEST.json: ${error.message}`],
      warnings,
      summary: null,
    };
  }

  const images = Array.isArray(copyManifest.images) ? copyManifest.images : [];
  if (copyManifest.count !== images.length) {
    errors.push(
      `M5-COPY-MANIFEST.json count (${copyManifest.count}) !== images.length (${images.length})`,
    );
  }
  if (expectedImageCount !== null && images.length !== expectedImageCount) {
    errors.push(
      `Expected ${expectedImageCount} .ext4 images in M5-COPY-MANIFEST.json, found ${images.length}`,
    );
  }

  const manifestEntries = fs
    .readdirSync(manifestsDir)
    .filter((name) => !name.startsWith('.'));
  if (manifestEntries.length < minManifestCount) {
    errors.push(
      `Expected >= ${minManifestCount} files in manifests/, found ${manifestEntries.length}`,
    );
  }

  let totalBytes = 0;
  let envCount = 0;
  let dataCount = 0;

  for (const img of images) {
    if (!img?.name || !String(img.name).endsWith('.ext4')) {
      errors.push(`Invalid image name in M5-COPY-MANIFEST.json: ${img?.name}`);
      continue;
    }
    if (!SHA256_HEX.test(String(img.sha256 ?? ''))) {
      errors.push(`${img.name}: invalid sha256 "${img.sha256}"`);
    }
    const imgPath = path.join(imagesDir, img.name);
    if (!fs.existsSync(imgPath)) {
      errors.push(`Missing .ext4 image file: images/${img.name}`);
    } else {
      const stat = fs.statSync(imgPath);
      totalBytes += stat.size;
      if (stat.size !== img.bytes) {
        errors.push(
          `${img.name}: byte size mismatch (manifest=${img.bytes}, actual=${stat.size})`,
        );
      }
    }

    const perImageManifestPath = path.join(manifestsDir, `${img.name}.json`);
    if (!fs.existsSync(perImageManifestPath)) {
      errors.push(`Missing per-image manifest: manifests/${img.name}.json`);
    } else {
      let mf;
      try {
        mf = JSON.parse(fs.readFileSync(perImageManifestPath, 'utf8'));
      } catch (error) {
        errors.push(
          `Invalid JSON in manifests/${img.name}.json: ${error.message}`,
        );
        continue;
      }
      if (mf.sha256 !== img.sha256) {
        errors.push(
          `${img.name}: manifest sha256 mismatch (copy=${img.sha256}, manifest=${mf.sha256})`,
        );
      }
      if (mf.bytes !== img.bytes) {
        errors.push(
          `${img.name}: manifest bytes mismatch (copy=${img.bytes}, manifest=${mf.bytes})`,
        );
      }
      if (mf.kind === 'env') {
        envCount += 1;
      } else if (mf.kind === 'data') {
        dataCount += 1;
      } else {
        errors.push(
          `${img.name}: invalid kind "${mf.kind}" (expected "env" or "data")`,
        );
      }
    }
  }

  // Cross-check optional M1-E2FSCK.json if present.
  let fsckVerified = false;
  if (fs.existsSync(fsckPath)) {
    try {
      const fsck = JSON.parse(fs.readFileSync(fsckPath, 'utf8'));
      const rows = Array.isArray(fsck.rows) ? fsck.rows : [];
      if (fsck.count !== images.length || rows.length !== images.length) {
        errors.push(
          `M1-E2FSCK.json count (${fsck.count}/${rows.length}) does not match ${images.length}`,
        );
      }
      for (const row of rows) {
        if (row.size_match_m5 !== true) {
          errors.push(`M1-E2FSCK.json size_match_m5 !== true for ${row.name}`);
        }
      }
      fsckVerified = true;
    } catch (error) {
      errors.push(`Invalid M1-E2FSCK.json: ${error.message}`);
    }
  } else {
    warnings.push(
      'M1-E2FSCK.json not present (skipped size_match_m5 cross-check)',
    );
  }

  // Verify readOnlyVolumes role, mount mode policy, and sealed artifact image coverage from pack-manifest.json.
  let policyChecked = 0;
  let sealedArtifactsVerified = 0;
  const pendingArtifacts = [];
  const presentImageNames = new Set(
    images.map((img) => img?.name).filter((name) => typeof name === 'string'),
  );
  if (options.packManifestPath) {
    if (!fs.existsSync(options.packManifestPath)) {
      errors.push(`Pack manifest not found: ${options.packManifestPath}`);
    } else {
      const packManifest = JSON.parse(
        fs.readFileSync(options.packManifestPath, 'utf8'),
      );
      const volumes = packManifest?.vm?.readOnlyVolumes ?? [];
      const seenArtifactIds = new Set();
      const seenGuestMounts = new Set();
      for (const vol of volumes) {
        policyChecked += 1;
        if (vol.artifactId) {
          if (seenArtifactIds.has(vol.artifactId)) {
            errors.push(
              `Duplicate readOnlyVolume artifactId "${vol.artifactId}"`,
            );
          }
          seenArtifactIds.add(vol.artifactId);
        }
        if (vol.guestMount) {
          if (seenGuestMounts.has(vol.guestMount)) {
            errors.push(
              `Duplicate readOnlyVolume guestMount "${vol.guestMount}"`,
            );
          }
          seenGuestMounts.add(vol.guestMount);
        }
        const modeFlags = String(vol.mode ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (vol.role === 'env') {
          if (
            !String(vol.guestMount ?? '').startsWith(
              `${EXPECTED_ENV_MOUNT_ROOT}/`,
            )
          ) {
            errors.push(
              `env volume "${vol.artifactId}" must mount under ${EXPECTED_ENV_MOUNT_ROOT}/, got ${vol.guestMount}`,
            );
          }
          if (modeFlags.includes('noexec')) {
            errors.push(
              `env volume "${vol.artifactId}" must be executable (must NOT carry noexec)`,
            );
          }
          if (
            !modeFlags.includes('ro') ||
            !modeFlags.includes('nosuid') ||
            !modeFlags.includes('nodev')
          ) {
            errors.push(
              `env volume "${vol.artifactId}" missing ro,nosuid,nodev flags (${vol.mode})`,
            );
          }
        } else if (vol.role === 'data') {
          if (
            !String(vol.guestMount ?? '').startsWith(
              `${EXPECTED_DATA_MOUNT_ROOT}/`,
            )
          ) {
            errors.push(
              `data volume "${vol.artifactId}" must mount under ${EXPECTED_DATA_MOUNT_ROOT}/, got ${vol.guestMount}`,
            );
          }
          if (!modeFlags.includes('noexec')) {
            errors.push(
              `data volume "${vol.artifactId}" MUST carry noexec (${vol.mode})`,
            );
          }
          if (
            !modeFlags.includes('ro') ||
            !modeFlags.includes('nosuid') ||
            !modeFlags.includes('nodev')
          ) {
            errors.push(
              `data volume "${vol.artifactId}" missing ro,nosuid,nodev flags (${vol.mode})`,
            );
          }
        } else {
          errors.push(
            `Unknown readOnlyVolume role "${vol.role}" on ${vol.artifactId}`,
          );
        }

        if (vol.status === 'pending') {
          pendingArtifacts.push(vol.artifactId);
          warnings.push(
            `Pending transfer volume "${vol.artifactId}" (${vol.guestMount}) awaiting sealed .ext4 disk`,
          );
        } else {
          const expectedImage = SEALED_VOLUME_IMAGE_NAMES[vol.artifactId];
          if (!expectedImage) {
            errors.push(
              `Sealed readOnlyVolume "${vol.artifactId}" has no mapped .ext4 image in SEALED_VOLUME_IMAGE_NAMES`,
            );
          } else if (!presentImageNames.has(expectedImage)) {
            errors.push(
              `Sealed readOnlyVolume "${vol.artifactId}" requires missing .ext4 image "${expectedImage}" in M5-COPY-MANIFEST.json`,
            );
          } else {
            sealedArtifactsVerified += 1;
          }
        }
      }
      if (
        packManifest?.vm?.heavyMemoryMiB &&
        packManifest.vm.heavyMemoryMiB > EXPECTED_MAX_LAUNCH_MEMORY_MIB
      ) {
        errors.push(
          `heavyMemoryMiB (${packManifest.vm.heavyMemoryMiB}) exceeds PERSON_VM_LAUNCH_MEMORY_MAX_MIB (${EXPECTED_MAX_LAUNCH_MEMORY_MIB})`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    present: true,
    packsDir,
    errors,
    warnings,
    summary: {
      imageCount: images.length,
      envCount,
      dataCount,
      manifestCount: manifestEntries.length,
      totalGiB: Number((totalBytes / 1024 ** 3).toFixed(2)),
      fsckVerified,
      policyChecked,
      sealedArtifactsVerified,
      pendingArtifacts,
    },
  };
}

export async function run(ctx) {
  if (ctx.isSetupOnly) return;

  await ctx.case('science-packs-local-manifest-and-role-policy', async (t) => {
    const packManifestPath = path.join(
      ctx.env.repoRoot,
      'skills/industry/materials-phase1/pack-manifest.json',
    );
    const report = verifyLocalSciencePacks(ctx.env.sciencePacksDir, {
      packManifestPath,
    });
    t.attachMetric(
      'sciencePacks',
      report.summary ?? { present: report.present },
    );
    ctx.assert.ok(
      report.ok,
      `Local science-packs verification failed (${report.errors.length} error(s)): ${report.errors[0] ?? ''}`,
      '26 .ext4 images + >=1180 manifests + M5-COPY-MANIFEST parity + env(/opt/science exec)/data(/opt/refdata noexec)',
      report.errors.join(' | '),
    );
    t.note(
      `${report.summary.imageCount} .ext4 (${report.summary.totalGiB} GiB, env=${report.summary.envCount}, data=${report.summary.dataCount}), ${report.summary.manifestCount} manifests, ${report.summary.policyChecked} mount policies verified`,
    );
  });

  await ctx.case('science-vm-guest-mountinfo-and-noexec-probe', async (t) => {
    const pr1 = await ctx.gates.check('materials-industry-pack', {
      cookie: ctx.sandbox.state.userA?.cookie,
    });
    if (!pr1.available) {
      t.skip(pr1.reason, { gated: true, gateName: 'materials-industry-pack' });
    }
    t.skip(
      'requires live 8/16 GiB ARM64 Guest mountinfo exec probe (run via full guest acceptance harness)',
    );
  });
}
