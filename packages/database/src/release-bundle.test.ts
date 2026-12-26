import { generateKeyPairSync, randomUUID } from 'node:crypto';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  authorizeBackupRestore,
  InstallationConfigurationSchema,
  sealDisasterRestoreGrant,
  readInstalledRelease,
  readRestoreArtifactProof,
  releaseDigest,
  sealBackupReceipt,
  sealReleaseBundle,
  sealReleaseInstallation,
  verifyReleaseBundle,
  verifyBackupReceipt,
} from './release-bundle.ts';

const source = { sourceSha: 'a'.repeat(40), sourceTree: 'b'.repeat(40) };

async function withBundle(
  test: (paths: {
    root: string;
    privateKeyFile: string;
    publicKeyFile: string;
  }) => Promise<void>,
) {
  const temporary = await mkdtemp(
    join(await realpath(tmpdir()), 'allrice-release-test-'),
  );
  const root = join(temporary, 'releases', 'bundle');
  const arch = Object.getOwnPropertyDescriptor(process, 'arch')!;
  Object.defineProperty(process, 'arch', { ...arch, value: 'arm64' });
  try {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const privateKeyFile = join(temporary, 'signing.pem');
    const publicKeyFile = join(temporary, 'trust.pem');
    await writeFile(
      privateKeyFile,
      privateKey.export({ type: 'pkcs8', format: 'pem' }),
      { mode: 0o600 },
    );
    await writeFile(
      publicKeyFile,
      publicKey.export({ type: 'spki', format: 'pem' }),
    );
    await mkdir(join(root, 'checksums'), { recursive: true });
    const fact = async (
      path: string,
      contents = 'test fixture',
      executable = false,
    ) => {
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
      'guest/volumes/.mount-probe/' +
        releaseDigest('test fixture').slice(7) +
        '/volume.ext4',
      'guest/runtime/' + 'a'.repeat(64) + '/runtime.ext4',
      'guest/cache/' +
        releaseDigest('test fixture').slice(7) +
        '/manifest.json',
      'skills/catalog.json',
      process.platform === 'darwin'
        ? 'native/lib/libkrunfw.5.dylib'
        : 'native/lib/libkrunfw.so',
    ])
      await fact(path);
    for (const path of [
      'native/node/bin/node',
      'native/bin/msb',
      'native/bin/agentd',
      'browsers/chromium-10/' +
        (process.platform === 'darwin'
          ? 'Google Chrome for Testing'
          : 'chrome'),
      'browsers/chromium_headless_shell-10/chrome-headless-shell',
    ])
      await fact(path, 'test fixture', true);
    await fact('apps/worker/package.json', '{}');
    const content = { schemaVersion: 2 };
    await fact(
      '.local/dsh-native-artifact.json',
      JSON.stringify({
        content,
        artifactId: releaseDigest(JSON.stringify(content)),
        source: { sha: source.sourceSha, tree: source.sourceTree },
      }),
    );
    await fact(
      'node_modules/playwright-core/package.json',
      '{"name":"playwright-core"}',
    );
    await fact(
      'node_modules/playwright-core/browsers.json',
      JSON.stringify({
        browsers: [
          { name: 'chromium', revision: '10' },
          { name: 'chromium-headless-shell', revision: '10' },
        ],
      }),
    );
    await test({ root, privateKeyFile, publicKeyFile });
  } finally {
    Object.defineProperty(process, 'arch', arch);
    await rm(temporary, { recursive: true, force: true });
  }
}

