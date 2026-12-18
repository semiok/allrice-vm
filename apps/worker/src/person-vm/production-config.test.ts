/** Synthetic seal/source double and real private files; no native artifacts run. */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import { readPlatformPersonVmConfiguration } from '@allrice/contracts';
import type { ServiceBuildIdentity } from '@allrice/database';
import { productionInputsFixture } from './production-inputs.fixture.js';
import { createProductionEgressInstallation } from './production-egress.js';
import { createProductionEmployeeRuntime } from './production-employee-runtime.js';
import { verifyProductionPersonVmExecutables } from './production-artifacts.js';
import {
  assertProductionHostMemoryCapacity,
  assertProductionLaunchMemoryBudget,
} from './production-launch-profile.js';

const source = vi.hoisted<{
  build: ReturnType<typeof vi.fn>;
  opened?: (file: FileHandle) => void;
}>(() => ({ build: vi.fn() }));
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof fs>();
  return {
    ...actual,
    async open(...args: Parameters<typeof actual.open>) {
      const file = await actual.open(...args);
      source.opened?.(file);
      return file;
    },
  };
});
vi.mock('@allrice/database', async () => ({
  ...(await import('../../../../packages/database/src/service-build-identity.ts')),
  readServiceBuildIdentity: source.build,
}));
import {
  ProductionHostConfigurationUnavailable,
  parseProductionHostConfiguration,
  readProductionHostConfiguration,
} from './production-config.ts';

const digest = (value: string | Buffer) =>
  'sha256:' + createHash('sha256').update(value).digest('hex');
