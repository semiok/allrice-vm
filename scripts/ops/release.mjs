#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  InstallationConfigurationSchema,
  sealMaterialsScienceMedia,
  sealBackupReceipt,
  restoreHostLayout,
  readRestoreArtifactProof,
  authorizeBackupRestore,
  sealDisasterRestoreGrant,
  verifyBackupReceipt,
  sealReleaseBundle,
  sealReleaseInstallation,
  verifyReleaseBundle,
  verifyMaterialsScienceMedia,
  readInstalledRelease,
} from '../../packages/database/dist/release-bundle.js';
import { stageDshProfileAssets } from '../dev-release/stage-dsh-profile-assets.mjs';

const checkout = fileURLToPath(new URL('../../', import.meta.url));
const load = async (path) => JSON.parse(await readFile(path, 'utf8'));

function git(args) {
  return execFileSync('git', ['-C', checkout, ...args], {
    encoding: 'utf8',
  }).trim();
}

async function manufacture(output, assets, privateKey, optionalMediaDigest) {
  if (git(['status', '--porcelain', '--untracked-files=normal']))
    throw Error('RELEASE_REQUIRES_CLEAN_BUILD_CHECKOUT');
  const sourceSha = git(['rev-parse', 'HEAD']);
  const sourceTree = git(['rev-parse', 'HEAD^{tree}']);
  const root = resolve(output);
  const assetRoot = await realpath(assets);
  if (
    !isAbsolute(output) ||
    !root ||
    [checkout, assetRoot].some((path) => resolve(path) === root)
  )
    throw Error('RELEASE_STAGING_DIRECTORY_REQUIRED');
  await mkdir(root, { mode: 0o700 });
  await mkdir(join(root, 'checksums'));
  async function stage(source, path) {
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await cp(source, target, {
      recursive: true,
      verbatimSymlinks: true,
      force: false,
      errorOnExist: true,
      filter: (entry) =>
        !relative(source, entry)
          .split('/')
          .some((part) =>
            ['.git', '.env', '.env.local', '.cache', '.ignored'].includes(part),
          ),
    });
  }
  const stageCheckout = (path) => stage(join(checkout, path), path);
  for (const path of [
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'patches',
    'skills',
    'node_modules',
    'apps/worker/package.json',
    'apps/worker/dist',
    'apps/worker/dsh',
    'apps/worker/node_modules',
    'apps/web/package.json',
    'apps/web/node_modules',
    'apps/web/server.mjs',
    'apps/web/server',
    'apps/web/next.config.mjs',
    'apps/web/public',
    'apps/web/dsh-client-source-entries.mjs',
    'scripts/dev-release/stage-dsh-profile-assets.mjs',
    'packages/database/migrations',
  ])
    await stageCheckout(path);
  for (const entry of await readdir(join(checkout, 'apps/web/.next'), {
    withFileTypes: true,
  })) {
    if (
      entry.isFile() ||
      ['server', 'static', 'node_modules'].includes(entry.name)
    )
      await stageCheckout('apps/web/.next/' + entry.name);
  }
  for (const pkg of await readdir(join(checkout, 'packages'), {
    withFileTypes: true,
  })) {
    if (!pkg.isDirectory()) continue;
    for (const part of ['package.json', 'dist', 'node_modules', 'guest']) {
      const path = join('packages', pkg.name, part);
      const info = await lstat(join(checkout, path)).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (info) await stageCheckout(path);
    }
  }
  for (const path of [
    'native',
    'guest',
    'browsers',
    'system',
    'THIRD_PARTY_NOTICES.md',
    'sbom.json',
  ])
    await stage(join(assetRoot, path), path);
  for (const entry of await readdir(join(checkout, 'scripts/ops'), {
    withFileTypes: true,
  }))
    if (entry.isFile() && !/\.test\./.test(entry.name))
      await stageCheckout('scripts/ops/' + entry.name);
  await stageCheckout('scripts/m1/person-vm-drain');
  await stageDshProfileAssets(root, sourceSha, true);
  execFileSync(
    join(root, 'native/node/bin/node'),
    [join(root, 'scripts/ops/seal-native-artifact.mjs'), sourceSha, sourceTree],
    { cwd: root, timeout: 300_000 },
  );
  return sealReleaseBundle({
    root,
    sourceSha,
    sourceTree,
    privateKeyFile: privateKey,
    materialsScienceMediaDigest: optionalMediaDigest,
  });
}

const [action, ...args] = process.argv.slice(2);
let result;
switch (action) {
  case 'manufacture':
    result = await manufacture(...args);
    break;
  case 'seal-backup':
    result = await sealBackupReceipt(...args);
    break;
  case 'verify-backup':
    result = await verifyBackupReceipt(...args);
    break;
  case 'authorize-restore':
    result = await authorizeBackupRestore(...args);
    break;
  case 'seal-disaster-restore':
    result = await sealDisasterRestoreGrant(...args);
    break;
  case 'seal-media':
    result = { digest: await sealMaterialsScienceMedia(...args) };
    break;
  case 'verify-media':
    result = await verifyMaterialsScienceMedia(...args);
    break;
  case 'verify': {
    const [root, publicKeyFile] = args;
    const { manifest, manifestDigest } = await verifyReleaseBundle({
      root,
      publicKeyFile,
    });
    result = { manifest, manifestDigest };
    break;
  }
  case 'seal-installation': {
    const [root, publicKeyFile, directory, configPath, privateKeyFile] = args;
    const bundle = await verifyReleaseBundle({ root, publicKeyFile });
    const configuration = InstallationConfigurationSchema.parse(
      await load(configPath),
    );
    result = {
      digest: await sealReleaseInstallation({
        bundle,
        directory,
        configuration,
        privateKeyFile,
      }),
    };
    break;
  }
  case 'verify-installation': {
    const verified = await readInstalledRelease(args[0]);
    result = {
      installation: verified.installation,
      manifest: verified.manifest,
      manifestDigest: verified.manifestDigest,
      diskRoot: verified.configuration.disk?.root,
      keyRoot: verified.configuration.disk?.keyRoot,
      capacityGiB: verified.configuration.disk?.capacityGiB,
      layout: {
        ...restoreHostLayout(verified.configuration),
        artifactProof: await readRestoreArtifactProof(verified.configuration),
      },
    };
    break;
  }
  default:
    throw Error('UNKNOWN_RELEASE_ACTION');
}
process.stdout.write(JSON.stringify(result) + '\n');
