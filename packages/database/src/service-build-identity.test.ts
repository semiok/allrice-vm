import {
  mkdir,
  mkdtemp,
  writeFile,
  rm,
  readFile,
  symlink,
  realpath,
} from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import {
  ServiceBuildManifestSchema,
  prepareServiceBuildManifest,
  readSealedPersonVmHostConfiguration,
  readServicePersonVmEmployeePortSlots,
  verifyServiceBuildIdentity,
} from './service-build-identity.ts';

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'allrice-build-identity-'));
  roots.push(root);
  const files: Record<string, string> = {
    'apps/web/server.mjs': 'export const web = true;',
    'apps/web/server/gateway.mjs': 'export const gateway = true;',
    'apps/web/.next/server/page.js': 'export default "measured-page";',
    'apps/web/.next/static/chunk.js': 'console.log("measured-chunk")',
    'apps/web/.next/BUILD_ID': 'known-build',
    'apps/worker/dist/index.js': 'console.log("measured-worker")',
    'apps/web/package.json': JSON.stringify({
      name: '@allrice/web',
      dependencies: { '@allrice/database': 'workspace:*' },
    }),
    'apps/worker/package.json': JSON.stringify({
      name: '@allrice/worker',
      dependencies: { '@allrice/database': 'workspace:*' },
    }),
    'packages/database/package.json': JSON.stringify({
      name: '@allrice/database',
      exports: './dist/index.js',
      dependencies: { '@allrice/storage': 'workspace:*' },
    }),
    'packages/database/dist/index.js': 'export const transitive = true;',
    'packages/storage/package.json': JSON.stringify({
      name: '@allrice/storage',
      exports: {
        '.': { types: './dist/index.d.ts', default: './dist/index.js' },
      },
    }),
    'packages/storage/dist/index.js': 'export const storage = true;',
    'package.json': '{"name":"allrice"}',
    'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
    'pnpm-workspace.yaml': 'packages: [apps/*, packages/*]\n',
    'apps/worker/dsh/distribution.json': '{"selected":"fixture"}',
    'apps/worker/dsh/compatibility.json': '{"history":"fixture"}',
    'apps/worker/dsh/patch-ledger.json': '{"history":"fixture"}',
    'apps/worker/dsh/upstream.json': '{"history":"fixture"}',
    'patches/fixture.patch': 'installation provenance fixture',
  };
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  for (const [importer, dependency] of [
    ['apps/web', 'database'],
    ['apps/worker', 'database'],
    ['packages/database', 'storage'],
  ]) {
    const link = join(root, importer!, 'node_modules/@allrice', dependency!);
    await mkdir(dirname(link), { recursive: true });
    await symlink(join(root, 'packages', dependency!), link);
  }
  const manifest = await prepareServiceBuildManifest({
    root,
    sourceSha: 'a'.repeat(40),
    sourceTree: 'b'.repeat(40),
  });
  await mkdir(join(root, '.local'));
  await writeFile(
    join(root, '.local/dev-build-identity.json'),
    JSON.stringify(manifest),
  );
  return {
    root,
    manifest,
    verify: (service: 'web' | 'worker', claimedSha = 'a'.repeat(40)) =>
      verifyServiceBuildIdentity({
        service,
        claimedSha,
        mode: 'production',
        entrypoint: join(
          root,
          service === 'web'
            ? 'apps/web/server.mjs'
            : 'apps/worker/dist/index.js',
        ),
      }),
  };
}