describe.skipIf(!['darwin', 'linux'].includes(process.platform))(
  'offline release seal',
  () => {
    it('authenticates the same compiled tree without git and rejects changed or added output', async () => {
      await withBundle(async ({ root, privateKeyFile, publicKeyFile }) => {
        const published = await sealReleaseBundle({
          ...source,
          root,
          privateKeyFile,
        });
        const original = await verifyReleaseBundle({ root, publicKeyFile });
        expect(original.manifestDigest).toBe(published.manifestDigest);
        expect(original.manifest).toMatchObject({ ...source, version: 2 });
        await writeFile(join(root, 'apps/web/server.mjs'), 'replacement');
        await expect(
          verifyReleaseBundle({ root, publicKeyFile }),
        ).rejects.toThrow('RELEASE_BUNDLE_INVENTORY');
        await writeFile(join(root, 'apps/web/server.mjs'), 'test fixture');
        await writeFile(join(root, 'apps/web/extra.mjs'), 'unlisted');
        await expect(
          verifyReleaseBundle({ root, publicKeyFile }),
        ).rejects.toThrow('RELEASE_BUNDLE_INVENTORY');
      });
    });

    it('rejects a symlink out of the detached runtime dependency tree', async () => {
      await withBundle(async ({ root, privateKeyFile }) => {
        await symlink('../../outside.js', join(root, 'node_modules', 'alias'));
        await expect(
          sealReleaseBundle({ ...source, root, privateKeyFile }),
        ).rejects.toThrow('RELEASE_BUNDLE_LINK');
      });
    });

    it('verifies the signed installation and detects changes to the retained guest cache', async () => {
      await withBundle(async ({ root, privateKeyFile, publicKeyFile }) => {
        await sealReleaseBundle({ ...source, root, privateKeyFile });
        const bundle = await verifyReleaseBundle({ root, publicKeyFile });
        const installationDirectory = join(dirname(dirname(root)), 'instance');
        const retained = join(
          dirname(installationDirectory),
          'guest-artifacts',
          bundle.manifest.guestManifestDigest.slice(7),
        );
        await mkdir(installationDirectory);
        await mkdir(dirname(retained));
        await cp(join(root, 'guest'), retained, { recursive: true });
        const origin = 'https://allrice.example';
        const fw =
          process.platform === 'darwin'
            ? 'native/lib/libkrunfw.5.dylib'
            : 'native/lib/libkrunfw.so';
        const binary = 'native/bin/msb';
        const agentd = 'native/bin/agentd';
        const manifestSha256 = releaseDigest('test fixture').slice(7);
        await writeFile(
          join(installationDirectory, 'person-vm-host.json'),
          JSON.stringify({
            employeePortSlots: 4,
            disk: {
              platform:
                process.platform === 'darwin' ? 'macos' : 'linux-luks-xfs',
            },
            lifecycle: { hostVmBudgetMiB: 6144 },
            web: { publicOrigin: origin },
            native: {
              binary: join(root, binary),
              libkrunfw: join(root, fw),
              agentd: join(root, agentd),
              artifactChecksums: {
                binary: bundle.files.get(binary)?.checksum,
                libkrunfw: bundle.files.get(fw)?.checksum,
                agentd: bundle.files.get(agentd)?.checksum,
              },
              publicImageCache: {
                directory: join(retained, 'cache', manifestSha256),
                manifestSha256,
              },
              accountLaunch: {
                artifactRoot: join(retained, 'volumes'),
                probeSha256: manifestSha256,
                workTemplate: {
                  path: join(retained, 'volumes/empty-work.ext4'),
                  sha256: manifestSha256,
                },
              },
            },
          }),
        );
        await sealReleaseInstallation({
          bundle,
          directory: installationDirectory,
          privateKeyFile,
          configuration: {
            version: 2,
            installationId: '54be44c7-c115-4011-8e8c-23bf15d85e52',
            profile: 'onprem',
            hostPlatform: bundle.manifest.target,
            portal: { mode: 'single', origin },
            hostVmBudgetMiB: 6144,
            capabilities: [],
            administratorEmails: ['admin@allrice.example'],
          },
        });
        const env = {
          ALLRICE_DEPLOYMENT_PROFILE: 'onprem',
          ALLRICE_PORTAL_MODE: 'single',
          ALLRICE_PUBLIC_URL: origin,
          ALLRICE_PLATFORM_ADMIN_EMAILS: 'admin@allrice.example',
          ALLRICE_RELEASE_PUBLIC_KEY_FILE: publicKeyFile,
          ALLRICE_INSTALLATION_PUBLIC_KEY_FILE: publicKeyFile,
          ALLRICE_INSTALLATION_DIRECTORY: installationDirectory,
        };
        expect(
          (await readInstalledRelease(root, env)).installation.portal,
        ).toEqual({ mode: 'single', origin });
        await writeFile(
          join(retained, 'oci/index.json'),
          'modified outside the bundle',
        );
        await expect(readInstalledRelease(root, env)).rejects.toThrow(
          'RELEASE_BUNDLE_GUEST_DIGEST',
        );
      });
    });

    it('requires a single signed destination for a retired source', async () => {
      await withBundle(async ({ root, privateKeyFile, publicKeyFile }) => {
        await writeFile(join(root, 'data.age'), 'sealed test data');
        await writeFile(join(root, 'keys.age'), 'sealed test keys');
        const snapshot = {
          version: 2,
          kind: 'allrice-backup',
          sourceRetired: true,
          operationId: '54be44c7-c115-4011-8e8c-23bf15d85e52',
          installationId: 'b2073b4b-414d-45d9-ae38-633bac7432bd',
          releaseDigest: releaseDigest('release'),
          host: process.platform + '-arm64',
          workerUid: 501,
          runtimeGid: 501,
          createdAt: new Date().toISOString(),
          payload: releaseDigest('sealed test data'),
          keys: releaseDigest('sealed test keys'),
          wake: { count: 0, digest: releaseDigest('[]') },
        };
        const path = join(root, 'snapshot.json');
        await writeFile(path, JSON.stringify(snapshot));
        await expect(sealBackupReceipt(root, privateKeyFile)).rejects.toThrow();
        const restoreTarget = {
          installationId: '3c954b7b-0214-40c3-8383-447dbe71b3be',
          hostIdentity: releaseDigest('target host'),
          instanceKey: releaseDigest('target key'),
        };
        const unsigned = JSON.stringify({ ...snapshot, restoreTarget });
        await writeFile(path, unsigned);
        await expect(sealBackupReceipt(root, privateKeyFile)).rejects.toThrow(
          'RELEASE_BUNDLE_RETIREMENT_REQUIRED',
        );
        const retired = join(dirname(root), 'retired.json');
        await writeFile(
          retired,
          JSON.stringify({
            operationId: snapshot.operationId,
            manifestDigest: snapshot.releaseDigest,
            snapshotDigest: releaseDigest(unsigned),
            restoreTarget,
            staging: root,
          }),
          { mode: 0o600 },
        );
        await sealBackupReceipt(root, privateKeyFile, retired);
        await writeFile(join(root, 'backup.sig'), 'partial signature');
        await sealBackupReceipt(root, privateKeyFile, retired);
        expect(await verifyBackupReceipt(root, publicKeyFile)).toMatchObject({
          restoreTarget,
        });
        await writeFile(
          join(root, 'backup.json'),
          JSON.stringify({
            ...snapshot,
            restoreTarget: {
              ...restoreTarget,
              hostIdentity: releaseDigest('another host'),
            },
          }),
        );
        await expect(verifyBackupReceipt(root, publicKeyFile)).rejects.toThrow(
          'RELEASE_BUNDLE_SIGNATURE',
        );
      });
    });
  },
);