const hash = '1'.repeat(64);
let root: string, originalArgv: string[];
let build: ServiceBuildIdentity;
const signal = () => new AbortController().signal;
function value() {
  return {
    version: 1,
    native: {
      binary: join(root, 'artifacts/msb'),
      libkrunfw: join(root, 'artifacts/libkrunfw'),
      agentd: join(root, 'artifacts/agentd'),
      artifactChecksums: {
        binary: `sha256:${hash}`,
        libkrunfw: `sha256:${hash}`,
        agentd: `sha256:${hash}`,
      },
      image: `example.test/synthetic-linux@sha256:${hash}`,
      readonlyDshDirectory: {
        descriptorPath: join(root, 'artifacts/descriptor.json'),
        hostDirectory: join(root, 'artifacts/dsh'),
        guestDirectory: '/opt/allrice/dsh/synthetic',
        artifactSha256: hash,
        manifestSha256: hash,
        sealedManifestSha256: hash,
        treeSha256: hash,
      },
      readonlyCommandMemoryDirectory: {
        hostDirectory: join(root, 'artifacts', hash),
        guestDirectory: `/opt/allrice/command-memory/${hash}`,
        sha256: hash,
      },
      rootDiskGiB: 8,
      socketRoot: join(root, 'private/sockets'),
      jobCleanupTimeoutMs: 10000,
    },
    disk: {
      root: join(root, 'private/disks'),
      keyRoot: join(root, 'private/keys'),
      capacityGiB: 8,
    },
    memory: {
      persistentDirectory: '/work',
      policyRef: 'synthetic-explicit-policy-not-platform-approval',
      policy: {
        physicalBytes: 2048 * 1024 ** 2,
        swapBytes: 64,
        dshLowBytes: 1,
        dshSwapMaxBytes: 1,
        commandHighBytes: readPlatformPersonVmConfiguration().commandHighBytes,
        commandMaxBytes: readPlatformPersonVmConfiguration().commandMaxBytes,
        commandSwapMaxBytes:
          readPlatformPersonVmConfiguration().commandSwapMaxBytes,
        commandOomGroup: 0,
        dshOomScoreAdj: -1,
        commandOomScoreAdj: 1,
      },
    },
    web: {
      cliPath: '/opt/allrice/dsh/synthetic/cli.mjs',
      startupTimeoutMs: 10000,
      publicOrigin: 'https://example.test',
      terminalEnabled: true,
      nativeMemoryEnabled: false,
      nativeGoalEnabled: false,
    },
    lifecycle: {
      leaseTtlMs: 30000,
      activityMaxAgeMs: 10000,
      cleanupTimeoutMs: 10000,
      idleStopEnabled: true,
    },
  };
}
async function seal(config: unknown = value(), include = true) {
  const contents = JSON.stringify(config);
  await fs.writeFile(join(root, '.local/person-vm-host.json'), contents, {
    mode: 0o600,
  });
  const files = [
    {
      path: 'apps/worker/dist/index.js',
      scope: 'worker',
      checksum: digest('worker'),
      bytes: 6,
    },
    {
      path: 'apps/web/server.mjs',
      scope: 'web',
      checksum: digest('web'),
      bytes: 3,
    },
    {
      path: 'packages/database/dist/index.js',
      scope: 'graph',
      checksum: digest('db'),
      bytes: 2,
    },
    { path: 'package.json', scope: 'graph', checksum: digest('{}'), bytes: 2 },
    ...(include
      ? [
          {
            path: '.local/person-vm-host.json',
            scope: 'worker',
            checksum: digest(contents),
            bytes: Buffer.byteLength(contents),
          },
        ]
      : []),
  ];
  const body = {
    version: 1,
    environment: 'dev',
    repository: 'semiok/allrice-vm',
    repositoryId: 1469490636,
    sourceSha: 'a'.repeat(40),
    sourceTree: 'b'.repeat(40),
    webBuildId: 'synthetic-build',
    protocols: {
      identity: 1,
      ordinaryConsumer: 1,
      releaseAdmission: 'disabled',
    },
    files,
    workspaceEdges: [],
    nextExternalAliases: [],
  };
  const manifest = { ...body, manifestDigest: digest(JSON.stringify(body)) };
  await fs.writeFile(
    join(root, '.local/dev-build-identity.json'),
    JSON.stringify(manifest),
    { mode: 0o600 },
  );
  build = {
    version: 1,
    environment: 'dev',
    repository: 'semiok/allrice-vm',
    repositoryId: 1469490636,
    service: 'worker',
    mode: 'production',
    sourceSha: body.sourceSha,
    sourceTree: body.sourceTree,
    manifestDigest: manifest.manifestDigest,
    artifactDigest: digest('synthetic-artifact'),
    runtimeGraphDigest: digest('synthetic-graph'),
    webBuildId: body.webBuildId,
    bootId: '00000000-0000-4000-8000-000000000001',
    pid: 1,
    startedAt: '2026-11-22T00:00:00Z',
    nodeVersion: 'synthetic-version',
    protocols: {
      identity: 1,
      ordinaryConsumer: 1,
      releaseAdmission: 'disabled',
    },
  };
  source.build.mockResolvedValue(build);
  return manifest;
}
beforeEach(async () => {
  source.opened = undefined;
  vi.resetAllMocks();
  originalArgv = process.argv;
  root = await fs.realpath(
    await fs.mkdtemp(join(tmpdir(), 'person-vm-host-config-')),
  );
  await fs.mkdir(join(root, 'apps/worker/dist'), { recursive: true });
  await fs.mkdir(join(root, '.local'), { mode: 0o700 });
  await fs.writeFile(join(root, 'apps/worker/dist/index.js'), 'worker');
  process.argv = [
    originalArgv[0] ?? 'node',
    join(root, 'apps/worker/dist/index.js'),
  ];
  await seal();
});
afterEach(async () => {
  process.argv = originalArgv;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

describe('private production Host configuration', () => {
  it('requires the original sealed Host executable bytes', async () => {
    const input = await productionInputsFixture();
    try {
      const native = input.loaded.configuration.native;
      await expect(
        verifyProductionPersonVmExecutables(native, signal()),
      ).resolves.toBeUndefined();
      await fs.appendFile(native.agentd, 'changed after the build seal');
      await expect(
        verifyProductionPersonVmExecutables(native, signal()),
      ).rejects.toThrow('PERSON_VM_ARTIFACTS_UNAVAILABLE');
    } finally {
      await fs.rm(input.root, { recursive: true, force: true });
    }
  });

  it('includes startup overhead in the budget for the maximum industry VM', () => {
    expect(() => assertProductionLaunchMemoryBudget(8192, 8192)).toThrow(
      ProductionHostConfigurationUnavailable,
    );
    expect(() => assertProductionLaunchMemoryBudget(8192, 8704)).not.toThrow();
  });

  it('rejects the same sealed VM budget above physical capacity at launch and release', async () => {
    const original = value();
    const hostVmBudgetMiB = Math.max(
      4608,
      Math.floor(totalmem() / 1024 ** 2) + 1,
    );
    const config = {
      ...original,
      lifecycle: { ...original.lifecycle, hostVmBudgetMiB },
    };
    await seal({ ...config, employeePortSlots: 5 });
    const candidate = parseProductionHostConfiguration(config, 5);
    const running = await readProductionHostConfiguration(signal());
    expect(running.configuration.lifecycle).toEqual(
      candidate.configuration.lifecycle,
    );
    for (const source of [candidate, running])
      expect(() =>
        assertProductionHostMemoryCapacity(
          source.configuration.lifecycle.hostVmBudgetMiB,
        ),
      ).toThrow('PROVIDER_FAILED');
  });

  it.each([1, 20])('uses the sealed employee pool width %s', async (width) => {
    const original = value();
    await seal({ ...original, employeePortSlots: width });
    const result = await readProductionHostConfiguration(signal());
    expect(result.platform.employeePortSlots).toBe(width);
    expect(result.configuration).toEqual(original);
    expect(result.employeeRuntimeSettings).toEqual({
      employeeMaxRunning: Math.min(4, width),
      employeeIdleMs: 1_200_000,
    });
  });

  it.each([
    { employeeMaxRunning: 1, employeeIdleMs: 60_000 },
    { employeeMaxRunning: 20, employeeIdleMs: 86_400_000 },
  ])(
    'reads sealed employee runtime settings and passes the exact values to the pending runtime',
    async (settings) => {
      const original = value();
      await seal({
        ...original,
        employeePortSlots: 20,
        lifecycle: { ...original.lifecycle, ...settings },
      });
      const loaded = await readProductionHostConfiguration(signal());
      expect(loaded.employeeRuntimeSettings).toEqual(settings);
      expect(Object.isFrozen(loaded.employeeRuntimeSettings)).toBe(true);
      expect(
        createProductionEmployeeRuntime(
          loaded.employeeRuntimeSettings,
          loaded.platform.employeePortSlots,
        ),
      ).toMatchObject({
        maxRunning: settings.employeeMaxRunning,
        employeeIdleMs: settings.employeeIdleMs,
      });
    },
  );

  it.each([
    { employeeMaxRunning: 0 },
    { employeeMaxRunning: 1.5 },
    { employeeMaxRunning: '4' },
    { employeeMaxRunning: null },
    { employeeMaxRunning: 6 },
    { employeeMaxRunning: 21 },
    { employeeIdleMs: 59_999 },
    { employeeIdleMs: 60_000.5 },
    { employeeIdleMs: 86_400_001 },
    { employeeIdleMs: '1200000' },
  ])(
    'rejects invalid employee runtime settings in the verified lifecycle seal (%j)',
    async (settings) => {
      const original = value();
      const config = {
        ...original,
        lifecycle: { ...original.lifecycle, ...settings },
      };
      await seal({ ...config, employeePortSlots: 5 });
      expect(() => parseProductionHostConfiguration(config, 5)).toThrow();
      await expect(
        readProductionHostConfiguration(signal()),
      ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
    },
  );

  it.each([0, 21, 1.5, 'private-invalid-input', null])(
    'defaults an invalid sealed width without logging the input',
    async (width) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const original = value();
      await seal({ ...original, employeePortSlots: width });
      const result = await readProductionHostConfiguration(signal());
      expect(result.platform.employeePortSlots).toBe(20);
      expect(result.configuration).toEqual(original);
      expect(warn.mock.calls).toEqual([
        [
          '[person-vm.host-configuration]',
          {
            field: 'employeePortSlots',
            reason: 'invalid_slot_count',
            fallback: 20,
          },
        ],
      ]);
    },
  );

  it('keeps disk preprovision disabled when absent or explicitly off', async () => {
    const read = () => readProductionHostConfiguration(signal());
    expect((await read()).configuration.disk.preprovision).toBeUndefined();
    const config = value();
    await seal({
      ...config,
      disk: { ...config.disk, preprovision: { enabled: false } },
    });
    expect((await read()).configuration.disk.preprovision).toEqual({
      enabled: false,
    });
  });

  it('requires a positive floor and reserve before accepting an enabled disk configuration', async () => {
    const config = value();
    const enabled = {
      enabled: true,
      platform: 'macos',
      minimumFreeBytes: 100,
      reserveBytes: 20,
    };
    const withBudget = (preprovision: unknown) => ({
      ...config,
      native: {
        ...config.native,
        image: `docker.io/library/node@sha256:${hash}`,
        publicImageCache: {
          directory: join(root, 'public', hash),
          manifestSha256: hash,
        },
      },
      disk: { ...config.disk, preprovision },
    });
    await seal(withBudget(enabled));
    expect(
      (await readProductionHostConfiguration(signal())).configuration.disk
        .preprovision,
    ).toEqual(enabled);
    for (const bad of [
      { enabled: true },
      { ...enabled, reserveBytes: 0 },
      { ...enabled, platform: undefined },
      { ...enabled, platform: 'linux' },
    ]) {
      await seal(withBudget(bad));
      const sealedValue = JSON.parse(
        await fs.readFile(join(root, '.local/person-vm-host.json'), 'utf8'),
      ) as unknown;
      expect(() => parseProductionHostConfiguration(sealedValue, 20)).toThrow();
      await expect(
        readProductionHostConfiguration(signal()),
      ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
    }
    await seal({ ...config, disk: { ...config.disk, preprovision: enabled } });
    await expect(
      readProductionHostConfiguration(signal()),
    ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
  });

  it.each([
    '0.0.0.0',
    '::',
    '0:0:0:0:0:0:0:0',
    '0000:0000:0000:0000:0000:0000:0000:0000',
    '0::0',
    '::0.0.0.0',
    '0:0:0:0:0:0:0.0.0.0',
    '::%lo0',
  ])(
    'rejects unspecified egress address %s in either field through the real sealed reader',
    async (address) => {
      for (const field of ['listenAddress', 'guestGatewayAddress'] as const) {
        const egress = {
          listenAddress: '127.0.0.1',
          guestGatewayAddress: '127.0.0.1',
        };
        egress[field] = address;
        await seal({ ...value(), egress });
        await expect(
          readProductionHostConfiguration(signal()),
        ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
      }
    },
  );
  it.each([
    '127.0.0.1',
    '10.0.0.1',
    '203.0.113.9',
    '::1',
    '0:0:0:0:0:0:0:1',
    '2001:db8::1',
    '::ffff:192.0.2.1',
    '::ffff:0.0.0.0',
  ])(
    'preserves valid egress address %s through the real sealed reader without another network policy',
    async (address) => {
      const egress = {
        listenAddress: address,
        guestGatewayAddress: address,
      };
      await seal({ ...value(), egress });
      expect(
        (await readProductionHostConfiguration(signal())).configuration.egress,
      ).toEqual(egress);
    },
  );
  it('preserves the OS zone on listenAddress without changing the guest destination', async () => {
    const egress = {
      listenAddress: 'fe80::1%en0',
      guestGatewayAddress: '127.0.0.1',
    };
    await seal({ ...value(), egress });
    const loaded = await readProductionHostConfiguration(signal());
    expect(loaded.configuration.egress).toEqual(egress);
    const installation = createProductionEgressInstallation(loaded, signal());
    try {
      expect(
        await installation.provisioner.endpoint('synthetic-vm', [], signal()),
      ).toEqual({
        host: 'fe80::1%en0',
        port: 0,
        guestOrigin: 'http://127.0.0.1:0',
      });
    } finally {
      await installation.close();
    }
  });
  it('rejects a scoped guestGatewayAddress in the real sealed reader instead of dropping its interface', async () => {
    await seal({
      ...value(),
      egress: {
        listenAddress: '127.0.0.1',
        guestGatewayAddress: 'fe80::1%en0',
      },
    });
    await expect(
      readProductionHostConfiguration(signal()),
    ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
  });
  it.each([
    ['127.0.0.1', 'http://127.0.0.1:0'],
    ['0:0:0:0:0:0:0:1', 'http://[::1]:0'],
  ])(
    'consumes the sealed guest address %s as endpoint origin %s',
    async (address, origin) => {
      await seal({
        ...value(),
        egress: { listenAddress: '127.0.0.1', guestGatewayAddress: address },
      });
      const loaded = await readProductionHostConfiguration(signal());
      expect(loaded.configuration.egress?.guestGatewayAddress).toBe(address);
      const installation = createProductionEgressInstallation(loaded, signal());
      try {
        expect(
          await installation.provisioner.endpoint('synthetic-vm', [], signal()),
        ).toEqual({
          host: '127.0.0.1',
          port: 0,
          guestOrigin: origin,
        });
      } finally {
        await installation.close();
      }
    },
  );
  it('accepts the H2 component fixture through the real private configuration reader', async () => {
    const f = await productionInputsFixture();
    try {
      await seal(f.loaded.configuration);
      const result = await readProductionHostConfiguration(signal());
      expect(result.configuration).toEqual(f.loaded.configuration);
      expect(result.platform).toBe(f.loaded.platform);
    } finally {
      await fs.rm(f.root, { recursive: true, force: true });
    }
  });
  it.each(['127.0.0.1', '172.16.0.6'])(
    'rejects a sealed manually configured guest Web bind %s',
    async (guestAddress) => {
      const config = value();
      await seal({ ...config, web: { ...config.web, guestAddress } });
      await expect(
        readProductionHostConfiguration(signal()),
      ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
    },
  );

  it('reads only exact measured bytes after the original build verifier succeeds', async () => {
    const result = await readProductionHostConfiguration(signal());
    expect(result.configuration).toEqual(value());
    expect(result.platform).toBe(readPlatformPersonVmConfiguration());
    expect(result.configuration.memory.policy.physicalBytes).toBe(
      result.platform.memoryMiB * 1024 ** 2,
    );
    expect(result.applicationBuild).toEqual({
      sourceSha: build.sourceSha,
      sourceTree: build.sourceTree,
      manifestDigest: build.manifestDigest,
    });
    expect(source.build).toHaveBeenCalledWith('worker');
    expect(result).not.toHaveProperty('verified');
    expect(result).not.toHaveProperty('ready');
  });
  it('enables the terminal by default and honors an explicit sealed opt-out', async () => {
    const config = value();
    await seal({
      ...config,
      web: { ...config.web, terminalEnabled: undefined },
    });
    const defaults = await readProductionHostConfiguration(signal());
    expect(defaults.configuration.web.terminalEnabled).toBe(true);
    await seal({ ...config, web: { ...config.web, terminalEnabled: false } });
    const disabled = await readProductionHostConfiguration(signal());
    expect(disabled.configuration.web.terminalEnabled).toBe(false);
  });
  it('enables native Goal by default and honors sealed overrides', async () => {
    const config = value();
    await seal({
      ...config,
      web: {
        ...config.web,
        nativeMemoryEnabled: undefined,
        nativeGoalEnabled: undefined,
      },
    });
    const defaults = await readProductionHostConfiguration(signal());
    expect(defaults.configuration.web.nativeMemoryEnabled).toBe(false);
    expect(defaults.configuration.web.nativeGoalEnabled).toBe(true);
    await seal({
      ...config,
      web: {
        ...config.web,
        nativeMemoryEnabled: true,
        nativeGoalEnabled: false,
      },
    });
    const enabled = await readProductionHostConfiguration(signal());
    expect(enabled.configuration.web.nativeMemoryEnabled).toBe(true);
    expect(enabled.configuration.web.nativeGoalEnabled).toBe(false);
  });
  it.each([
    { label: 'missing', patch: null },
    {
      label: 'noncanonical host path',
      patch: { hostDirectory: '/release/../' + hash },
    },
    {
      label: 'wrong host directory identity',
      patch: { hostDirectory: '/release/other' },
    },
    {
      label: 'different guest directory identity',
      patch: {
        guestDirectory: '/opt/allrice/command-memory/' + '2'.repeat(64),
      },
    },
    { label: 'noncanonical digest', patch: { sha256: 'F'.repeat(64) } },
    { label: 'unknown field', patch: { executable: '/tmp/untrusted' } },
  ])(
    'rejects $label in the sealed command memory directory',
    async ({ patch }) => {
      const config = value();
      await seal({
        ...config,
        native: {
          ...config.native,
          readonlyCommandMemoryDirectory: patch
            ? { ...config.native.readonlyCommandMemoryDirectory, ...patch }
            : undefined,
        },
      });
      await expect(
        readProductionHostConfiguration(signal()),
      ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
    },
  );

  it.each([
    { label: 'sealed public generation', accepted: true },
    { label: 'non-public registry', accepted: false },
    { label: 'noncanonical generation path', accepted: false },
    { label: 'mismatched manifest pin', accepted: false },
    { label: 'private disk overlap', accepted: false },
  ])('validates an optional OCI cache: $label', async ({ label, accepted }) => {
    const config = value();
    const publicImageCache = {
      directory: join(root, 'artifacts', 'oci', hash),
      manifestSha256: hash,
    };
    if (label === 'noncanonical generation path')
      publicImageCache.directory = root + '/artifacts/../artifacts/oci/' + hash;
    if (label === 'mismatched manifest pin')
      publicImageCache.manifestSha256 = '2'.repeat(64);
    if (label === 'private disk overlap')
      publicImageCache.directory = join(config.disk.root, hash);
    await seal({
      ...config,
      native: {
        ...config.native,
        image:
          label === 'non-public registry'
            ? config.native.image
            : `docker.io/library/node@sha256:${hash}`,
        publicImageCache,
      },
    });
    const loaded = readProductionHostConfiguration(signal());
    if (accepted)
      expect((await loaded).configuration.native.publicImageCache).toEqual(
        publicImageCache,
      );
    else
      await expect(loaded).rejects.toBeInstanceOf(
        ProductionHostConfigurationUnavailable,
      );
  });

  it.each([
    'disk',
    'directory',
    'unsafe-layout',
    'wrong-cli',
    'without-controls',
  ] as const)(
    'reads only an explicitly sealed runtime disk configuration (%s)',
    async (mode) => {
      const config = value();
      const generation = join(root, 'published', hash);
      const disk = {
        diskPath: join(generation, 'runtime.ext4'),
        diskSha256: hash,
        candidatePath: join(
          mode === 'unsafe-layout' ? config.disk.root : generation,
          'candidate.json',
        ),
        candidateSha256: '2'.repeat(64),
        provision: mode === 'directory' ? 'directory' : 'disk',
      };
      await seal({
        ...config,
        native: {
          ...config.native,
          readonlyDshRuntimeDisk: disk,
          readonlyCommandMemoryDirectory:
            mode === 'without-controls'
              ? undefined
              : config.native.readonlyCommandMemoryDirectory,
        },
        web: {
          ...config.web,
          cliPath:
            config.native.readonlyDshDirectory.guestDirectory +
            (mode === 'wrong-cli'
              ? '/other.mjs'
              : '/node_modules/@deepseek-ai/dsh/lib/bin.js'),
        },
      });
      const result = readProductionHostConfiguration(signal());
      if (mode === 'disk' || mode === 'directory')
        expect(
          (await result).configuration.native.readonlyDshRuntimeDisk,
        ).toEqual(disk);
      else
        await expect(result).rejects.toBeInstanceOf(
          ProductionHostConfigurationUnavailable,
        );
    },
  );

  it('uses platform defaults for omitted settings without warning', async () => {
    const input = value();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await seal({
      ...input,
      memory: {
        ...input.memory,
        policy: { ...input.memory.policy, physicalBytes: undefined },
      },
    });
    const result = await readProductionHostConfiguration(signal());
    expect(result.platform).toBe(readPlatformPersonVmConfiguration());
    expect(result.configuration.memory.policy.physicalBytes).toBe(
      2 * 1024 ** 3,
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([undefined, true, false])(
    'defaults person VM idle stop on and honors the sealed setting %s',
    async (idleStopEnabled) => {
      const input = value();
      await seal({
        ...input,
        lifecycle: { ...input.lifecycle, idleStopEnabled },
      });
      const result = await readProductionHostConfiguration(signal());
      expect(result.configuration.lifecycle.idleStopEnabled).toBe(
        idleStopEnabled ?? true,
      );
      expect(result.platform.idleMs).toBe(20 * 60_000);
    },
  );

  it('reads both overrides from a sealed host configuration', async () => {
    const input = value();
    input.memory.policy.physicalBytes = 3 * 1024 ** 3;
    await seal({
      ...input,
      lifecycle: { ...input.lifecycle, idleMs: 30 * 60_000 },
    });
    const result = await readProductionHostConfiguration(signal());
    expect(result.platform).toEqual({
      ...readPlatformPersonVmConfiguration(),
      memoryMiB: 3072,
      idleMs: 30 * 60_000,
    });
    expect(Object.isFrozen(result.platform)).toBe(true);
    expect(result.configuration.memory.policy.physicalBytes).toBe(
      3 * 1024 ** 3,
    );
  });

  it.each([
    {
      physicalBytes: 'private-invalid-value',
      idleMs: 15 * 60_000,
      memoryMiB: 2048,
      minutes: 15,
      field: 'memoryMiB',
      fallback: 2048,
    },
    {
      physicalBytes: 2 * 1024 ** 3 + 1,
      idleMs: 15 * 60_000,
      memoryMiB: 2048,
      minutes: 15,
      field: 'memoryMiB',
      fallback: 2048,
    },
    {
      physicalBytes: 3 * 1024 ** 3,
      idleMs: 1,
      memoryMiB: 3072,
      minutes: 20,
      field: 'idleMs',
      fallback: 20 * 60_000,
    },
  ])('logs and defaults only the invalid $field setting', async (sample) => {
    const input = value();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await seal({
      ...input,
      memory: {
        ...input.memory,
        policy: { ...input.memory.policy, physicalBytes: sample.physicalBytes },
      },
      lifecycle: { ...input.lifecycle, idleMs: sample.idleMs },
    });
    const result = await readProductionHostConfiguration(signal());
    expect(result.platform).toMatchObject({
      memoryMiB: sample.memoryMiB,
      idleMs: sample.minutes * 60_000,
    });
    expect(result.configuration.memory.policy.physicalBytes).toBe(
      sample.memoryMiB * 1024 ** 2,
    );
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'PERSON_VM_PLATFORM_SETTING_INVALID',
      {
        field: sample.field,
        fallback: sample.fallback,
      },
    );
  });
  it.each([
    'commandHighBytes',
    'commandMaxBytes',
    'commandSwapMaxBytes',
  ] as const)(
    'rejects a correctly sealed command policy %s that differs from platform defaults',
    async (field) => {
      const input = value();
      input.memory.policy[field] += field === 'commandMaxBytes' ? 1 : -1;
      await seal(input);
      await expect(
        readProductionHostConfiguration(signal()),
      ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
      expect(
        JSON.parse(
          await fs.readFile(join(root, '.local/person-vm-host.json'), 'utf8'),
        ).memory.policy[field],
      ).toBe(input.memory.policy[field]);
    },
  );
  it.each([
    'commandHighBytes',
    'commandMaxBytes',
    'commandSwapMaxBytes',
  ] as const)(
    'rejects an absent sealed command policy %s without filling a default',
    async (field) => {
      const input = value();
      expect(Reflect.deleteProperty(input.memory.policy, field)).toBe(true);
      await seal(input);
      await expect(
        readProductionHostConfiguration(signal()),
      ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
      expect(
        JSON.parse(
          await fs.readFile(join(root, '.local/person-vm-host.json'), 'utf8'),
        ).memory.policy,
      ).not.toHaveProperty(field);
    },
  );
  it('does not accept private JSON or claimed env SHA without a verified service build', async () => {
    source.build.mockResolvedValue(null);
    vi.stubEnv('ALLRICE_RELEASE_SHA', 'a'.repeat(40));
    await expect(
      readProductionHostConfiguration(signal()),
    ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
  });
  it('keeps the missing configuration default closed instead of inventing values', async () => {
    await fs.unlink(join(root, '.local/person-vm-host.json'));
    await expect(
      readProductionHostConfiguration(signal()),
    ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
  });
  it('requires this exact file in the existing seal rather than trusting its self-description', async () => {
    await seal(value(), false);
    await expect(
      readProductionHostConfiguration(signal()),
    ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
  });
  it('rejects a changed private configuration even when the new JSON remains valid', async () => {
    const changed = value();
    changed.web.publicOrigin = 'https://other.example.test';
    await fs.writeFile(
      join(root, '.local/person-vm-host.json'),
      JSON.stringify(changed),
    );
    await expect(
      readProductionHostConfiguration(signal()),
    ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
  });
  it('rejects a rewritten self-signed manifest that is not the verified build identity', async () => {
    const verified = build;
    const changed = value();
    changed.lifecycle.cleanupTimeoutMs += 1;
    await seal(changed);
    source.build.mockResolvedValue(verified);
    await expect(
      readProductionHostConfiguration(signal()),
    ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
  });
  it.each(['sourceSha', 'sourceTree'] as const)(
    'rejects a different trusted build %s',
    async (field) => {
      source.build.mockResolvedValue({ ...build, [field]: 'f'.repeat(40) });
      await expect(
        readProductionHostConfiguration(signal()),
      ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
    },
  );
  it('cannot read a source entrypoint as a sealed production Worker', async () => {
    const file = join(root, 'worker-source.ts');
    await fs.writeFile(file, 'source');
    process.argv = [originalArgv[0] ?? 'node', file];
    await expect(
      readProductionHostConfiguration(signal()),
    ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
  });
  it('rejects a symlink instead of following a private configuration alias', async () => {
    const target = join(root, 'elsewhere.json');
    await fs.rename(join(root, '.local/person-vm-host.json'), target);
    await fs.symlink(target, join(root, '.local/person-vm-host.json'));
    await expect(
      readProductionHostConfiguration(signal()),
    ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
  });
  it('requires the private file permission, including for checksum-correct bytes', async () => {
    await fs.chmod(join(root, '.local/person-vm-host.json'), 0o644);
    await expect(
      readProductionHostConfiguration(signal()),
    ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
  });
  it('does not fill absent memory policy, artifact pins or ingress from a fixture/default', async () => {
    for (const changed of [
      { ...value(), memory: null },
      {
        ...value(),
        native: { ...value().native, artifactChecksums: undefined },
      },
      { ...value(), web: { ...value().web, publicOrigin: undefined } },
    ]) {
      await seal(changed);
      await expect(
        readProductionHostConfiguration(signal()),
      ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
    }
  });
  it('does not allow request identity or runtime enables in the deployment schema', async () => {
    await seal({ ...value(), personId: 'browser-claim', enabled: true });
    await expect(
      readProductionHostConfiguration(signal()),
    ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
  });
  it('keeps keys, disk and sockets in independent private roots', async () => {
    const changed = value();
    changed.disk.keyRoot = join(changed.disk.root, 'keys');
    await seal(changed);
    await expect(
      readProductionHostConfiguration(signal()),
    ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
  });
  it('rejects an invalid guest policy and credential-bearing ingress', async () => {
    const changed = value();
    changed.memory.policy.commandHighBytes =
      changed.memory.policy.commandMaxBytes + 1;
    changed.web.publicOrigin = 'https://private:credential@example.test';
    await seal(changed);
    await expect(
      readProductionHostConfiguration(signal()),
    ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
  });
  it('withholds validated configuration when cancellation arrives during the actual file close', async () => {
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((done) => {
      enter = done;
    });
    const gate = new Promise<void>((done) => {
      release = done;
    });
    let closed = false,
      settled = false;
    let close: MockInstance<FileHandle['close']> | undefined;
    source.opened = (file) => {
      const closeFile = file.close.bind(file);
      close = vi.spyOn(file, 'close').mockImplementation(async () => {
        enter();
        await gate;
        await closeFile();
        closed = true;
      });
    };
    const abort = new AbortController(),
      reason = Error('cancel actual close');
    const outcome = readProductionHostConfiguration(abort.signal).then(
      () => {
        settled = true;
        return null;
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
    try {
      await entered;
      abort.abort(reason);
      await turn();
      expect(settled).toBe(false);
      expect(closed).toBe(false);
      expect(close).toHaveBeenCalledOnce();
    } finally {
      release();
      expect(await outcome).toBe(reason);
    }
    expect(closed).toBe(true);
  });
  it('joins the actual open/read/close before returning cancellation', async () => {
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((done) => {
      enter = done;
    });
    const gate = new Promise<void>((done) => {
      release = done;
    });
    let close: MockInstance<FileHandle['close']> | undefined;
    source.opened = (file) => {
      const read = file.readFile.bind(file);
      close = vi.spyOn(file, 'close');
      vi.spyOn(file, 'readFile').mockImplementation(async () => {
        enter();
        await gate;
        return read();
      });
    };
    const abort = new AbortController(),
      reason = Error('cancel private read');
    let settled = false;
    const outcome = readProductionHostConfiguration(abort.signal).then(
      () => {
        settled = true;
        return null;
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
    try {
      await entered;
      abort.abort(reason);
      await turn();
      expect(settled).toBe(false);
      expect(close).not.toHaveBeenCalled();
    } finally {
      release();
      expect(await outcome).toBe(reason);
    }
    expect(close).toHaveBeenCalledOnce();
  });
  it('accepts sealed industryVm policy and rejects invalid roles, tiers, or dangling refs', async () => {
    const orgId = '11111111-1111-4aaa-8bbb-111111111111';
    const baseAccountLaunch = {
      artifactRoot: join(root, 'private/artifacts'),
      probeSha256: 'e'.repeat(64),
      workTemplate: {
        path: join(root, 'private/artifacts/empty-work.ext4'),
        sha256: 'd'.repeat(64),
      },
    };
    const validIndustryVm = {
      artifacts: {
        'materials-crystal': { role: 'env' as const, digest: 'a'.repeat(64) },
        'materials-sssp': { role: 'data' as const, digest: 'b'.repeat(64) },
      },
      industries: {
        'materials-science': {
          memoryMiB: 4096,
          artifacts: ['materials-crystal', 'materials-sssp'],
        },
      },
      organizations: {
        [orgId]: { industryId: 'materials-science', memoryMiB: 8192 },
      },
    };
    const valid = value();
    const sealed = {
      ...valid,
      native: {
        ...valid.native,
        accountLaunch: {
          ...baseAccountLaunch,
          industryVm: validIndustryVm,
        },
      },
    };
    await seal(sealed);
    const parsed = await readProductionHostConfiguration(signal());
    expect(parsed.configuration.native.accountLaunch?.industryVm).toEqual(
      validIndustryVm,
    );
    expect(
      parseProductionHostConfiguration(
        sealed,
        parsed.platform.employeePortSlots,
      ).configuration.native.accountLaunch,
    ).toEqual(parsed.configuration.native.accountLaunch);
    expect(() =>
      parseProductionHostConfiguration(
        {
          ...valid,
          native: {
            ...valid.native,
            accountLaunch: {
              ...baseAccountLaunch,
              workTemplate: {
                ...baseAccountLaunch.workTemplate,
                path: join(root, 'other/empty-work.ext4'),
              },
            },
          },
        },
        parsed.platform.employeePortSlots,
      ),
    ).toThrow();

    const invalidCases = [
      {
        ...validIndustryVm,
        artifacts: {
          'materials-crystal': { role: 'exec', digest: 'a'.repeat(64) },
        },
      },
      {
        ...validIndustryVm,
        industries: {
          'materials-science': {
            memoryMiB: 16385,
            artifacts: ['materials-crystal'],
          },
        },
      },
      {
        ...validIndustryVm,
        industries: {
          'materials-science': {
            memoryMiB: 4096,
            artifacts: ['missing-artifact'],
          },
        },
      },
      {
        ...validIndustryVm,
        industries: {
          'materials-science': {
            memoryMiB: 4096,
            artifacts: ['materials-crystal', 'materials-crystal'],
          },
        },
      },
      {
        ...validIndustryVm,
        organizations: {
          [orgId]: { industryId: 'unknown-industry' },
        },
      },
      {
        ...validIndustryVm,
        organizations: {
          [orgId]: { industryId: 'materials-science' },
          [orgId.toUpperCase()]: {
            industryId: 'materials-science',
            memoryMiB: 4096,
          },
        },
      },
    ];
    for (const bad of invalidCases) {
      await seal({
        ...value(),
        native: {
          ...value().native,
          accountLaunch: {
            ...baseAccountLaunch,
            industryVm: bad,
          },
        },
      });
      await expect(
        readProductionHostConfiguration(signal()),
      ).rejects.toBeInstanceOf(ProductionHostConfigurationUnavailable);
    }
  });
});