it('seals the release CLI against its own candidate Worker and private VM storage', async () => {
  const { root: temporary } = await fixture();
  const root = await realpath(temporary);
  const wrapper = 'scripts/dev-release/verify-native-retention.mjs';
  const original = new URL(
    '../../../scripts/dev-release/verify-native-retention.mjs',
    import.meta.url,
  );
  const identityModule = new URL(
    '../dist/service-build-identity.js',
    import.meta.url,
  );
  const files = {
    '.gitignore': '.local/\nnode_modules/\n',
    [wrapper]: await readFile(original, 'utf8'),
    'apps/worker/dist/harness/dsh-native-artifact.js': `
      export const installDshNativeArtifact = async () => ({ artifactId: "measured-candidate", generation: "fixture" });
      export const checkedDshNativeLaunch = () => {};
    `,
    'apps/worker/dist/harness/dsh/runtime-pool.js':
      'export const configuredDshNativeLaunch = () => ({});',
    'apps/worker/dist/harness/dsh-native-release-check.js': `
      import { readSealedPersonVmReleaseStorage } from ${JSON.stringify(identityModule.href)};
      export async function checkNativeReleaseCandidate(primary, options) {
        const checked = await readSealedPersonVmReleaseStorage(options.release, ({ disk, lifecycle, native }, employeePortSlots) => ({ disk, lifecycle, native, employeePortSlots }));
        return { checked, stopped: options.phase === 'stopped' };
      }
    `,
    'packages/database/dist/index.js':
      'export async function closeDatabase() {}',
  };
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  for (const packagePath of [
    'apps/worker/package.json',
    'packages/database/package.json',
  ]) {
    const file = join(root, packagePath);
    const metadata = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify({ ...metadata, type: 'module' }));
  }
  const path = join(root, '.local/person-vm-host.json');
  await writeFile(
    path,
    JSON.stringify({
      employeePortSlots: 5,
      disk: {
        root: join(root, 'disks'),
        keyRoot: join(root, 'keys'),
        capacityGiB: 10,
      },
      lifecycle: { hostVmBudgetMiB: 8192 },
      native: {
        binary: '/msb',
        libkrunfw: '/libkrunfw',
        agentd: '/agentd',
        artifactChecksums: {
          binary: 'sha256:' + '1'.repeat(64),
          libkrunfw: 'sha256:' + '2'.repeat(64),
          agentd: 'sha256:' + '3'.repeat(64),
        },
        rootDiskGiB: 8,
        socketRoot: '/tmp/ms',
        image: 'fixture',
        accountLaunch: {
          artifactRoot: '/account-artifacts',
          probeSha256: 'f'.repeat(64),
          workTemplate: {
            path: '/account-artifacts/empty-work.ext4',
            sha256: 'e'.repeat(64),
          },
          imageProof: { manifestJson: '{}', configJson: '{}' },
        },
        readonlyDshDirectory: {
          descriptorPath: '/descriptor',
          hostDirectory: '/directory',
          guestDirectory: '/guest',
          artifactSha256: 'a'.repeat(64),
          manifestSha256: 'b'.repeat(64),
          sealedManifestSha256: 'c'.repeat(64),
          treeSha256: 'd'.repeat(64),
        },
      },
      omittedScope: 'kept private',
    }),
    { mode: 0o600 },
  );
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('add', '-A');
  git(
    '-c',
    'user.name=Release Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'Candidate release fixture',
  );
  const sourceSha = git('rev-parse', 'HEAD');
  const sourceTree = git('rev-parse', 'HEAD^{tree}');
  const manifest = await prepareServiceBuildManifest({
    root,
    sourceSha,
    sourceTree,
  });
  await writeFile(
    join(root, '.local/dev-build-identity.json'),
    JSON.stringify(manifest),
  );
  const run = () =>
    spawnSync(
      process.execPath,
      [join(root, wrapper), '--root=' + root, '--release-sha=' + sourceSha],
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 15_000,
        env: { ...process.env, ALLRICE_NATIVE_RETENTION_PHASE: 'stopped' },
      },
    );
  const receipt = run();
  expect(receipt.stderr).toBe('');
  expect(receipt.status).toBe(0);
  const checked = JSON.parse(receipt.stdout);
  expect(checked).toMatchObject({
    releaseSha: sourceSha,
    phase: 'stopped',
    stopped: true,
    checked: {
      employeePortSlots: 5,
      disk: { root: join(root, 'disks') },
      lifecycle: { hostVmBudgetMiB: 8192 },
      native: {
        binary: '/msb',
        artifactChecksums: {
          binary: 'sha256:' + '1'.repeat(64),
          libkrunfw: 'sha256:' + '2'.repeat(64),
          agentd: 'sha256:' + '3'.repeat(64),
        },
        rootDiskGiB: 8,
        socketRoot: '/tmp/ms',
        accountLaunch: {
          workTemplate: {
            path: '/account-artifacts/empty-work.ext4',
            sha256: 'e'.repeat(64),
          },
          imageProof: { manifestJson: '{}', configJson: '{}' },
        },
      },
    },
  });
  expect(checked.checked).not.toHaveProperty('omittedScope');
  await writeFile(path, '{}');
  expect(run().stderr).toContain('DEV_BUILD_IDENTITY_INVALID');
}, 30_000);
it('measures actual service files and transitive compiled packages; roles share the sealed manifest but retain distinct artifacts and boots', async () => {
  const f = await fixture(),
    web = await f.verify('web'),
    worker = await f.verify('worker');
  expect(f.manifest.repository).toBe('semiok/allrice-vm');
  expect(f.manifest.repositoryId).toBe(1469490636);
  expect(web?.repositoryId).toBe(f.manifest.repositoryId);
  expect(web?.repository).toBe(f.manifest.repository);
  expect(worker?.repository).toBe(f.manifest.repository);
  expect(web?.manifestDigest).toBe(f.manifest.manifestDigest);
  expect(worker?.manifestDigest).toBe(web?.manifestDigest);
  expect(worker?.runtimeGraphDigest).toBe(web?.runtimeGraphDigest);
  expect(worker?.artifactDigest).not.toBe(web?.artifactDigest);
  expect(worker?.bootId).not.toBe(web?.bootId);
  expect(web?.pid).toBe(process.pid);
  expect(worker?.protocols.releaseAdmission).toBe('disabled');
});
it('seals and verifies 25,000 files and rejects a 25,001st file', async () => {
  const f = await fixture();
  const { sourceSha, sourceTree } = f.manifest;
  const source = { root: f.root, sourceSha, sourceTree };
  const path = (index: number) => `apps/web/.next/static/chunk-${index}.js`;
  const extraFiles = 25_000 - f.manifest.files.length;
  for (let index = 0; index < extraFiles; index += 64) {
    await Promise.all(
      Array.from({ length: Math.min(64, extraFiles - index) }, (_, offset) =>
        writeFile(join(f.root, path(index + offset)), ''),
      ),
    );
  }

  const manifest = await prepareServiceBuildManifest(source);
  expect(manifest.files).toHaveLength(25_000);
  const json = JSON.stringify(manifest, null, 2) + '\n';
  expect(Buffer.byteLength(json)).toBeGreaterThan(4 * 1024 ** 2);
  await writeFile(join(f.root, '.local/dev-build-identity.json'), json);
  expect((await f.verify('web'))?.manifestDigest).toBe(manifest.manifestDigest);

  const overflow = path(extraFiles);
  expect(
    ServiceBuildManifestSchema.safeParse({
      ...manifest,
      files: [...manifest.files, { ...manifest.files[0]!, path: overflow }],
    }).error?.issues,
  ).toMatchObject([{ code: 'too_big', path: ['files'], maximum: 25_000 }]);
  await writeFile(join(f.root, overflow), '');
  await expect(prepareServiceBuildManifest(source)).rejects.toThrow(
    'DEV_BUILD_IDENTITY_INVALID',
  );
}, 60_000);
it('cannot obtain verified identity from a correct release env SHA with an absent or swapped manifest', async () => {
  const f = await fixture();
  await expect(f.verify('web', 'c'.repeat(40))).rejects.toThrow(
    'DEV_BUILD_IDENTITY_INVALID',
  );
  await rm(join(f.root, '.local/dev-build-identity.json'));
  expect(await f.verify('web')).toBeNull();
});
it('keeps complete governance and installation sources sealed independently of native artifact selection', async () => {
  for (const path of [
    'apps/worker/dsh/distribution.json',
    'apps/worker/dsh/compatibility.json',
    'apps/worker/dsh/patch-ledger.json',
    'apps/worker/dsh/upstream.json',
    'patches/fixture.patch',
  ]) {
    const f = await fixture();
    expect(f.manifest.files.some((file) => file.path === path)).toBe(true);
    await writeFile(
      join(f.root, path),
      'changed provenance without executable change',
    );
    await expect(f.verify('worker')).rejects.toThrow(
      'DEV_BUILD_IDENTITY_INVALID',
    );
  }
});
it('rejects changed Web output, Worker entrypoint and transitive runtime graph while declared SHA stays correct', async () => {
  for (const [path, service] of [
    ['apps/web/.next/server/page.js', 'web'],
    ['apps/worker/dist/index.js', 'worker'],
    ['packages/database/dist/index.js', 'web'],
    ['packages/database/dist/index.js', 'worker'],
  ] as const) {
    const f = await fixture();
    await writeFile(join(f.root, path), 'changed bytes');
    await expect(f.verify(service)).rejects.toThrow(
      'DEV_BUILD_IDENTITY_INVALID',
    );
  }
});
it('rejects traversal, manifest tampering and linked artifacts instead of reporting a different service as the target', async () => {
  const f = await fixture();
  expect(
    await verifyServiceBuildIdentity({
      entrypoint: join(f.root, 'apps/web/server.mjs'),
      service: 'worker',
      mode: 'production',
    }),
  ).toBeNull();
  await writeFile(
    join(f.root, '.local/dev-build-identity.json'),
    JSON.stringify({ ...f.manifest, sourceTree: 'c'.repeat(40) }),
  );
  await expect(f.verify('web')).rejects.toThrow('DEV_BUILD_IDENTITY_INVALID');
  await writeFile(
    join(f.root, '.local/dev-build-identity.json'),
    JSON.stringify(f.manifest),
  );
  const target = join(f.root, 'apps/web/.next/server/page.js');
  const original = await readFile(target);
  await rm(target);
  const outside = join(f.root, 'same-bytes.js');
  await writeFile(outside, original);
  await symlink(outside, target);
  await expect(f.verify('web')).rejects.toThrow('DEV_BUILD_IDENTITY_INVALID');
});
it('does not attest a development server with retained correct production artifacts and SHA', async () => {
  const f = await fixture();
  expect(
    await verifyServiceBuildIdentity({
      service: 'web',
      mode: 'development',
      claimedSha: 'a'.repeat(40),
      entrypoint: join(f.root, 'apps/web/server.mjs'),
    }),
  ).toBeNull();
});
it('rejects direct and transitive workspace links redirected to an identical package in another release', async () => {
  for (const [importer, dependency] of [
    ['apps/worker', 'database'],
    ['packages/database', 'storage'],
  ] as const) {
    const f = await fixture(),
      other = await fixture();
    const link = join(f.root, importer, 'node_modules/@allrice', dependency);
    await rm(link);
    await symlink(join(other.root, 'packages', dependency), link);
    await expect(f.verify('worker')).rejects.toThrow(
      'DEV_BUILD_IDENTITY_INVALID',
    );
    await expect(
      prepareServiceBuildManifest({
        root: f.root,
        sourceSha: 'a'.repeat(40),
        sourceTree: 'b'.repeat(40),
      }),
    ).rejects.toThrow('DEV_BUILD_RUNTIME_GRAPH_INVALID');
    await rm(link);
    await symlink(join(f.root, 'packages', dependency), link);
    expect((await f.verify('worker'))?.manifestDigest).toBe(
      f.manifest.manifestDigest,
    );
  }
});
it('rejects new nearer runtime resolver layers even when all sealed bytes and root package links remain unchanged', async () => {
  for (const importer of [
    'apps/worker/dist',
    'packages/database/dist',
    'apps/web/.next',
  ]) {
    const f = await fixture(),
      other = await fixture();
    const dependency =
      importer === 'packages/database/dist' ? 'storage' : 'database';
    const link = join(f.root, importer, 'node_modules/@allrice', dependency);
    await mkdir(dirname(link), { recursive: true });
    await symlink(join(other.root, 'packages', dependency), link);
    const resolver = createRequire(join(f.root, importer, 'entry.js'));
    expect(resolver.resolve('@allrice/' + dependency)).toBe(
      await realpath(join(other.root, 'packages', dependency, 'dist/index.js')),
    );
    await expect(f.verify('worker')).rejects.toThrow(
      'DEV_BUILD_IDENTITY_INVALID',
    );
    await expect(f.verify('web')).rejects.toThrow('DEV_BUILD_IDENTITY_INVALID');
  }
});
it('accepts sealed native Next vendor aliases within this release and rejects their cross-release replacement', async () => {
  const f = await fixture(),
    other = await fixture();
  const vendor = 'node_modules/.pnpm/example@1/node_modules/example';
  for (const root of [f.root, other.root]) {
    await mkdir(join(root, vendor), { recursive: true });
    await writeFile(
      join(root, vendor, 'package.json'),
      '{"name":"example","version":"1"}',
    );
  }
  const alias = join(f.root, 'apps/web/.next/node_modules/example-hashed');
  await mkdir(dirname(alias), { recursive: true });
  await symlink(join(f.root, vendor), alias);
  const manifest = await prepareServiceBuildManifest({
    root: f.root,
    sourceSha: 'a'.repeat(40),
    sourceTree: 'b'.repeat(40),
  });
  await writeFile(
    join(f.root, '.local/dev-build-identity.json'),
    JSON.stringify(manifest),
  );
  expect((await f.verify('web'))?.manifestDigest).toBe(manifest.manifestDigest);
  expect(manifest.nextExternalAliases).toHaveLength(1);
  await rm(alias);
  await symlink(join(other.root, vendor), alias);
  await expect(f.verify('web')).rejects.toThrow('DEV_BUILD_IDENTITY_INVALID');
});

