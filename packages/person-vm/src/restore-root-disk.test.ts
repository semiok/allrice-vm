import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import {
  observeRestoredRootDisk,
  rebindRestoredRootDisk,
  observeRestoredMicrosandboxConfig,
  rebindRestoredMicrosandboxConfig,
} from './restore-disk-inventory.ts';
import {
  readRetainedMicrosandboxConfiguration,
  retainedMicrosandboxConfigurationBytes,
} from './microsandbox.ts';
import { readRetainedLegacyPersonVmRootDisk } from './retained-root-disk.ts';
import { prepareWebEndpoints } from './web-endpoints.ts';

it('resumes cross-host root and Microsandbox rebinding after an interrupted publication', async () => {
  const mount = await realpath(
    await mkdtemp(join(tmpdir(), 'allrice-root-rebind-')),
  );
  try {
    const scope = {
      vmId: randomUUID(),
      organizationId: randomUUID(),
      personId: randomUUID(),
    };
    const native = (host: string, release = 'a'.repeat(64)) => {
      const root = join('/', host, 'releases', release, 'native');
      return {
        binary: join(root, 'bin/msb'),
        libkrunfw: join(root, 'lib/libkrunfw.so'),
        agentd: join(root, 'bin/agentd'),
        socketRoot: '/tmp/' + host[0] + scope.vmId.slice(0, 3),
        rootDiskGiB: 8,
      };
    };
    const layout = {
      sourceMount: '/source/disks/mounts/' + scope.vmId,
      targetMount: '/target/disks/mounts/' + scope.vmId,
      source: native('source'),
      target: native('target'),
    };
    const relative = join(
      'microsandbox',
      'sandboxes',
      'allrice-' + scope.vmId,
      'rootfs.raw',
    );
    const localRoot = join(mount, relative);
    const path = join(dirname(localRoot), 'root-disk.json');
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(localRoot, 'disk bytes', { mode: 0o600 });
    await mkdir(join(mount, 'host-home'), { mode: 0o700 });
    const configPath = join(mount, 'msb-config.json');
    const memoryMiB = 8192;
    const previous = native('source', 'b'.repeat(64));
    const sourceConfig = retainedMicrosandboxConfigurationBytes(
      previous,
      join(previous.socketRoot, scope.vmId),
      join(layout.sourceMount, 'microsandbox'),
      memoryMiB,
    );
    await writeFile(configPath, sourceConfig, { mode: 0o600 });
    const original = {
      schema: 'microsandbox.runtime-root-disk/1',
      volume_id: 'vol_' + 'b'.repeat(32),
      layout: 'flat-root',
      device_id: 'vda',
      published_generation: 4,
      layers: [
        {
          layer_id: 'layer_' + 'a'.repeat(32),
          path: join(layout.sourceMount, relative),
          format: 'raw',
          integrity_root: null,
        },
      ],
    };
    const signal = AbortSignal.timeout(5_000);
    const { personId, organizationId } = scope;
    const roster = { personId, organizationId, entries: [] };
    await prepareWebEndpoints({
      directory: join(mount, 'microsandbox'),
      binding: { ...scope, instanceId: randomUUID(), leaseEpoch: 1 },
      roster: {
        ...roster,
        digest:
          'sha256:' +
          createHash('sha256').update(JSON.stringify(roster)).digest('hex'),
      },
      state: 'absent',
      employeePortSlots: 1,
      signal,
    });
    await expect(
      observeRestoredRootDisk(mount, scope, layout, signal),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await writeFile(path, JSON.stringify(original, null, 2), { mode: 0o600 });
    const proof = await observeRestoredRootDisk(mount, scope, layout, signal);
    const foreign = {
      ...native('foreign', 'b'.repeat(64)),
      socketRoot: previous.socketRoot,
    };
    await writeFile(
      configPath,
      retainedMicrosandboxConfigurationBytes(
        foreign,
        join(foreign.socketRoot, scope.vmId),
        join(layout.sourceMount, 'microsandbox'),
        memoryMiB,
      ),
    );
    await expect(
      observeRestoredMicrosandboxConfig(mount, scope.vmId, layout, signal),
    ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
    await writeFile(configPath, sourceConfig);
    const configProof = await observeRestoredMicrosandboxConfig(
      mount,
      scope.vmId,
      layout,
      signal,
    );
    const configStopped = vi.fn(async () => {});
    const configArgs = {
      mount,
      vmId: scope.vmId,
      layout,
      signal,
      proof: configProof,
      assertStopped: configStopped,
    };
    const stopped = vi.fn(async () => {});
    const args = {
      mount,
      scope,
      layout,
      signal,
      proof,
      assertStopped: stopped,
    };
    await expect(
      rebindRestoredRootDisk({ ...args, verifyOnly: true }),
    ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
    stopped.mockRejectedValueOnce(
      Error('injected interruption before publication'),
    );
    await expect(
      rebindRestoredRootDisk({ ...args, verifyOnly: false }),
    ).rejects.toThrow('injected interruption');
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(original);
    await rebindRestoredRootDisk({ ...args, verifyOnly: false });
    configStopped.mockRejectedValueOnce(
      Error('interrupted between the two documents'),
    );
    await expect(
      rebindRestoredMicrosandboxConfig({ ...configArgs, verifyOnly: false }),
    ).rejects.toThrow('interrupted between the two documents');
    expect(await readFile(configPath, 'utf8')).toBe(sourceConfig);
    await expect(
      rebindRestoredMicrosandboxConfig({ ...configArgs, verifyOnly: true }),
    ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
    await rebindRestoredRootDisk({ ...args, verifyOnly: false });
    await rebindRestoredMicrosandboxConfig({
      ...configArgs,
      verifyOnly: false,
    });
    await rebindRestoredMicrosandboxConfig({
      ...configArgs,
      verifyOnly: false,
    });
    await rebindRestoredRootDisk({ ...args, verifyOnly: true });
    await rebindRestoredMicrosandboxConfig({ ...configArgs, verifyOnly: true });
    expect(configStopped).toHaveBeenCalledTimes(2);
    expect(
      await readRetainedMicrosandboxConfiguration(
        scope,
        mount,
        layout.targetMount,
        { ...layout.target, memoryMiB, restartMemoryEnabled: false },
        true,
      ),
    ).toMatchObject({
      paths: { home: join(layout.target.socketRoot, scope.vmId) },
    });
    const reboundConfig = JSON.parse(await readFile(configPath, 'utf8'));
    expect(reboundConfig.paths).toMatchObject({
      msb: layout.target.binary,
      libkrunfw: layout.target.libkrunfw,
      agentd: layout.target.agentd,
      sandboxes: join(layout.targetMount, 'microsandbox', 'sandboxes'),
      cache: join(layout.target.socketRoot, scope.vmId, 'cache'),
    });
    expect(reboundConfig.sandbox_defaults.memory_mib).toBe(memoryMiB);
    await writeFile(
      configPath,
      JSON.stringify({
        ...reboundConfig,
        paths: { ...reboundConfig.paths, sandboxes: '/foreign/sandboxes' },
      }),
    );
    await expect(
      rebindRestoredMicrosandboxConfig({ ...configArgs, verifyOnly: false }),
    ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
    expect(stopped).toHaveBeenCalledTimes(2);
    const target = join(layout.targetMount, relative);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
      ...original,
      layers: [{ ...original.layers[0], path: target }],
    });
    expect(
      await readRetainedLegacyPersonVmRootDisk(
        mount,
        layout.targetMount,
        scope,
        signal,
      ),
    ).toBe(localRoot);
    expect(await readFile(localRoot, 'utf8')).toBe('disk bytes');
    await writeFile(
      path,
      JSON.stringify({
        ...original,
        layers: [{ ...original.layers[0], path: '/foreign/rootfs.raw' }],
      }),
    );
    await expect(
      rebindRestoredRootDisk({ ...args, verifyOnly: false }),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    await rm(path);
    await symlink(localRoot, path);
    await expect(
      rebindRestoredRootDisk({ ...args, verifyOnly: false }),
    ).rejects.toBeDefined();
  } finally {
    await rm(mount, { recursive: true, force: true });
  }
});