it('accepts an ordinary backup only with independent signed source fencing and exact snapshot custody', async () => {
  await withBundle(async ({ root, privateKeyFile, publicKeyFile }) => {
    const layout = {
      diskRoot: '/source/disks',
      descriptorPath: '/source/descriptor',
      dshDirectory: '/source/dsh',
      controlsHost: '/source/controls',
      artifactRoot: '/source/volumes',
      industryRoot: '/source/media',
      runtimeDisk: {
        diskPath: '/source/runtime.ext4',
        candidatePath: '/source/candidate.json',
      },
    };
    const snapshot = {
      version: 2,
      kind: 'allrice-backup',
      sourceRetired: false,
      layout,
      operationId: randomUUID(),
      installationId: randomUUID(),
      releaseDigest: releaseDigest('release'),
      host: process.platform + '-arm64',
      workerUid: 501,
      runtimeGid: 501,
      createdAt: new Date().toISOString(),
      payload: releaseDigest('data'),
      keys: releaseDigest('keys'),
      wake: { count: 1, digest: releaseDigest('wake audit') },
    };
    await writeFile(join(root, 'snapshot.json'), JSON.stringify(snapshot));
    await writeFile(join(root, 'data.age'), 'data');
    await writeFile(join(root, 'keys.age'), 'keys');
    await sealBackupReceipt(root, privateKeyFile);
    await expect(authorizeBackupRestore(root, publicKeyFile)).rejects.toThrow(
      'DISASTER_RESTORE_AUTHORITY_REQUIRED',
    );

    const recovery = generateKeyPairSync('ed25519');
    const recoveryPrivate = join(dirname(root), 'recovery-private.pem');
    const recoveryPublic = join(dirname(root), 'recovery-public.pem');
    await writeFile(
      recoveryPrivate,
      recovery.privateKey.export({ type: 'pkcs8', format: 'pem' }),
      { mode: 0o600 },
    );
    await writeFile(
      recoveryPublic,
      recovery.publicKey.export({ type: 'spki', format: 'pem' }),
    );
    const restoreTarget = {
      installationId: randomUUID(),
      hostIdentity: releaseDigest('target host'),
      instanceKey: releaseDigest('target key'),
    };
    const grant = {
      version: 1,
      kind: 'allrice-disaster-restore',
      sourceFenceReference: 'incident-1/source-isolation',
      backupDigest: releaseDigest(await readFile(join(root, 'backup.json'))),
      sourceInstallationId: snapshot.installationId,
      restoreTarget,
    };
    const authorization = join(dirname(root), 'authorization');
    await mkdir(authorization);
    await writeFile(
      join(authorization, 'authorization.json'),
      JSON.stringify(grant),
    );
    await sealDisasterRestoreGrant(authorization, recoveryPrivate);
    await expect(
      authorizeBackupRestore(root, publicKeyFile, authorization, publicKeyFile),
    ).rejects.toThrow('DISASTER_RESTORE_AUTHORITY_REQUIRED');
    await expect(
      authorizeBackupRestore(
        root,
        publicKeyFile,
        authorization,
        recoveryPublic,
      ),
    ).resolves.toMatchObject({
      receipt: { ...snapshot },
      digest: grant.backupDigest,
      restoreTarget,
      layout,
    });
    const wrong = join(dirname(root), 'different-snapshot');
    await mkdir(wrong);
    await writeFile(
      join(wrong, 'authorization.json'),
      JSON.stringify({ ...grant, backupDigest: releaseDigest('other') }),
    );
    await sealDisasterRestoreGrant(wrong, recoveryPrivate);
    await expect(
      authorizeBackupRestore(root, publicKeyFile, wrong, recoveryPublic),
    ).rejects.toThrow('DISASTER_RESTORE_AUTHORITY_MISMATCH');

    const singleBackup = join(dirname(root), 'namespace-backup');
    const singleAuthorization = join(dirname(root), 'namespace-authorization');
    await mkdir(singleBackup);
    await mkdir(singleAuthorization);
    await writeFile(
      join(singleBackup, 'snapshot.json'),
      JSON.stringify({
        ...snapshot,
        host: 'linux-arm64',
        accountGuestRuntime: 'single-company-namespaces',
      }),
    );
    await writeFile(join(singleBackup, 'data.age'), 'data');
    await writeFile(join(singleBackup, 'keys.age'), 'keys');
    await sealBackupReceipt(singleBackup, privateKeyFile);
    await writeFile(
      join(singleAuthorization, 'authorization.json'),
      JSON.stringify({
        ...grant,
        backupDigest: releaseDigest(
          await readFile(join(singleBackup, 'backup.json')),
        ),
      }),
    );
    await sealDisasterRestoreGrant(singleAuthorization, recoveryPrivate);
    await expect(
      authorizeBackupRestore(
        singleBackup,
        publicKeyFile,
        singleAuthorization,
        recoveryPublic,
      ),
    ).rejects.toThrow('OPS_ACCOUNT_NAMESPACE_DISASTER_RECOVERY_UNAVAILABLE');
  });
});

