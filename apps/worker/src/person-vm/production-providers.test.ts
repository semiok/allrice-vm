/** Actual provider construction/config serialization; synthetic command runner only. */
import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import type * as Process from '../../../../packages/person-vm/src/process.ts';
import type * as ReadonlyArtifact from '../../../../packages/person-vm/src/readonly-artifact.ts';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  ApfsPersonVmDisk,
  MacosPersonVmDiskPool,
  MicrosandboxPersonVm,
} from '@allrice/person-vm';
import { seedPublicImageCache } from '../../../../packages/person-vm/src/image-cache.ts';
import type * as Database from '@allrice/database';
import type { getDatabase } from '@allrice/database';
import { productionInputsFixture } from './production-inputs.fixture.js';
import type * as ProductionConfig from './production-config.js';
const source = vi.hoisted(() => ({
  read: vi.fn(),
  run: vi.fn(),
  withWorkDisk: vi.fn(),
  verifyDsh: undefined as
    (() => Promise<{ descriptorSha256: string }>) | undefined,
}));
vi.mock('@allrice/database', async (original) => {
  const actual = await original<typeof Database>();
  return {
    ...actual,
    withDEntryAccountWorkDisk: (...args: unknown[]) =>
      source.withWorkDisk(...args),
  };
});
vi.mock('./production-config.js', async (original) => ({
  ...(await original<typeof ProductionConfig>()),
  readProductionHostConfiguration: source.read,
}));
vi.mock('../../../../packages/person-vm/src/process.ts', async (original) => ({
  ...(await original<typeof Process>()),
  runCommand: source.run,
}));
vi.mock(
  '../../../../packages/person-vm/src/readonly-artifact.ts',
  async (original) => {
    const actual = await original<typeof ReadonlyArtifact>();
    return {
      ...actual,
      verifyReadonlyDshDirectory: (
        ...args: Parameters<typeof actual.verifyReadonlyDshDirectory>
      ) =>
        source.verifyDsh
          ? source.verifyDsh()
          : actual.verifyReadonlyDshDirectory(...args),
    };
  },
);
import { createProductionPersonVmProviders } from './production-providers.js';
let f: Awaited<ReturnType<typeof productionInputsFixture>>;
const signal = () => new AbortController().signal;
beforeEach(async () => {
  f = await productionInputsFixture();
  source.read.mockResolvedValue(f.loaded);
  source.run.mockResolvedValue('microsandbox 0.7.16');
});
afterEach(async () => {
  source.verifyDsh = undefined;
  vi.restoreAllMocks();
  vi.resetAllMocks();
  await rm(f.root, { recursive: true, force: true });
});