it('MET195 counts sealed release reads while preserving the complete v1 manifest and using one supplied startup boot identity', async () => {
  const f = await fixture();
  const metrics: Array<
    Parameters<
      NonNullable<Parameters<typeof verifyServiceBuildIdentity>[0]['observe']>
    >[0]
  > = [];
  const observed = await prepareServiceBuildManifest({
    root: f.root,
    sourceSha: f.manifest.sourceSha,
    sourceTree: f.manifest.sourceTree,
    observe: (metric) => metrics.push(metric),
  });
  expect(observed).toEqual(f.manifest);
  expect(metrics.filter((m) => m.kind === 'package')).toHaveLength(4);
  expect(metrics.filter((m) => m.kind === 'read').length).toBeGreaterThan(
    f.manifest.files.length,
  );
  const bootId = '19500000-0000-4000-8000-000000000001';
  const identity = await verifyServiceBuildIdentity({
    entrypoint: join(f.root, 'apps/worker/dist/index.js'),
    service: 'worker',
    mode: 'production',
    bootId,
    observe: (metric) => metrics.push(metric),
  });
  expect(identity?.bootId).toBe(bootId);
  expect(identity?.manifestDigest).toBe(f.manifest.manifestDigest);
  expect(identity?.pid).toBe(process.pid);
});
it('MET195 diagnostic failure cannot affect successful verification or conceal changed bytes', async () => {
  const f = await fixture();
  const input = {
    entrypoint: join(f.root, 'apps/worker/dist/index.js'),
    service: 'worker' as const,
    mode: 'production' as const,
    observe: () => {
      throw Error('sink failed');
    },
  };
  expect((await verifyServiceBuildIdentity(input))?.manifestDigest).toBe(
    f.manifest.manifestDigest,
  );
  await writeFile(
    join(f.root, 'packages/storage/dist/index.js'),
    'modified transitive dependency',
  );
  await expect(verifyServiceBuildIdentity(input)).rejects.toThrow(
    'DEV_BUILD_IDENTITY_INVALID',
  );
});

