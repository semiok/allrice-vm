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
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import {
  observeRestoredRootDisk,
  rebindRestoredRootDisk,
} from './restore-disk-inventory.ts';
import { readRetainedLegacyPersonVmRootDisk } from './retained-root-disk.ts';

it('rebinds a restored flat root exactly once and refuses a foreign or partially restored path', async () => {
  const mount = await realpath(
    await mkdtemp(join(tmpdir(), 'allrice-root-rebind-')),
  );
  try {
    const scope = {
      vmId: randomUUID(),
      organizationId: randomUUID(),
      personId: randomUUID(),
    };
    const layout = {
      sourceMount: '/source/disks/mounts/' + scope.vmId,
      targetMount: '/target/disks/mounts/' + scope.vmId,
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
    await writeFile(path, JSON.stringify(original, null, 2), { mode: 0o600 });
    const signal = AbortSignal.timeout(5_000);
    const proof = await observeRestoredRootDisk(mount, scope, layout, signal);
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
    await rebindRestoredRootDisk({ ...args, verifyOnly: false });
    await rebindRestoredRootDisk({ ...args, verifyOnly: true });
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