it('constructs actual providers without launching or creating a disk', async () => {
  const value = await createProductionPersonVmProviders(signal());
  expect(value.native).toBeInstanceOf(MicrosandboxPersonVm);
  expect(value.disk).toBeInstanceOf(ApfsPersonVmDisk);
  expect(value.diskPool).toBeUndefined();
  expect(value.platform).toBe(f.loaded.platform);
  expect(value.resolveLaunchProfile(randomUUID(), 'research')).toEqual({
    imageRef: f.loaded.configuration.native.image,
    imageDigest: f.loaded.configuration.native.image.split('@')[1],
    platform: 'linux/arm64',
    memoryMiB: f.loaded.platform.memoryMiB,
    readOnlyVolumes: [],
  });
  expect(value.configuration).toBe(f.loaded.configuration);
  expect(source.run).not.toHaveBeenCalled();
  await expect(stat(f.loaded.configuration.disk.root)).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

it('rejects the sealed macOS pool on a different host before constructing active providers', async () => {
  const cfg = f.loaded.configuration;
  const hash = '2'.repeat(64);
  cfg.native.image = `docker.io/library/node@sha256:${hash}`;
  cfg.native.publicImageCache = {
    directory: join(f.root, hash),
    manifestSha256: hash,
  };
  cfg.disk.preprovision = {
    enabled: true,
    platform: 'macos',
    minimumFreeBytes: 80,
    reserveBytes: 60,
  };
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'linux' });
  try {
    await expect(createProductionPersonVmProviders(signal())).rejects.toThrow(
      'PERSON_VM_HOST_CONFIGURATION_UNAVAILABLE',
    );
    expect(source.run).not.toHaveBeenCalled();
    await expect(stat(cfg.disk.root)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
});

it('the actual native configuration consumes the same loaded platform snapshot', async () => {
  // A source-boundary double varies the trusted platform snapshot, not a product override.
  const platform = Object.freeze({
    ...f.loaded.platform,
    memoryMiB: 3072,
    idleMs: 3333,
  });
  const first = {
    ...f.loaded,
    platform,
    configuration: {
      ...f.loaded.configuration,
      memory: {
        ...f.loaded.configuration.memory,
        policy: {
          ...f.loaded.configuration.memory.policy,
          physicalBytes: platform.memoryMiB * 1024 ** 2,
        },
      },
    },
  };
  source.read.mockResolvedValueOnce(first);
  const value = await createProductionPersonVmProviders(signal());
  expect(value.platform).toBe(platform);
  const vmId = randomUUID(),
    mount = join(f.root, 'mount');
  await mkdir(mount);
  await value.native.prepare(
    {
      vmId,
      personId: randomUUID(),
      organizationId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
    },
    mount,
    signal(),
  );
  const config = JSON.parse(
    await readFile(join(mount, 'msb-config.json'), 'utf8'),
  );
  expect(config.sandbox_defaults.memory_mib).toBe(platform.memoryMiB);
  expect(config.paths.msb).toBe(f.loaded.configuration.native.binary);
  expect(source.read).toHaveBeenCalledTimes(1);
  expect(source.run).toHaveBeenCalledTimes(1);
  expect(source.run.mock.calls[0]![0].args).toEqual(['--version']);
});

it('missing trusted artifacts prevent provider use and any native command', async () => {
  await rm(f.loaded.configuration.native.binary);
  await expect(createProductionPersonVmProviders(signal())).rejects.toThrow(
    'PERSON_VM_ARTIFACTS_UNAVAILABLE',
  );
  expect(source.run).not.toHaveBeenCalled();
});

it('returns the actual readback guest-plan consumer from the same verified configuration snapshot', async () => {
  const value = await createProductionPersonVmProviders(signal());
  const mount = join(f.root, 'installed-mount');
  await mkdir(mount, { mode: 0o700 });
  const binding = {
    vmId: randomUUID(),
    personId: randomUUID(),
    organizationId: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 1,
  };
  try {
    expect(value.memoryGuestPlan).toBe(
      value.egressInstallation.memoryGuestPlan,
    );
    await value.egressInstallation.provisioner.install(
      binding,
      mount,
      {
        origin: 'http://127.0.0.1:34567',
        capability: 'synthetic-local-capability',
      },
      signal(),
    );
    const plan = await value.memoryGuestPlan(binding, signal());
    const controls =
      f.loaded.configuration.native.readonlyCommandMemoryDirectory;
    const config = plan.files.find(
      (file) => file.path === '/run/allrice-command-memory/config.json',
    );
    expect(plan.initialize.args[0]).toBe(
      controls.guestDirectory + '/initialize.cjs',
    );
    expect(plan.launcher).toBe(controls.guestDirectory + '/launch-dsh.sh');
    expect(plan.env.BASH_ENV).toBe(controls.guestDirectory + '/bash-env.sh');
    expect(
      plan.files.some((file) =>
        file.path.startsWith(controls.guestDirectory + '/'),
      ),
    ).toBe(false);
    expect(config).toBeDefined();
    if (!config) throw Error('missing original memory configuration');
    expect(JSON.parse(config.contents).policy).toEqual(
      value.configuration.memory.policy,
    );
    expect(JSON.parse(config.contents).platformPhysicalBytes).toBe(
      value.platform.memoryMiB * 1024 ** 2,
    );
    expect(plan.env.npm_config_userconfig).toContain('/work/.allrice-egress/');
    expect(
      plan.files.find((file) => file.path === plan.env.npm_config_userconfig)
        ?.contents,
    ).toContain('registry=http://127.0.0.1:34567/npm/');
    expect(source.read).toHaveBeenCalledTimes(1);
    expect(source.run).not.toHaveBeenCalled();
  } finally {
    await value.egressInstallation.close();
  }
});

it('refuses missing explicit egress at the new constructor without fabricating a destination', async () => {
  source.read.mockResolvedValue({
    ...f.loaded,
    configuration: { ...f.loaded.configuration, egress: undefined },
  });
  await expect(
    createProductionPersonVmProviders(signal()),
  ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  expect(source.run).not.toHaveBeenCalled();
  await expect(stat(f.loaded.configuration.disk.root)).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

it('requires and verifies the sealed account artifacts before publishing the native provider', async () => {
  const database = vi.fn() as unknown as ReturnType<typeof getDatabase>;
  const account = { lane: 'account' as const, database };
  await expect(
    createProductionPersonVmProviders(signal(), undefined, account),
  ).rejects.toThrow('PERSON_VM_HOST_CONFIGURATION_UNAVAILABLE');
  const root = await realpath(f.root);
  const artifactRoot = join(root, 'account-volume-artifacts');
  const hash = (data: Uint8Array | string) =>
    createHash('sha256').update(data).digest('hex');
  const configJson = JSON.stringify({ os: 'linux', architecture: 'arm64' });
  const manifestJson = JSON.stringify({
    schemaVersion: 2,
    config: { digest: 'sha256:' + hash(configJson) },
  });
  const probe = Buffer.from('synthetic probe image');
  const probeSha256 = hash(probe);
  const probePath = join(artifactRoot, '.mount-probe', probeSha256);
  await mkdir(probePath, { recursive: true, mode: 0o700 });
  const control = join(probePath, 'volume.ext4');
  await writeFile(control, probe, { mode: 0o444 });
  const contents = Buffer.alloc(1024 ** 2);
  contents.writeUInt16LE(0xef53, 1024 + 56);
  const template = join(artifactRoot, 'empty-work.ext4');
  await writeFile(template, contents, { mode: 0o444 });
  f.loaded.configuration.native.image =
    'example.test/platform-image@sha256:' + hash(manifestJson);
  f.loaded.configuration.native.accountLaunch = {
    artifactRoot,
    probeSha256,
    workTemplate: { path: template, sha256: hash(contents) },
    imageProof: { manifestJson, configJson },
  };
  const value = await createProductionPersonVmProviders(
    signal(),
    undefined,
    account,
  );
  expect(value.native.requireAccountLaunchProfile()).toEqual(
    value.resolveLaunchProfile(randomUUID()),
  );
  await rm(control);
  await writeFile(control, 'changed bytes', { mode: 0o444 });
  await expect(
    createProductionPersonVmProviders(signal(), undefined, account),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  expect(database).not.toHaveBeenCalled();
  expect(source.run).not.toHaveBeenCalled();
  await expect(stat(f.loaded.configuration.disk.root)).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

it('preserves targetReadyDisks default (1 on account lane) and exercises readPreparedPublicImageCache wiring on both lanes', async () => {
  if (process.platform !== 'darwin') return;
  const root = await realpath(f.root);
  const hash = (data: Uint8Array | string) =>
    createHash('sha256').update(data).digest('hex');
  const digestOf = (data: Uint8Array | string) => `sha256:${hash(data)}`;
  const blob = 'synthetic flat rootfs for provider wiring';
  const layer = 'synthetic layer for provider wiring';
  const diffId = digestOf('provider-wiring-tar');
  const rawConfig = JSON.stringify({
    os: 'linux',
    architecture: 'arm64',
    rootfs: { type: 'layers', diff_ids: [diffId] },
    config: { Env: ['NODE_VERSION=22.23.2'], Cmd: ['node'] },
  });
  const configDesc = {
    digest: digestOf(rawConfig),
    size: Buffer.byteLength(rawConfig),
    mediaType: 'application/vnd.oci.image.config.v1+json',
  };
  const layerDesc = {
    digest: digestOf('provider-wiring-tar-gz'),
    size: 64,
    mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip',
  };
  const oci = {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: configDesc,
    layers: [layerDesc],
  };
  const ociManifest = JSON.stringify(oci, null, 2);
  const imageDigest = digestOf(ociManifest);
  const image = `docker.io/library/node@${imageDigest}`;
  const entries: Record<string, string> = {
    [`manifests/${hash(image)}.json`]: JSON.stringify({
      manifest_digest: imageDigest,
      config_digest: configDesc.digest,
      raw_manifest_json: JSON.stringify(oci),
      raw_config_json: rawConfig,
      config: {
        env: ['NODE_VERSION=22.23.2'],
        cmd: ['node'],
        entrypoint: null,
        working_dir: null,
        user: null,
        exposed_ports: [],
        volumes: [],
        labels: {},
        stop_signal: null,
      },
      layers: [
        {
          digest: layerDesc.digest,
          media_type: layerDesc.mediaType,
          size_bytes: layerDesc.size,
          diff_id: diffId,
        },
      ],
    }),
    [`flat/refs/${imageDigest.replace(':', '_')}.json`]: JSON.stringify({
      schema: 1,
      manifest_digest: imageDigest,
      derivation_digest: digestOf(
        Buffer.concat([
          Buffer.from('microsandbox.flat-rootfs\0'),
          Buffer.from([2, 0, 0, 0]),
          Buffer.from(`\0linux/arm64\0${imageDigest}\0${diffId}`),
        ]),
      ),
      materializer_abi: 2,
      artifact_digest: digestOf(blob),
      virtual_size_bytes: Buffer.byteLength(blob),
    }),
    [`layers/${diffId.replace(':', '_')}.erofs`]: layer,
    [`flat/blobs/${digestOf(blob).replace(':', '_')}.raw`]: blob,
  };
  const manifestJson = JSON.stringify({
    version: 1,
    microsandbox: '0.7.16',
    image,
    platform: 'linux/arm64',
    materialization: 'flat',
    ociManifest,
    files: Object.entries(entries).map(([path, contents]) => ({
      path,
      bytes: Buffer.byteLength(contents),
      sha256: hash(contents),
    })),
  });
  const manifestSha256 = hash(manifestJson);
  const cacheDir = join(root, 'published-provider-cache', manifestSha256);
  const cacheDirs = new Set([cacheDir]);
  await mkdir(cacheDir, { recursive: true });
  for (const [rel, contents] of Object.entries({
    ...entries,
    'manifest.json': manifestJson,
  })) {
    const target = join(cacheDir, rel);
    await mkdir(dirname(target), { recursive: true });
    for (
      let parent = dirname(target);
      parent !== cacheDir;
      parent = dirname(parent)
    )
      cacheDirs.add(parent);
    await writeFile(target, contents, { mode: 0o444 });
  }
  for (const dir of cacheDirs) await chmod(dir, 0o555);

  const cfg = f.loaded.configuration;
  cfg.native.image = image;
  cfg.native.publicImageCache = { directory: cacheDir, manifestSha256 };
  source.verifyDsh = async () => ({ descriptorSha256: '1'.repeat(64) });
  cfg.disk.preprovision = {
    enabled: true,
    platform: 'macos',
    minimumFreeBytes: 80,
    reserveBytes: 60,
  };

  try {
    // 1. Non-account lane: exercises MacosPersonVmDiskPool.readPreparedPublicImageCache directly.
    const nonAccountMount = join(root, 'non-account-mount');
    await mkdir(join(nonAccountMount, 'microsandbox'), {
      recursive: true,
      mode: 0o700,
    });
    const nonAccountSeed = await seedPublicImageCache(
      cfg.native.publicImageCache,
      image,
      join(nonAccountMount, 'microsandbox'),
      signal(),
    );
    const nonAccountBinding = {
      vmId: randomUUID(),
      personId: randomUUID(),
      organizationId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
    };
    const hasSeedSpy = vi
      .spyOn(MacosPersonVmDiskPool.prototype, 'hasSeededPublicCache')
      .mockResolvedValue(true);
    const readCacheSpy = vi
      .spyOn(MacosPersonVmDiskPool.prototype, 'readPreparedPublicImageCache')
      .mockResolvedValueOnce(nonAccountSeed);
    const nonAccount = await createProductionPersonVmProviders(signal());
    expect(nonAccount.diskPool?.targetReadyDisks).toBeUndefined();
    const nonAccountStop = new Error('stop-non-account-after-cache-verify');
    source.run.mockImplementation(async ({ args }: { args: string[] }) => {
      if (args[0] === '--version') return 'microsandbox 0.7.16';
      if (args[0] === 'list') return '[]';
      if (args[0] === 'create') throw nonAccountStop;
      return '';
    });
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      await nonAccount.native.prepare(
        nonAccountBinding,
        nonAccountMount,
        signal(),
      );
      await expect(
        nonAccount.native.create(
          nonAccountBinding,
          {
            binding: nonAccountBinding,
            bindingId: randomUUID(),
            gatewayPorts: [],
          },
          signal(),
        ),
      ).rejects.toBe(nonAccountStop);
    } finally {
      infoSpy.mockRestore();
    }
    expect(hasSeedSpy).toHaveBeenCalledWith(
      nonAccountBinding.vmId,
      expect.any(AbortSignal),
    );
    expect(readCacheSpy).toHaveBeenCalledWith(
      nonAccountBinding,
      nonAccountMount,
      expect.any(AbortSignal),
    );
    expect(nonAccount.native.publicImageCacheReceiptStats()).toEqual({
      hitCount: 1,
      fallbackCount: 0,
      fallbackByReason: {},
    });

    // 2. Account lane: preserves targetReadyDisks=1 default and wraps
    // readPreparedPublicImageCache + verify inside withDEntryAccountWorkDisk(db, binding, true, ...).
    const artifactRoot = join(root, 'account-volume-artifacts-pr6');
    const probe = Buffer.from('synthetic probe image pr6');
    const probeSha256 = hash(probe);
    const probePath = join(artifactRoot, '.mount-probe', probeSha256);
    await mkdir(probePath, { recursive: true, mode: 0o700 });
    await writeFile(join(probePath, 'volume.ext4'), probe, { mode: 0o444 });
    const contents = Buffer.alloc(1024 ** 2);
    contents.writeUInt16LE(0xef53, 1024 + 56);
    const template = join(artifactRoot, 'empty-work.ext4');
    await writeFile(template, contents, { mode: 0o444 });
    cfg.native.accountLaunch = {
      artifactRoot,
      probeSha256,
      workTemplate: { path: template, sha256: hash(contents) },
    };
    const database = vi.fn() as unknown as ReturnType<typeof getDatabase>;
    const accountProvider = await createProductionPersonVmProviders(
      signal(),
      undefined,
      { lane: 'account', database },
    );
    expect(accountProvider.diskPool?.targetReadyDisks).toBe(1);

    const accountMount = join(root, 'account-mount');
    await mkdir(join(accountMount, 'microsandbox'), {
      recursive: true,
      mode: 0o700,
    });
    const accountSeed = await seedPublicImageCache(
      cfg.native.publicImageCache,
      image,
      join(accountMount, 'microsandbox'),
      signal(),
    );
    const accountBinding = {
      vmId: randomUUID(),
      personId: randomUUID(),
      organizationId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
    };
    const workDiskCalls: {
      provision: boolean;
      insideVerifyHit: boolean;
      readCacheCalled: boolean;
    }[] = [];
    let currentWorkDiskEntry:
      | {
          provision: boolean;
          insideVerifyHit: boolean;
          readCacheCalled: boolean;
        }
      | undefined;
    source.withWorkDisk.mockImplementation(
      async (
        db: unknown,
        binding: unknown,
        provision: boolean,
        active: AbortSignal,
        operation: (
          scoped: AbortSignal,
          assertCurrent: () => Promise<void>,
        ) => Promise<unknown>,
      ) => {
        expect(db).toBe(database);
        expect(binding).toEqual(accountBinding);
        const record = {
          provision,
          insideVerifyHit: false,
          readCacheCalled: false,
        };
        workDiskCalls.push(record);
        currentWorkDiskEntry = record;
        try {
          return await operation(active, async () => {
            record.insideVerifyHit = true;
          });
        } finally {
          currentWorkDiskEntry = undefined;
        }
      },
    );
    vi.spyOn(
      ApfsPersonVmDisk.prototype,
      'inspectAttachedMount',
    ).mockResolvedValue({
      state: 'attached',
      mount: accountMount,
      disk: { vmId: accountBinding.vmId, tier: 'warm' },
      image: { device: '1', inode: '2' },
    });
    vi.spyOn(
      MacosPersonVmDiskPool.prototype,
      'readPreparedAccountWork',
    ).mockResolvedValue(undefined);
    readCacheSpy.mockImplementationOnce(async (binding, mount) => {
      expect(currentWorkDiskEntry?.provision).toBe(true);
      currentWorkDiskEntry!.readCacheCalled = true;
      expect(binding).toEqual(accountBinding);
      expect(mount).toBe(accountMount);
      return accountSeed;
    });
    const sentinel = new Error('stop-after-cache-verify');
    source.run.mockImplementation(async ({ args }: { args: string[] }) => {
      if (args[0] === '--version') return 'microsandbox 0.7.16';
      if (args[0] === 'list') return '[]';
      if (args[0] === 'create') throw sentinel;
      return '';
    });
    const infoSpy2 = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      await accountProvider.native.prepare(
        accountBinding,
        accountMount,
        signal(),
      );
      await expect(
        accountProvider.native.create(
          accountBinding,
          {
            binding: accountBinding,
            bindingId: randomUUID(),
            gatewayPorts: [],
          },
          signal(),
        ),
      ).rejects.toBe(sentinel);
    } finally {
      infoSpy2.mockRestore();
    }
    const cacheReceiptFenceCalls = workDiskCalls.filter(
      (c) => c.readCacheCalled,
    );
    expect(cacheReceiptFenceCalls).toEqual([
      {
        provision: true,
        insideVerifyHit: true,
        readCacheCalled: true,
      },
    ]);
    expect(accountProvider.native.publicImageCacheReceiptStats()).toEqual({
      hitCount: 1,
      fallbackCount: 0,
      fallbackByReason: {},
    });

    // 3. Industry VM (env/data roles + 8192 MiB) coexists with PR6 seeded OCI
    //    cache fstat receipt hit and propagates org memory tier to memoryGuestPlan.
    const scienceOrgId = randomUUID();
    const ordinaryOrgId = randomUUID();
    const envDisk = Buffer.from('synthetic materials-crystal env ext4');
    const dataDisk = Buffer.from('synthetic materials-sssp data ext4');
    const envSha = hash(envDisk);
    const dataSha = hash(dataDisk);
    const envDir = join(artifactRoot, 'materials-crystal', envSha);
    const dataDir = join(artifactRoot, 'materials-sssp', dataSha);
    await mkdir(envDir, { recursive: true, mode: 0o700 });
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const envPath = join(envDir, 'volume.ext4');
    const dataPath = join(dataDir, 'volume.ext4');
    await writeFile(envPath, envDisk, { mode: 0o444 });
    await writeFile(dataPath, dataDisk, { mode: 0o444 });
    cfg.native.accountLaunch = {
      artifactRoot,
      probeSha256,
      workTemplate: { path: template, sha256: hash(contents) },
      industryVm: {
        artifacts: {
          'materials-crystal': { role: 'env', digest: envSha },
          'materials-sssp': { role: 'data', digest: dataSha },
        },
        industries: {
          'materials-science': {
            memoryMiB: 8192,
            artifacts: ['materials-crystal', 'materials-sssp'],
          },
        },
        organizations: {
          [scienceOrgId]: { industryId: 'materials-science' },
        },
      },
    };
    // Reject non-account lane or insufficient hostVmBudgetMiB for 8 GiB tier.
    await expect(createProductionPersonVmProviders(signal())).rejects.toThrow(
      'PERSON_VM_HOST_CONFIGURATION_UNAVAILABLE',
    );
    const reserve = vi.fn(async () => ({
      signal: signal(),
      assertCurrent: async () => {},
      commitRunning: async () => {},
    }));
    cfg.lifecycle.hostVmBudgetMiB = 8192; // Missing 512 MiB overhead (< 8704).
    await expect(
      createProductionPersonVmProviders(signal(), reserve, {
        lane: 'account',
        database,
      }),
    ).rejects.toThrow('PERSON_VM_HOST_CONFIGURATION_UNAVAILABLE');

    cfg.lifecycle.hostVmBudgetMiB = 8192 + 512;
    const industryProvider = await createProductionPersonVmProviders(
      signal(),
      reserve,
      { lane: 'account', database },
    );
    expect(industryProvider.resolveLaunchProfile(scienceOrgId)).toMatchObject({
      memoryMiB: 8192,
      readOnlyVolumes: [
        {
          artifactId: 'materials-sssp',
          role: 'data',
          guestMount: '/opt/refdata/materials-sssp',
        },
        {
          artifactId: 'materials-crystal',
          role: 'env',
          guestMount: '/opt/science/materials-crystal',
        },
      ],
    });
    expect(industryProvider.resolveLaunchProfile(ordinaryOrgId)).toMatchObject({
      memoryMiB: f.loaded.platform.memoryMiB,
      readOnlyVolumes: [],
    });

    const industryMount = join(root, 'industry-mount');
    await mkdir(join(industryMount, 'microsandbox'), {
      recursive: true,
      mode: 0o700,
    });
    const industrySeed = await seedPublicImageCache(
      cfg.native.publicImageCache,
      image,
      join(industryMount, 'microsandbox'),
      signal(),
    );
    const industryBinding = {
      vmId: randomUUID(),
      personId: randomUUID(),
      organizationId: scienceOrgId,
      instanceId: randomUUID(),
      leaseEpoch: 1,
    };
    source.withWorkDisk.mockImplementation(
      async (
        _db: unknown,
        _binding: unknown,
        _provision: boolean,
        active: AbortSignal,
        operation: (
          scoped: AbortSignal,
          assertCurrent: () => Promise<void>,
        ) => Promise<unknown>,
      ) => operation(active, async () => active.throwIfAborted()),
    );
    vi.spyOn(
      ApfsPersonVmDisk.prototype,
      'inspectAttachedMount',
    ).mockResolvedValue({
      state: 'attached',
      mount: industryMount,
      disk: { vmId: industryBinding.vmId, tier: 'warm' },
      image: { device: '11', inode: '22' },
    });
    readCacheSpy.mockResolvedValueOnce(industrySeed);
    let capturedCreateArgs: string[] = [];
    const industryStop = new Error('stop-industry-after-cache-and-create');
    source.run.mockImplementation(async ({ args }: { args: string[] }) => {
      if (args[0] === '--version') return 'microsandbox 0.7.16';
      if (args[0] === 'list') return '[]';
      if (args[0] === 'create') {
        capturedCreateArgs = [...args];
        throw industryStop;
      }
      return '';
    });
    const infoSpy3 = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      await industryProvider.native.prepare(
        industryBinding,
        industryMount,
        signal(),
      );
      await expect(
        industryProvider.native.create(
          industryBinding,
          {
            binding: industryBinding,
            bindingId: randomUUID(),
            gatewayPorts: [],
          },
          signal(),
        ),
      ).rejects.toBe(industryStop);
      // Verify memoryGuestPlan uses the 8192 MiB tier for the science org.
      await industryProvider.egressInstallation.provisioner.install(
        industryBinding,
        industryMount,
        {
          origin: 'http://127.0.0.1:34568',
          capability: 'synthetic-industry-capability',
        },
        signal(),
      );
      const guestPlan = await industryProvider.memoryGuestPlan(
        industryBinding,
        signal(),
      );
      const memConfig = guestPlan.files.find(
        (file) => file.path === '/run/allrice-command-memory/config.json',
      );
      expect(JSON.parse(memConfig!.contents).platformPhysicalBytes).toBe(
        8192 * 1024 ** 2,
      );
      expect(JSON.parse(memConfig!.contents).policy.physicalBytes).toBe(
        8192 * 1024 ** 2,
      );
    } finally {
      infoSpy3.mockRestore();
      await industryProvider.egressInstallation.close();
    }
    expect(industryProvider.native.publicImageCacheReceiptStats()).toEqual({
      hitCount: 1,
      fallbackCount: 0,
      fallbackByReason: {},
    });
    expect(reserve).toHaveBeenCalledOnce();
    expect(capturedCreateArgs[capturedCreateArgs.indexOf('--memory') + 1]).toBe(
      '8192M',
    );
    expect(
      capturedCreateArgs[capturedCreateArgs.indexOf('--max-memory') + 1],
    ).toBe('8192M');
    expect(capturedCreateArgs).toContain(
      `${envPath}:/opt/science/materials-crystal:format=raw,fstype=ext4,ro,nodev,nosuid`,
    );
    expect(capturedCreateArgs).toContain(
      `${dataPath}:/opt/refdata/materials-sssp:format=raw,fstype=ext4,ro,nodev,nosuid,noexec`,
    );
  } finally {
    for (const dir of [...cacheDirs].sort((a, b) => a.length - b.length))
      await chmod(dir, 0o700);
  }
});
