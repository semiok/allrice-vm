import { generateKeyPairSync } from 'node:crypto';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sealReleaseBundle, verifyReleaseBundle } from './release-bundle.ts';

async function withBundle(test: (paths: { root: string; privateKeyFile: string; publicKeyFile: string }) => Promise<void>) {
  const temporary = await mkdtemp(join(await realpath(tmpdir()), 'allrice-release-test-'));
  const root = join(temporary, 'bundle');
  const arch = Object.getOwnPropertyDescriptor(process, 'arch')!;
  Object.defineProperty(process, 'arch', { ...arch, value: 'arm64' });
  try {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const privateKeyFile = join(temporary, 'signing.pem');
    const publicKeyFile = join(temporary, 'trust.pem');
    await writeFile(privateKeyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    await writeFile(publicKeyFile, publicKey.export({ type: 'spki', format: 'pem' }));
    await mkdir(join(root, 'checksums'), { recursive: true });
    const fact = async (path: string, contents = 'test fixture', executable = false) => {
      const target = join(root, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, contents);
      if (executable) await chmod(target, 0o755);
    };
    for (const path of [
      'apps/web/server.mjs',
      'apps/web/.next/BUILD_ID',
      'apps/worker/dist/index.js',
      'apps/worker/dist/d-entry-account-web/artifact.json',
      'apps/worker/dsh/distribution.json',
      'packages/database/dist/migrate.js',
      'packages/database/dist/platform-content/sync-cli.js',
      'packages/database/dist/verify.js',
      'packages/database/dist/bootstrap-identity.js',
      'packages/database/dist/production-ops-db.js',
      'packages/database/migrations/0001_fixture.sql',
      'guest/oci/oci-layout',
      'guest/oci/index.json',
      'guest/volumes/empty-work.ext4',
      'guest/volumes/.mount-probe/' + 'd'.repeat(64) + '/volume.ext4',
      'guest/runtime/' + 'a'.repeat(64) + '/runtime.ext4',
      'guest/cache/' + 'b'.repeat(64) + '/manifest.json',
      'skills/catalog.json',
      process.platform === 'darwin' ? 'native/lib/libkrunfw.5.dylib' : 'native/lib/libkrunfw.so',
    ]) await fact(path);
    for (const path of [
      'native/node/bin/node', 'native/bin/msb', 'native/bin/agentd',
      'browsers/chromium-10/' + (process.platform === 'darwin' ? 'Google Chrome for Testing' : 'chrome'),
      'browsers/chromium_headless_shell-10/chrome-headless-shell',
    ]) await fact(path, 'test fixture', true);
    await fact('apps/worker/package.json', '{}');
    await fact('node_modules/playwright-core/package.json', '{"name":"playwright-core"}');
    await fact('node_modules/playwright-core/browsers.json', JSON.stringify({
      browsers: [{ name: 'chromium', revision: '10' }, { name: 'chromium-headless-shell', revision: '10' }],
    }));
    await test({ root, privateKeyFile, publicKeyFile });
  } finally {
    Object.defineProperty(process, 'arch', arch);
    await rm(temporary, { recursive: true, force: true });
  }
}

describe.skipIf(!['darwin', 'linux'].includes(process.platform))('offline release seal', () => {
  const source = { sourceSha: 'a'.repeat(40), sourceTree: 'b'.repeat(40) };

  it('authenticates the same compiled tree without git and rejects changed or added output', async () => {
    await withBundle(async ({ root, privateKeyFile, publicKeyFile }) => {
      const published = await sealReleaseBundle({ ...source, root, privateKeyFile });
      const original = await verifyReleaseBundle({ root, publicKeyFile });
      expect(original.manifestDigest).toBe(published.manifestDigest);
      expect(original.manifest).toMatchObject({ ...source, version: 2 });
      await writeFile(join(root, 'apps/web/server.mjs'), 'replacement');
      await expect(verifyReleaseBundle({ root, publicKeyFile })).rejects.toThrow('RELEASE_BUNDLE_INVENTORY');
      await writeFile(join(root, 'apps/web/server.mjs'), 'test fixture');
      await writeFile(join(root, 'apps/web/extra.mjs'), 'unlisted');
      await expect(verifyReleaseBundle({ root, publicKeyFile })).rejects.toThrow('RELEASE_BUNDLE_INVENTORY');
    });
  });

  it('rejects a symlink out of the detached runtime dependency tree', async () => {
    await withBundle(async ({ root, privateKeyFile }) => {
      await symlink('../../outside.js', join(root, 'node_modules', 'alias'));
      await expect(sealReleaseBundle({ ...source, root, privateKeyFile })).rejects.toThrow('RELEASE_BUNDLE_LINK');
    });
  });
});