it('binds restore descriptor and runtime candidate content across verified installation paths', async () => {
  await withBundle(async ({ root }) => {
    async function artifacts(label: string, version: string) {
      const directory = join(root, label, 'public');
      const descriptorPath = join(dirname(directory), 'descriptor.json');
      const diskPath = join(dirname(directory), 'runtime.ext4');
      const candidatePath = join(dirname(directory), 'candidate.json');
      await mkdir(directory, { recursive: true });
      const bytes = JSON.stringify({
        version,
        hostDirectory: directory,
        treeSha256: 'a'.repeat(64),
      });
      const sealedManifestSha256 = releaseDigest(bytes).slice(7);
      await writeFile(descriptorPath, bytes);
      const candidate = JSON.stringify({
        source: { descriptorSha256: sealedManifestSha256, version },
        disk: { sha256: 'b'.repeat(64) },
      });
      await writeFile(candidatePath, candidate);
      return {
        disk: { root: join(root, label, 'disk') },
        native: {
          binary: join(root, label, 'msb'),
          libkrunfw: join(root, label, 'libkrunfw'),
          agentd: join(root, label, 'agentd'),
          socketRoot: join(root, label, 'sockets'),
          rootDiskGiB: 8,
          readonlyDshDirectory: {
            hostDirectory: directory,
            descriptorPath,
            sealedManifestSha256,
          },
          readonlyDshRuntimeDisk: {
            diskPath,
            candidatePath,
            candidateSha256: releaseDigest(candidate).slice(7),
          },
          readonlyCommandMemoryDirectory: {
            hostDirectory: join(root, label, 'controls'),
          },
          accountLaunch: { artifactRoot: join(root, label, 'volumes') },
        },
      };
    }
    const source = await readRestoreArtifactProof(
      await artifacts('source', 'same'),
    );
    const target = await readRestoreArtifactProof(
      await artifacts('target', 'same'),
    );
    expect(source.descriptorContent).toBe(target.descriptorContent);
    expect(source.candidateContent).toBe(target.candidateContent);
    expect(source.descriptorSha256).not.toBe(target.descriptorSha256);
    expect(source.candidateSha256).not.toBe(target.candidateSha256);
    const changed = await readRestoreArtifactProof(
      await artifacts('modified-content', 'changed'),
    );
    expect(changed.descriptorContent).not.toBe(source.descriptorContent);
    expect(changed.candidateContent).not.toBe(source.candidateContent);
  });
});

it('seals the canonical unique platform administrator addresses', () => {
  const installation = InstallationConfigurationSchema.parse({
    version: 2,
    installationId: '12345678-1234-4234-8234-123456789012',
    profile: 'onprem',
    hostPlatform: 'linux-arm64',
    portal: { mode: 'single', origin: 'https://internal.example.test' },
    hostVmBudgetMiB: 8192,
    capabilities: [],
    administratorEmails: [
      '  Head@Example.TEST ',
      'head@example.test',
      'Other@example.test',
    ],
  });
  expect(installation.administratorEmails).toEqual([
    'head@example.test',
    'other@example.test',
  ]);
});