it('gives Web and Worker the same sealed slot count and only Worker the private Host fields', async () => {
  const f = await fixture(),
    path = '.local/person-vm-host.json';
  const configuration =
    '{"synthetic":"host configuration","employeePortSlots":7}';
  await writeFile(join(f.root, path), configuration, {
    mode: 0o600,
  });
  const sealed = await prepareServiceBuildManifest({
    root: f.root,
    sourceSha: 'a'.repeat(40),
    sourceTree: 'b'.repeat(40),
  });
  expect(sealed.files.filter((file) => file.path === path)).toMatchObject([
    {
      scope: 'worker',
      bytes: Buffer.byteLength(configuration),
    },
  ]);
  await writeFile(
    join(f.root, '.local/dev-build-identity.json'),
    JSON.stringify(sealed),
  );
  vi.stubEnv('ALLRICE_RELEASE_SHA', sealed.sourceSha);
  const argv = process.argv;
  const cacheKey = Symbol.for('allrice.dev.service-build-identity.v1');
  const cache = Reflect.get(globalThis, cacheKey);
  Reflect.deleteProperty(globalThis, cacheKey);
  try {
    const worker = await f.verify('worker');
    if (!worker) throw Error('Missing verified Worker fixture');
    for (const [service, entrypoint] of [
      ['web', 'apps/web/server.mjs'],
      ['worker', 'apps/worker/dist/index.js'],
    ] as const) {
      const verified = await f.verify(service);
      if (!verified) throw Error('Missing verified fixture');
      expect(verified.manifestDigest).toBe(sealed.manifestDigest);
      process.argv = [
        argv[0]!,
        join(f.root, entrypoint),
        ...(service === 'web' ? ['--http-only'] : []),
      ];
      expect(await readServicePersonVmEmployeePortSlots()).toBe(7);
      if (service === 'web') {
        await expect(
          readSealedPersonVmHostConfiguration(verified),
        ).rejects.toThrow('DEV_BUILD_IDENTITY_INVALID');
        await expect(
          readSealedPersonVmHostConfiguration(worker),
        ).rejects.toThrow('DEV_BUILD_IDENTITY_INVALID');
        const mutable = { ...worker };
        const reading = readSealedPersonVmHostConfiguration(mutable);
        mutable.service = 'web';
        await expect(reading).rejects.toThrow('DEV_BUILD_IDENTITY_INVALID');
      } else {
        const mutable = { ...verified };
        const reading = readSealedPersonVmHostConfiguration(mutable);
        mutable.sourceSha = 'c'.repeat(40);
        mutable.sourceTree = 'c'.repeat(40);
        mutable.manifestDigest = 'sha256:' + '0'.repeat(64);
        expect(await reading).toEqual({
          configuration: { synthetic: 'host configuration' },
          employeePortSlots: 7,
          manifestDigest: sealed.manifestDigest,
        });
      }
      await writeFile(join(f.root, path), configuration.replace('7', '9'));
      await expect(readServicePersonVmEmployeePortSlots()).rejects.toThrow(
        'DEV_BUILD_IDENTITY_INVALID',
      );
      if (service === 'worker')
        await expect(
          readSealedPersonVmHostConfiguration(verified),
        ).rejects.toThrow('DEV_BUILD_IDENTITY_INVALID');
      await expect(f.verify(service)).rejects.toThrow(
        'DEV_BUILD_IDENTITY_INVALID',
      );
      await writeFile(join(f.root, path), configuration);
    }
  } finally {
    process.argv = argv;
    if (cache) Reflect.set(globalThis, cacheKey, cache);
    else Reflect.deleteProperty(globalThis, cacheKey);
  }
});
it('invalidates an old seal when a private Host configuration is added later', async () => {
  const f = await fixture();
  const verified = await f.verify('worker');
  await writeFile(
    join(f.root, '.local/person-vm-host.json'),
    '{"employeePortSlots":2}',
    {
      mode: 0o600,
    },
  );
  await expect(f.verify('worker')).rejects.toThrow(
    'DEV_BUILD_IDENTITY_INVALID',
  );
  const argv = process.argv;
  try {
    process.argv = [argv[0]!, join(f.root, 'apps/worker/dist/index.js')];
    expect(await readSealedPersonVmHostConfiguration(verified!)).toBeNull();
  } finally {
    process.argv = argv;
  }
});
it('refuses a directory tree at the fixed private Host configuration path', async () => {
  const f = await fixture(),
    path = join(f.root, '.local/person-vm-host.json');
  await mkdir(path);
  await writeFile(join(path, 'configuration.json'), '{}');
  await expect(
    prepareServiceBuildManifest({
      root: f.root,
      sourceSha: 'a'.repeat(40),
      sourceTree: 'b'.repeat(40),
    }),
  ).rejects.toThrow('DEV_BUILD_IDENTITY_INVALID');
});
it('refuses a symlink at the fixed private Host configuration path', async () => {
  const f = await fixture(),
    path = join(f.root, '.local/person-vm-host.json');
  const source = join(f.root, 'other-config.json');
  await writeFile(source, '{}');
  await symlink(source, path);
  await expect(
    prepareServiceBuildManifest({
      root: f.root,
      sourceSha: 'a'.repeat(40),
      sourceTree: 'b'.repeat(40),
    }),
  ).rejects.toThrow('DEV_BUILD_IDENTITY_INVALID');
});

