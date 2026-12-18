/** Synthetic seal boundary and real private files for H2 component tests only. */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readPlatformPersonVmConfiguration } from '@allrice/contracts';
import { readPersonVmDshCommandMemoryControls } from '@allrice/vm-memory/guest-plan';
import { resolveProductionEmployeeRuntimeSettings } from './production-employee-runtime.js';
import type {
  ProductionHostConfiguration,
  readProductionHostConfiguration,
} from './production-config.ts';

export async function productionInputsFixture(directory?: string) {
  // Sibling socket/disk/key roots remain private to this short random root.
  // Keep /tmp spelling: the provider checks this literal socket path.
  const root = directory ?? (await mkdtemp('/tmp/h'));
  const hash = '1'.repeat(64);
  const native = {
    binary: join(root, 'msb'),
    libkrunfw: join(root, 'libkrunfw'),
    agentd: join(root, 'agentd'),
  };
  const artifactChecksums = { binary: '', libkrunfw: '', agentd: '' };
  for (const name of ['binary', 'libkrunfw', 'agentd'] as const) {
    const bytes = Buffer.from(name.repeat(70000));
    await writeFile(native[name], bytes);
    artifactChecksums[name] =
      'sha256:' + createHash('sha256').update(bytes).digest('hex');
  }
  const { files, ...controls } = await readPersonVmDshCommandMemoryControls();
  const hostDirectory = join(await realpath(root), controls.sha256);
  await mkdir(hostDirectory, { mode: 0o700 });
  await Promise.all(
    files.map(({ name, contents, mode }) =>
      writeFile(join(hostDirectory, name), contents, { mode }),
    ),
  );
  const platform = readPlatformPersonVmConfiguration();
  const configuration: ProductionHostConfiguration = {
    version: 1,
    native: {
      ...native,
      artifactChecksums,
      image: `example.test/synthetic-image@sha256:${hash}`,
      readonlyDshDirectory: {
        descriptorPath: join(root, hash, 'descriptor.json'),
        hostDirectory: join(root, hash, 'public'),
        guestDirectory: `/opt/allrice/dsh/${hash}`,
        artifactSha256: hash,
        manifestSha256: hash,
        sealedManifestSha256: hash,
        treeSha256: hash,
      },
      readonlyCommandMemoryDirectory: { hostDirectory, ...controls },
      rootDiskGiB: 8,
      socketRoot: join(root, 's'),
      jobCleanupTimeoutMs: 10000,
    },
    disk: {
      root: join(root, 'disks'),
      keyRoot: join(root, 'keys'),
      capacityGiB: 8,
    },
    memory: {
      persistentDirectory: '/work',
      policyRef: 'synthetic-source-not-a-production-policy',
      policy: {
        physicalBytes: platform.memoryMiB * 1024 ** 2,
        swapBytes: 64,
        dshLowBytes: 1,
        dshSwapMaxBytes: 1,
        commandHighBytes: platform.commandHighBytes,
        commandMaxBytes: platform.commandMaxBytes,
        commandSwapMaxBytes: platform.commandSwapMaxBytes,
        commandOomGroup: 0,
        dshOomScoreAdj: -1,
        commandOomScoreAdj: 1,
      },
    },
    web: {
      terminalEnabled: true,
      nativeMemoryEnabled: false,
      nativeGoalEnabled: false,
      cliPath: `/opt/allrice/dsh/${hash}/cli.mjs`,
      startupTimeoutMs: 10000,
      publicOrigin: 'https://example.test',
    },
    egress: { listenAddress: '127.0.0.1', guestGatewayAddress: '127.0.0.1' },
    lifecycle: {
      leaseTtlMs: 30000,
      activityMaxAgeMs: 10000,
      cleanupTimeoutMs: 10000,
      idleStopEnabled: false,
    },
  };
  const loaded: Awaited<ReturnType<typeof readProductionHostConfiguration>> = {
    configuration,
    platform,
    employeeRuntimeSettings: resolveProductionEmployeeRuntimeSettings(
      configuration.lifecycle,
      platform.employeePortSlots,
    ),
    applicationBuild: Object.freeze({
      sourceSha: 'a'.repeat(40),
      sourceTree: 'b'.repeat(40),
      manifestDigest: `sha256:${hash}`,
    }),
  };
  return { root, loaded };
}