it('seals the actual vm-memory guest resources alongside its compiled public plan', async () => {
  const f = await fixture();
  const resources = [
    'initialize.cjs',
    'bash-env.sh',
    'launch-dsh.sh',
    'sample.cjs',
  ];
  const files: Record<string, string> = {
    'packages/vm-memory/package.json': JSON.stringify({
      name: '@allrice/vm-memory',
      exports: {
        '.': './dist/index.js',
        './guest-plan': './dist/guest-config.js',
      },
    }),
    'packages/vm-memory/dist/index.js': 'export const memory = true;',
    'packages/vm-memory/dist/guest-config.js': 'export const plan = true;',
    'apps/worker/package.json': JSON.stringify({
      name: '@allrice/worker',
      dependencies: {
        '@allrice/database': 'workspace:*',
        '@allrice/vm-memory': 'workspace:*',
      },
    }),
  };
  for (const name of resources)
    files['packages/vm-memory/guest/' + name] =
      'synthetic guest resource ' + name;
  for (const [path, value] of Object.entries(files)) {
    await mkdir(dirname(join(f.root, path)), { recursive: true });
    await writeFile(join(f.root, path), value);
  }
  await symlink(
    join(f.root, 'packages/vm-memory'),
    join(f.root, 'apps/worker/node_modules/@allrice/vm-memory'),
  );
  const manifest = await prepareServiceBuildManifest({
    root: f.root,
    sourceSha: 'a'.repeat(40),
    sourceTree: 'b'.repeat(40),
  });
  await writeFile(
    join(f.root, '.local/dev-build-identity.json'),
    JSON.stringify(manifest),
  );
  for (const name of resources)
    expect(manifest.files).toContainEqual(
      expect.objectContaining({
        path: 'packages/vm-memory/guest/' + name,
        scope: 'graph',
      }),
    );
  expect((await f.verify('worker'))?.manifestDigest).toBe(
    manifest.manifestDigest,
  );
  await writeFile(
    join(f.root, 'packages/vm-memory/guest/launch-dsh.sh'),
    'changed after seal',
  );
  await expect(f.verify('worker')).rejects.toThrow(
    'DEV_BUILD_IDENTITY_INVALID',
  );
});
