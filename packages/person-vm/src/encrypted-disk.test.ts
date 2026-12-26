import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { zstdCompressSync } from 'node:zlib';
import {
  lstat,
  link,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import type * as fs from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApfsPersonVmDisk, FilePersonVmKeyStore } from './encrypted-disk.ts';
import { runCommand, type Command, type CommandRunner } from './process.ts';
import { ACCOUNT_WORK_DISK_NAME } from './readonly-artifact.ts';
import {
  fixtureVolumeUuid,
  signal,
  syntheticApfsRunner,
} from './test-support.ts';

const boot = vi.hoisted(() => ({
  device: undefined as ((path: string) => bigint) | undefined,
}));
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof fs>();
  function observed<T extends { dev: number | bigint }>(stat: T, path: string) {
    const device = boot.device?.(path);
    if (device !== undefined)
      stat.dev = typeof stat.dev === 'bigint' ? device : Number(device);
    return stat;
  }
  return {
    ...actual,
    async lstat(...args: Parameters<typeof actual.lstat>) {
      return observed(await actual.lstat(...args), String(args[0]));
    },
    async stat(...args: Parameters<typeof actual.stat>) {
      return observed(await actual.stat(...args), String(args[0]));
    },
    async open(...args: Parameters<typeof actual.open>) {
      const file = await actual.open(...args);
      const stat = file.stat.bind(file);
      file.stat = new Proxy(stat, {
        apply: async (read, _this, options) =>
          observed(await Reflect.apply(read, file, options), String(args[0])),
      });
      return file;
    },
  };
});

const temporary: string[] = [];
afterEach(async () => {
  boot.device = undefined;
  for (const path of temporary.splice(0))
    await rm(path, { recursive: true, force: true });
});
async function directory() {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'ar-disk-')));
  temporary.push(path);
  return path;
}
const hash = (value: Buffer) =>
  createHash('sha256').update(value).digest('hex');

async function rebootFixture(
  version: 1 | 2,
  fsck?: CommandRunner,
  readonlyWorkDisk?: string,
) {
  const root = await directory();
  const volume = join(root, 'volume');
  const keys = new FilePersonVmKeyStore(join(root, 'keys'));
  const ref = { vmId: randomUUID(), tier: 'warm' as const };
  let correctKey: string;
  let attached: string | undefined;
  let attachArgs: readonly string[] | undefined;
  let encrypted = true;
  let volumeUuid = fixtureVolumeUuid;
  const runner = syntheticApfsRunner(
    async (command) => {
      const { executable, args, input } = command;
      if (executable.endsWith('/e2fsck')) {
        if (!fsck) throw Error('unexpected work disk recovery');
        return fsck(command);
      }
      if (executable.endsWith('/plutil')) return Buffer.from(input!).toString();
      if (args[0] === 'create') {
        correctKey = hash(Buffer.from(input!));
        await writeFile(args.at(-1)!, 'synthetic image');
      }
      if (args[0] === 'imageinfo' || args[0] === 'attach') {
        if (hash(Buffer.from(input!)) !== correctKey)
          throw Error('synthetic wrong key');
        if (args[0] === 'imageinfo')
          return JSON.stringify({ Properties: { Encrypted: encrypted } });
        attached = args.at(-1);
        attachArgs = args;
        if (readonlyWorkDisk && args.includes('-readonly'))
          await link(readonlyWorkDisk, join(attached!, ACCOUNT_WORK_DISK_NAME));
      }
      if (args[0] === 'detach') {
        if (readonlyWorkDisk && attached && attachArgs?.includes('-readonly'))
          await unlink(join(attached, ACCOUNT_WORK_DISK_NAME));
        attached = undefined;
      }
      if (args[0] === 'info')
        return JSON.stringify({
          images: attached
            ? [
                {
                  'image-path': image,
                  'system-entities': [{ 'mount-point': attached }],
                },
              ]
            : [],
        });
      return '';
    },
    () => volumeUuid,
  );
  const provider = () =>
    new ApfsPersonVmDisk({ root: volume, keys, capacityGiB: 1, runner });
  const disk = provider();
  const { manifest, image } = disk.poolFiles(ref);
  let device = 16777234n;
  let foreignPath: string | undefined;
  boot.device = (path) => (path === foreignPath ? 16777231n : device);
  const created = (await disk.create(ref, signal()))!;
  expect(created.device).toBe('16777234');
  const stable = {
    version: 2,
    vmId: ref.vmId,
    volumeUuid,
    inode: created.inode,
  };
  expect(JSON.parse(await readFile(manifest, 'utf8'))).toEqual(stable);
  const receipt =
    version === 1
      ? {
          version,
          vmId: ref.vmId,
          device: created.device,
          inode: created.inode,
        }
      : stable;
  await writeFile(manifest, JSON.stringify(receipt));
  const reviewed = await disk.inspectDeletionTarget(ref.vmId, signal());
  expect(reviewed.state).toBe('ready');
  device = 16777229n;
  expect(await lstat(image, { bigint: true })).toMatchObject({
    dev: device,
    ino: BigInt(created.inode),
  });
  return {
    root,
    ref,
    image,
    key: keys.filePath(ref.vmId),
    keys,
    manifest,
    receipt,
    reviewed,
    provider,
    disk,
    lastAttach: () => attachArgs,
    setForeign(path: string) {
      foreignPath = path;
    },
    setMounted(mount: string) {
      attached = mount;
    },
    setUnencrypted() {
      encrypted = false;
    },
    remount(otherVolumeUuid = fixtureVolumeUuid) {
      device = 16777228n;
      volumeUuid = otherVolumeUuid;
    },
  };
}

const ext4Tools = [
  '/opt/homebrew/opt/e2fsprogs/sbin',
  '/usr/local/opt/e2fsprogs/sbin',
  '/usr/sbin',
  '/sbin',
].find((directory) => existsSync(join(directory, 'mke2fs')));

it.skipIf(process.platform === 'darwin' && !ext4Tools)(
  'replays a real ext4 journal in place before detaching a retained disk',
  async () => {
    const fsck = vi.fn(runCommand);
    const f = await rebootFixture(2, fsck);
    const mount = await f.disk.attach(f.ref, signal());
    const work = join(mount, ACCOUNT_WORK_DISK_NAME);
    const debugfs = join(ext4Tools!, 'debugfs');
    const stats = () =>
      execFileSync(debugfs, ['-R', 'stats', work], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    execFileSync(join(ext4Tools!, 'mke2fs'), [
      '-q',
      '-F',
      '-t',
      'ext4',
      work,
      '4096',
    ]);
    const { ino } = await lstat(work, { bigint: true });
    expect(stats()).toMatch(/Filesystem state:\s+clean/);
    await f.disk.detach(f.ref, signal());
    expect(fsck).not.toHaveBeenCalled();

    await f.disk.attach(f.ref, signal());
    execFileSync(debugfs, ['-w', '-R', 'feature needs_recovery', work], {
      stdio: 'pipe',
    });
    expect(stats()).toMatch(/Filesystem features:.*\bneeds_recovery\b/);
    const onDetached = vi.fn(async () => {});
    fsck.mockResolvedValueOnce('');
    await expect(
      f.disk.detach(f.ref, signal(), onDetached),
    ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
    expect(onDetached).not.toHaveBeenCalled();
    expect(await f.disk.verifyAttachedMount(f.ref, signal())).toBe(mount);
    fsck.mockClear();

    const detaching = AbortSignal.timeout(10_000);
    await f.disk.detach(f.ref, detaching, onDetached);
    expect(onDetached).toHaveBeenCalledExactlyOnceWith(mount);
    expect(fsck).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ args: ['-p', work], signal: detaching }),
    );
    expect(await f.disk.verifyAttachedMount(f.ref, signal())).toBeNull();
    expect((await lstat(work, { bigint: true })).ino).toBe(ino);
    expect(stats()).not.toMatch(/Filesystem features:.*\bneeds_recovery\b/);
    expect(stats()).toMatch(/Filesystem state:\s+clean/);
  },
);

it.skipIf(!ext4Tools).each(['.jsonl', '.jsonl.zstd'])(
  'reads %s session bytes from a clean work disk through a read-only attach',
  async (extension) => {
    const root = await directory();
    const work = join(root, 'work.ext4');
    const files = join(root, 'files');
    const filename = 'session' + extension;
    const journalPath = ['thread', filename];
    const directoryLeaf = 'directory' + extension;
    const linkedLeaf = 'link' + extension;
    const target = join(
      files,
      '.allrice-host-private',
      'dsh',
      'sessions',
      ...journalPath,
    );
    const plain = Buffer.from('{"type":"test","id":"session"}\n');
    const bytes = extension === '.jsonl.zstd' ? zstdCompressSync(plain) : plain;
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes);
    await mkdir(join(dirname(target), directoryLeaf));
    await symlink(filename, join(dirname(target), linkedLeaf));
    execFileSync(
      join(ext4Tools!, 'mke2fs'),
      ['-q', '-F', '-t', 'ext4', '-d', files, work, '4096'],
      { stdio: 'ignore' },
    );
    const before = hash(await readFile(work));
    const f = await rebootFixture(2, undefined, work);
    const assertStopped = vi.fn(async () => {});
    await expect(
      f.disk.inspectWorkDiskObject(f.ref, {
        journalPath,
        assertStopped,
        signal: signal(),
      }),
    ).resolves.toEqual(bytes);
    expect(assertStopped).toHaveBeenCalledTimes(2);
    expect(f.lastAttach()).toContain('-readonly');
    expect(hash(await readFile(work))).toBe(before);
    await expect(lstat(f.lastAttach()!.at(-1)!)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      f.disk.inspectWorkDiskObject(f.ref, {
        journalPath: ['thread', 'session' + extension + '.tmp'],
        assertStopped,
        signal: signal(),
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    expect(assertStopped).toHaveBeenCalledTimes(2);
    await expect(
      f.disk.inspectWorkDiskObject(f.ref, {
        journalPath: ['thread', 'missing' + extension],
        assertStopped,
        signal: signal(),
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      f.disk.inspectWorkDiskObject(f.ref, {
        journalPath: ['missing', filename],
        assertStopped,
        signal: signal(),
      }),
    ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
    for (const leaf of [directoryLeaf, linkedLeaf]) {
      await expect(
        f.disk.inspectWorkDiskObject(f.ref, {
          journalPath: ['thread', leaf],
          assertStopped,
          signal: signal(),
        }),
      ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
    }
    expect(hash(await readFile(work))).toBe(before);
    await expect(lstat(f.lastAttach()!.at(-1)!)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  },
);

it('rejects an ext4 error state and permits an explicit erase to detach it', async () => {
  const f = await rebootFixture(2);
  const mount = await f.disk.attach(f.ref, signal());
  const work = join(mount, ACCOUNT_WORK_DISK_NAME);
  const image = Buffer.alloc(2048);
  image.writeUInt16LE(0xef53, 1024 + 0x38);
  image.writeUInt16LE(0x0003, 1024 + 0x3a); // EXT2_VALID_FS | EXT2_ERROR_FS
  await writeFile(work, image);

  await expect(f.disk.detach(f.ref, signal())).rejects.toMatchObject({
    code: 'CLEANUP_INCOMPLETE',
  });
  expect(await f.disk.verifyAttachedMount(f.ref, signal())).toBe(mount);
  await f.disk.detach(f.ref, signal(), undefined, {
    skipWorkDiskRecovery: true,
  });
  expect(await f.disk.verifyAttachedMount(f.ref, signal())).toBeNull();
  expect(await readFile(work)).toEqual(image);
});

it.each([
  ['short', Buffer.from('pg-work-ext4')],
  ['2048-byte', Buffer.alloc(2048)],
] as const)(
  'detaches a %s non-ext4 work disk placeholder without changing its bytes',
  async (_, contents) => {
    const fsck = vi.fn(runCommand);
    const f = await rebootFixture(2, fsck);
    const mount = await f.disk.attach(f.ref, signal());
    const work = join(mount, ACCOUNT_WORK_DISK_NAME);
    await writeFile(work, contents);
    await f.disk.detach(f.ref, signal());
    expect(fsck).not.toHaveBeenCalled();
    expect(await readFile(work)).toEqual(contents);
  },
);

it('leaves the mount attached when the work disk path is a symlink', async () => {
  const f = await rebootFixture(2);
  const mount = await f.disk.attach(f.ref, signal());
  await symlink(f.image, join(mount, ACCOUNT_WORK_DISK_NAME));
  await expect(f.disk.detach(f.ref, signal())).rejects.toMatchObject({
    code: 'CLEANUP_INCOMPLETE',
  });
  expect(await f.disk.verifyAttachedMount(f.ref, signal())).toBe(mount);
});

it('opens the exact retained image readonly and joins cleanup when inspection fails', async () => {
  const f = await rebootFixture(2);
  let releaseMount: string | undefined;
  await expect(
    f.disk.withReleaseReadOnlyMount(
      f.ref,
      signal(),
      async (mount, actual, receipt) => {
        releaseMount = mount;
        expect(f.lastAttach()).toContain('-readonly');
        expect(f.lastAttach()).toContain(f.image);
        expect(actual.inode).toBe(f.receipt.inode);
        expect(receipt.volumeUuid).toBe(fixtureVolumeUuid);
        throw Error('capture bytes differ');
      },
    ),
  ).rejects.toThrow('capture bytes differ');
  await expect(lstat(releaseMount!)).rejects.toMatchObject({ code: 'ENOENT' });
  const official = await f.disk.attach(f.ref, signal());
  await expect(
    f.disk.withReleaseReadOnlyMount(f.ref, signal(), async () => {
      throw Error('an attached Writer image must not be read');
    }),
  ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
  expect(await f.disk.verifyAttachedMount(f.ref, signal())).toBe(official);
  await f.disk.detach(f.ref, signal());
});

it('opens a retained disk after recovering only its private resign mount', async () => {
  const f = await rebootFixture(2);
  const operation = randomUUID();
  const mount = join(
    f.root,
    'volume',
    '.resign-' + operation + '-' + f.ref.vmId,
  );
  await mkdir(mount, { mode: 0o700 });
  f.setMounted(mount);
  const opened: string[] = [];
  await expect(
    f.disk.withReleaseReadOnlyMount(f.ref, signal(), async () => 'read'),
  ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
  await expect(
    f.disk.withReleaseReadOnlyMount(
      f.ref,
      signal(),
      async (point) => {
        opened.push(point);
        expect(f.lastAttach()).toContain('-readonly');
        await expect(lstat(mount)).rejects.toMatchObject({ code: 'ENOENT' });
        return 'read';
      },
      {
        assertResignStopped: async () => {
          expect(opened).toEqual([]);
          expect((await lstat(mount)).isDirectory()).toBe(true);
        },
      },
    ),
  ).resolves.toBe('read');
  expect(opened).toHaveLength(1);

  const official = await f.disk.attach(f.ref, signal());
  await expect(
    f.disk.withReleaseReadOnlyMount(f.ref, signal(), async () => 'read', {
      assertResignStopped: async () => {},
    }),
  ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
  expect(await f.disk.verifyAttachedMount(f.ref, signal())).toBe(official);
  await f.disk.detach(f.ref, signal());
});

it.each([1, 2] as const)(
  'opens a v%i formal disk after st_dev changes and preserves its erase identity',
  async (version) => {
    const f = await rebootFixture(version);
    const after = f.provider();
    expect(await after.inspect(f.ref.vmId, signal())).toEqual({
      state: 'ready',
      disk: f.ref,
    });
    expect(JSON.parse(await readFile(f.manifest, 'utf8'))).toEqual(f.receipt);
    const observed = await after.inspectMount(f.ref, signal());
    expect(observed).toEqual({
      state: 'absent',
      image: { device: '16777229', inode: f.receipt.inode },
      imageReceipt: {
        volumeUuid: fixtureVolumeUuid,
        inode: f.receipt.inode,
        ...(version === 1 && { legacyDevice: '16777234' }),
      },
    });
    const mount = await after.attach(f.ref, signal());
    const stable = JSON.parse(await readFile(f.manifest, 'utf8'));
    expect(stable).toEqual({
      version: 2,
      vmId: f.ref.vmId,
      volumeUuid: fixtureVolumeUuid,
      inode: f.receipt.inode,
      ...(version === 1 && { legacyDevice: '16777234' }),
    });
    expect(await f.provider().verifyAttachedMount(f.ref, signal())).toBe(mount);
    await after.detach(f.ref, signal());
    f.remount();
    expect(await after.inspectDeletionTarget(f.ref.vmId, signal())).toEqual(
      f.reviewed,
    );
    if (f.reviewed.state !== 'ready') throw Error('missing reviewed disk');
    const erasing = f.reviewed.identitySha256!;
    // Simulate interruption after the authorized image unlink and before the
    // manifest and key are removed, then resume using the pre-reboot audit hash.
    const originalDelete = f.keys.delete.bind(f.keys);
    f.keys.delete = async () => {
      throw Error('synthetic interrupted key unlink');
    };
    try {
      await expect(
        after.delete(f.ref, signal(), {
          identitySha256: erasing,
          beforeErase: async () => {},
        }),
      ).rejects.toThrow('synthetic interrupted key unlink');
    } finally {
      f.keys.delete = originalDelete;
    }
    await expect(lstat(f.image)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      await after.inspectDeletionTarget(f.ref.vmId, signal(), erasing),
    ).toEqual({ state: 'absent' });
    expect(
      await after.inspectDeletionTarget(f.ref.vmId, signal(), '0'.repeat(64)),
    ).toEqual({ state: 'unknown' });
    await after.delete(f.ref, signal(), {
      identitySha256: erasing,
      beforeErase: async () => {},
    });
    expect(await after.confirmAbsence(f.ref.vmId, signal())).toBe(true);
  },
);

it.each([
  'image-volume',
  'key-volume',
  'image-link',
  'key-link',
  'inode',
  'vmId',
  'key',
  'unencrypted',
  'mounted',
] as const)(
  'rejects a legacy reboot receipt when %s evidence conflicts',
  async (conflict) => {
    const f = await rebootFixture(1);
    if (conflict === 'image-volume') f.setForeign(f.image);
    if (conflict === 'key-volume') f.setForeign(f.key);
    if (conflict === 'image-link')
      await link(f.image, join(f.root, 'image-alias'));
    if (conflict === 'key-link') await link(f.key, join(f.root, 'key-alias'));
    if (conflict === 'inode')
      await writeFile(f.manifest, JSON.stringify({ ...f.receipt, inode: '0' }));
    if (conflict === 'vmId')
      await writeFile(
        f.manifest,
        JSON.stringify({ ...f.receipt, vmId: randomUUID() }),
      );
    if (conflict === 'key') await writeFile(f.key, 'x'.repeat(96));
    if (conflict === 'unencrypted') f.setUnencrypted();
    if (conflict === 'mounted') f.setMounted(join(f.root, 'other-mount'));
    const disk = f.provider();
    await expect(disk.inspect(f.ref.vmId, signal())).resolves.toEqual({
      state: 'unknown',
    });
    await expect(disk.attach(f.ref, signal())).rejects.toMatchObject({
      code: 'PROVIDER_FAILED',
    });
    expect(await readFile(f.image, 'utf8')).toBe('synthetic image');
  },
);

it('re-resolves the volume when the live device changes and rejects a different UUID with the original inode', async () => {
  const f = await rebootFixture(2);
  const disk = f.provider();
  expect((await disk.inspect(f.ref.vmId, signal())).state).toBe('ready');
  f.remount(randomUUID());
  expect(await disk.inspectMount(f.ref, signal())).toEqual({
    state: 'unknown',
  });
  expect(await disk.inspectDeletionTarget(f.ref.vmId, signal())).toEqual({
    state: 'unknown',
  });
});

it('does not publish a legacy upgrade or mount after authorization is revoked', async () => {
  const f = await rebootFixture(1);
  const check = vi.fn(async () => {});
  check
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(Error('authority revoked'));
  const dispatch = vi.fn();
  const disk = f.provider();
  await expect(disk.attach(f.ref, signal(), dispatch, check)).rejects.toThrow(
    'authority revoked',
  );
  expect(check).toHaveBeenCalledTimes(2);
  expect(dispatch).not.toHaveBeenCalled();
  expect(await readFile(f.manifest, 'utf8')).toBe(JSON.stringify(f.receipt));
  expect(await disk.verifyAttachedMount(f.ref, signal())).toBeNull();
});

it('refuses erase resumption if a replacement key occupies the old key path', async () => {
  const f = await rebootFixture(2);
  if (f.reviewed.state !== 'ready') throw Error('missing reviewed disk');
  const disk = f.provider();
  const erasingIdentity = f.reviewed.identitySha256!;
  const erase = {
    identitySha256: erasingIdentity,
    beforeErase: async () => {},
  };
  f.keys.delete = async () => {
    throw Error('synthetic interrupted key unlink');
  };
  await expect(disk.delete(f.ref, signal(), erase)).rejects.toThrow(
    'synthetic interrupted key unlink',
  );
  const original = join(f.root, 'original-key');
  await rename(f.key, original);
  await copyFile(original, f.key);
  expect(
    await disk.inspectDeletionTarget(f.ref.vmId, signal(), erasingIdentity),
  ).toEqual({ state: 'unknown' });
  await expect(disk.delete(f.ref, signal(), erase)).rejects.toMatchObject({
    code: 'PROVIDER_FAILED',
  });
  expect((await lstat(f.key)).isFile()).toBe(true);
  expect((await lstat(f.manifest)).isFile()).toBe(true);
});

it('retains both files when the reviewed image is replaced at the erase checkpoint', async () => {
  const f = await rebootFixture(2);
  if (f.reviewed.state !== 'ready') throw Error('missing reviewed disk');
  const original = join(f.root, 'reviewed-image');
  await expect(
    f.provider().delete(f.ref, signal(), {
      identitySha256: f.reviewed.identitySha256!,
      beforeErase: async () => {
        await rename(f.image, original);
        await writeFile(f.image, 'unrelated replacement', { mode: 0o600 });
      },
    }),
  ).rejects.toMatchObject({ code: 'LEASE_LOST' });
  expect(await readFile(original, 'utf8')).toBe('synthetic image');
  expect(await readFile(f.image, 'utf8')).toBe('unrelated replacement');
  expect(await readFile(f.manifest, 'utf8')).toBe(JSON.stringify(f.receipt));
  expect((await lstat(f.key)).isFile()).toBe(true);
});

async function aliasedDisk(alias: 'configured' | 'reported') {
  const lexical = await mkdtemp('/tmp/ar-apfs-alias-');
  temporary.push(lexical);
  const physical = await realpath(lexical);
  if (process.platform === 'darwin') expect(physical).not.toBe(lexical);
  const configured = join(alias === 'configured' ? lexical : physical, 'disks');
  const observed = join(alias === 'reported' ? lexical : physical, 'disks');
  const ref = { vmId: randomUUID(), tier: 'warm' as const };
  const mount = join(configured, 'mounts', ref.vmId);
  const observedImage = join(observed, 'warm', ref.vmId + '.sparseimage');
  const observedMount = join(observed, 'mounts', ref.vmId);
  const keys = new FilePersonVmKeyStore(join(lexical, 'keys'));
  let attachments: unknown[] = [];
  const report = (mounted: boolean) => {
    attachments = [
      {
        'image-path': observedImage,
        'system-entities': [mounted ? { 'mount-point': observedMount } : {}],
      },
    ];
  };
  const detachments: string[] = [];
  const disk = new ApfsPersonVmDisk({
    root: configured,
    keys,
    capacityGiB: 8,
    runner: syntheticApfsRunner(async ({ executable, args, input }) => {
      if (executable.endsWith('/plutil')) return Buffer.from(input!).toString();
      if (args[0] === 'info') return JSON.stringify({ images: attachments });
      if (args[0] === 'create') await writeFile(args.at(-1)!, 'test image');
      if (args[0] === 'attach') report(true);
      if (args[0] === 'detach') {
        detachments.push(args[1]!);
        attachments = [];
      }
      return '';
    }),
  });
  return { disk, keys, ref, mount, report, detachments };
}

describe('APFS adapter protocol and private filesystem (not actual encryption acceptance)', () => {
  it.each(['configured', 'reported'] as const)(
    'confirms absence after a complete detach and deletion with a %s system alias',
    async (alias) => {
      const { disk, keys, ref, mount, detachments } = await aliasedDisk(alias);
      await disk.create(ref, signal());
      expect(await disk.listFormalDiskIds(signal())).toEqual([ref.vmId]);
      expect(await keys.listDiskIds(signal())).toEqual([ref.vmId]);
      await expect(disk.attach(ref, signal())).resolves.toBe(mount);
      await expect(disk.verifyAttachedMount(ref, signal())).resolves.toBe(
        mount,
      );
      await disk.detach(ref, signal());
      expect(detachments).toEqual([mount]);
      await disk.delete(ref, signal());
      await expect(disk.confirmAbsence(ref.vmId, signal())).resolves.toBe(true);
      expect(await disk.listFormalDiskIds(signal())).toEqual([]);
    },
  );
  it.each(['configured', 'reported'] as const)(
    'refuses absence when files are gone but a device still reports a %s system alias',
    async (alias) => {
      const { disk, ref, report } = await aliasedDisk(alias);
      await disk.create(ref, signal());
      await disk.delete(ref, signal());
      expect(await disk.listFormalDiskIds(signal())).toEqual([]);
      report(false);
      await expect(
        disk.confirmAbsence(ref.vmId, signal()),
      ).rejects.toMatchObject({
        code: 'CLEANUP_INCOMPLETE',
      });
    },
  );
  it('key仅stdin、AES-256参数、停止后挂卸/冷盘移动/重开保留同字节', async () => {
    const root = await directory(),
      volume = join(root, 'volume'),
      keyRoot = join(root, 'keys');
    const keys = new FilePersonVmKeyStore(keyRoot),
      ref = { vmId: randomUUID(), tier: 'warm' as const };
    const calls: Command[] = [],
      attachments = new Map<string, string>();
    let inputCount = 0;
    const runner: CommandRunner = async (command) => {
      calls.push(command);
      const args = command.args;
      if (command.executable === '/usr/bin/plutil')
        return Buffer.from(command.input!).toString();
      if (args[0] === 'info')
        return JSON.stringify({
          images: [...attachments].map(([image, mount]) => ({
            'image-path': image,
            'system-entities': [{ 'mount-point': mount }],
          })),
        });
      if (args[0] === 'create' || args[0] === 'attach') {
        expect(command.input?.at(-1)).toBe(0);
        expect(command.input?.length).toBe(97);
        inputCount += 1;
        const secret = Buffer.from(command.input!.subarray(0, -1)).toString();
        expect(JSON.stringify(args)).not.toContain(secret);
        expect(JSON.stringify(command.env)).not.toContain(secret);
        if (args[0] === 'create')
          await writeFile(args.at(-1)!, 'synthetic-not-encrypted-image');
        else attachments.set(args[1]!, args[args.indexOf('-mountpoint') + 1]!);
      }
      if (args[0] === 'detach')
        for (const [image, mount] of attachments)
          if (mount === args[1]) attachments.delete(image);
      return '';
    };
    const disk = new ApfsPersonVmDisk({
      root: volume,
      keys,
      capacityGiB: 40,
      runner: syntheticApfsRunner(runner),
    });
    const freshImage = await disk.create(ref, signal());
    const image = join(volume, 'warm', ref.vmId + '.sparseimage');
    expect((await lstat(image)).mode & 0o777).toBe(0o600);
    expect((await lstat(join(keyRoot, ref.vmId + '.key'))).mode & 0o777).toBe(
      0o600,
    );
    const original = hash(await readFile(image));
    const initialMount = await disk.inspectMount(ref, signal());
    expect(initialMount.state).toBe('absent');
    if (initialMount.state === 'unknown')
      throw new Error('Missing disk identity');
    const originalImage = initialMount.image;
    expect(freshImage).toEqual(originalImage);
    await expect(disk.create(ref, signal())).resolves.toBeUndefined();
    expect(await disk.verifyAttachedMount(ref, signal())).toBeNull();
    const dispatched = vi.fn();
    const mount = await disk.attach(ref, signal(), dispatched);
    expect(dispatched).toHaveBeenCalledOnce();
    const start = calls.length;
    expect(await disk.verifyAttachedMount(ref, signal())).toBe(mount);
    attachments.set(image, join(root, 'different-mount'));
    expect(await disk.verifyAttachedMount(ref, signal())).toBeNull();
    attachments.set(image, mount);
    const other = join(volume, 'warm', randomUUID() + '.sparseimage');
    attachments.set(other, mount);
    expect(await disk.verifyAttachedMount(ref, signal())).toBeNull();
    attachments.delete(other);
    expect(
      calls
        .slice(start)
        .filter((call) => call.executable.endsWith('hdiutil'))
        .map((call) => call.args[0]),
    ).toEqual(['imageinfo', 'info', 'imageinfo', 'info', 'imageinfo', 'info']);
    attachments.set(other, mount);
    const ambiguous = calls.length;
    await expect(disk.inspectMount(ref, signal())).resolves.toEqual({
      state: 'unknown',
    });
    await expect(disk.attach(ref, signal(), dispatched)).rejects.toMatchObject({
      code: 'CLEANUP_INCOMPLETE',
    });
    await expect(disk.detach(ref, signal())).rejects.toMatchObject({
      code: 'CLEANUP_INCOMPLETE',
    });
    expect(
      calls
        .slice(ambiguous)
        .some(({ args }) => ['attach', 'detach'].includes(args[0]!)),
    ).toBe(false);
    expect(dispatched).toHaveBeenCalledOnce();
    attachments.delete(other);
    await expect(disk.move(ref, 'cold', signal())).rejects.toMatchObject({
      code: 'CLEANUP_INCOMPLETE',
    });
    await expect(disk.delete(ref, signal())).rejects.toMatchObject({
      code: 'CLEANUP_INCOMPLETE',
    });
    await disk.detach(ref, signal());
    const cold = await disk.move(ref, 'cold', signal());
    const acrossTier = { image: originalImage, acrossTier: true } as const;
    await expect(disk.inspectMount(ref, signal(), acrossTier)).resolves.toEqual(
      {
        state: 'absent',
        image: originalImage,
        imageReceipt: {
          volumeUuid: fixtureVolumeUuid,
          inode: originalImage.inode,
        },
      },
    );
    await expect(
      disk.inspectMount(ref, signal(), {
        ...acrossTier,
        image: { ...originalImage, inode: 'other-image' },
      }),
    ).resolves.toEqual({ state: 'unknown' });
    attachments.set(image, join(root, 'unexpected-old-mount'));
    await expect(disk.inspectMount(ref, signal(), acrossTier)).resolves.toEqual(
      {
        state: 'unknown',
      },
    );
    attachments.delete(image);
    // A caller whose DB commit failed can repeat the stale source safely.
    expect(await disk.move(ref, 'cold', signal())).toEqual(cold);
    await disk.attach(cold, signal());
    await expect(disk.inspectMount(ref, signal(), acrossTier)).resolves.toEqual(
      {
        state: 'attached',
        mount,
        image: originalImage,
        imageReceipt: {
          volumeUuid: fixtureVolumeUuid,
          inode: originalImage.inode,
        },
      },
    );
    await disk.detach(cold, signal());
    const warm = await disk.move(cold, 'warm', signal());
    expect(await disk.move(cold, 'warm', signal())).toEqual(warm);
    expect(hash(await readFile(image))).toBe(original);
    expect(inputCount).toBe(3);
    const create = calls.find((call) => call.args[0] === 'create')!;
    expect(create.args).toEqual(
      expect.arrayContaining([
        '-encryption',
        'AES-256',
        '-fs',
        'APFS',
        '-stdinpass',
      ]),
    );
    expect(create.input?.every((byte) => byte === 0)).toBe(true);
    await disk.move(warm, 'cold', signal());
    await disk.delete(warm, signal()); // Persisted caller tier may lag actual cold location.
    await expect(
      readFile(join(volume, 'cold', ref.vmId + '.sparseimage')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await disk.delete(warm, signal());
    await expect(keys.read(ref.vmId)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('创建前失败可重试原key；部分盘或双位置歧义保留原字节且拒绝', async () => {
    const root = await directory(),
      volume = join(root, 'volume');
    const keys = new FilePersonVmKeyStore(join(root, 'keys'));
    let creates = 0,
      partial = false;
    const runner: CommandRunner = async ({ executable, args, input }) => {
      if (executable.endsWith('/plutil')) return Buffer.from(input!).toString();
      if (args[0] === 'create') {
        creates += 1;
        if (partial) {
          await writeFile(args.at(-1)!, 'partial-image');
          throw new Error('synthetic partial create');
        }
        if (creates === 1)
          throw new Error('synthetic pre-image create failure');
        await writeFile(args.at(-1)!, 'completed-image');
      }
      return '';
    };
    const disk = new ApfsPersonVmDisk({
      root: volume,
      keys,
      capacityGiB: 40,
      runner: syntheticApfsRunner(runner),
    });
    const ref = { vmId: randomUUID(), tier: 'warm' as const };
    await expect(disk.create(ref, signal())).rejects.toThrow(
      'synthetic pre-image',
    );
    const firstKey = await keys.read(ref.vmId),
      keyDigest = hash(firstKey);
    firstKey.fill(0);
    await disk.create(ref, signal());
    const secondKey = await keys.read(ref.vmId);
    expect(hash(secondKey)).toBe(keyDigest);
    secondKey.fill(0);
    expect((await disk.inspect(ref.vmId, signal())).state).toBe('ready');
    const image = join(volume, 'warm', ref.vmId + '.sparseimage');
    await copyFile(image, join(volume, 'cold', ref.vmId + '.sparseimage'));
    expect((await disk.inspect(ref.vmId, signal())).state).toBe('unknown');
    await expect(disk.move(ref, 'cold', signal())).rejects.toMatchObject({
      code: 'PROVIDER_FAILED',
    });
    await expect(disk.delete(ref, signal())).rejects.toMatchObject({
      code: 'PROVIDER_FAILED',
    });
    expect(await readFile(image, 'utf8')).toBe('completed-image');
    partial = true;
    const unfinished = { vmId: randomUUID(), tier: 'warm' as const };
    await expect(disk.create(unfinished, signal())).rejects.toThrow(
      'synthetic partial',
    );
    const attempted = creates;
    await expect(disk.create(unfinished, signal())).rejects.toMatchObject({
      code: 'PROVIDER_FAILED',
    });
    expect(creates).toBe(attempted);
    expect(
      await readFile(
        join(volume, 'warm', unfinished.vmId + '.sparseimage'),
        'utf8',
      ),
    ).toBe('partial-image');
  });
  it('keystore拒绝软链和路径穿越，不覆写已存在盘', async () => {
    const root = await directory(),
      keyRoot = join(root, 'keys');
    const keys = new FilePersonVmKeyStore(keyRoot),
      vmId = randomUUID();
    const first = await keys.readOrCreate(vmId);
    const second = await keys.readOrCreate(vmId);
    expect(hash(first)).toBe(hash(second));
    first.fill(0);
    second.fill(0);
    await expect(keys.read('../not-owned')).rejects.toMatchObject({
      code: 'PROVIDER_FAILED',
    });
    const other = randomUUID();
    await symlink(join(keyRoot, vmId + '.key'), join(keyRoot, other + '.key'));
    await expect(keys.read(other)).rejects.toBeDefined();
    const volume = join(root, 'volume');
    const disk = new ApfsPersonVmDisk({
      root: volume,
      keys,
      capacityGiB: 40,
      runner: syntheticApfsRunner(async (command) => {
        if (command.executable.endsWith('/plutil'))
          return Buffer.from(command.input!).toString();
        if (command.args[0] === 'create')
          await writeFile(command.args.at(-1)!, 'fixture');
        return '';
      }),
    });
    const ref = { vmId, tier: 'warm' as const };
    await disk.create(ref, signal());
    const original = hash(
      await readFile(join(volume, 'warm', vmId + '.sparseimage')),
    );
    await disk.create(ref, signal());
    expect(
      hash(await readFile(join(volume, 'warm', vmId + '.sparseimage'))),
    ).toBe(original);
  });

  it('inspectAttachedMount preserves all four privateDirectory checks, tier/image matching, and uses one imageinfo', async () => {
    const root = await directory();
    const volume = join(root, 'volume');
    const keys = new FilePersonVmKeyStore(join(root, 'keys'));
    const ref = { vmId: randomUUID(), tier: 'warm' as const };
    const calls: Command[] = [];
    const attachments = new Map<string, string>();
    const disk = new ApfsPersonVmDisk({
      root: volume,
      keys,
      capacityGiB: 8,
      runner: syntheticApfsRunner(async (command) => {
        calls.push(command);
        if (command.executable === '/usr/bin/plutil')
          return Buffer.from(command.input!).toString();
        if (command.args[0] === 'info')
          return JSON.stringify({
            images: [...attachments].map(([image, mount]) => ({
              'image-path': image,
              'system-entities': [{ 'mount-point': mount }],
            })),
          });
        if (command.args[0] === 'create')
          await writeFile(command.args.at(-1)!, 'synthetic-image');
        if (command.args[0] === 'attach')
          attachments.set(
            command.args[1]!,
            command.args[command.args.indexOf('-mountpoint') + 1]!,
          );
        if (command.args[0] === 'detach') {
          for (const [image, mount] of attachments)
            if (mount === command.args[1]) attachments.delete(image);
        }
        return '';
      }),
    });

    const createdImage = await disk.create(ref, signal());
    expect(createdImage).toBeDefined();

    // Absent mount still runs only 1 imageinfo + 1 info and returns disk+image.
    const beforeAttachCalls = calls.length;
    await expect(
      disk.inspectAttachedMount(ref.vmId, signal()),
    ).resolves.toEqual({
      state: 'absent',
      disk: ref,
      image: createdImage,
      imageReceipt: {
        volumeUuid: fixtureVolumeUuid,
        inode: createdImage!.inode,
      },
    });
    expect(
      calls
        .slice(beforeAttachCalls)
        .filter((call) => call.executable.endsWith('hdiutil'))
        .map((call) => call.args[0]),
    ).toEqual(['imageinfo', 'info']);

    // Attached mount runs 1 imageinfo + 1 info (not 2 imageinfo).
    const mount = await disk.attach(ref, signal());
    const attachedCalls = calls.length;
    await expect(
      disk.inspectAttachedMount(ref.vmId, signal()),
    ).resolves.toEqual({
      state: 'attached',
      mount,
      disk: ref,
      image: createdImage,
      imageReceipt: {
        volumeUuid: fixtureVolumeUuid,
        inode: createdImage!.inode,
      },
    });
    expect(
      calls
        .slice(attachedCalls)
        .filter((call) => call.executable.endsWith('hdiutil'))
        .map((call) => call.args[0]),
    ).toEqual(['imageinfo', 'info']);

    // Tier & image matching semantics match inspectMount.
    await expect(
      disk.inspectAttachedMount(ref.vmId, signal(), { tier: 'cold' }),
    ).resolves.toEqual({ state: 'unknown' });
    await expect(
      disk.inspectAttachedMount(ref.vmId, signal(), {
        tier: 'cold',
        acrossTier: true,
        image: createdImage!,
      }),
    ).resolves.toEqual({
      state: 'attached',
      mount,
      disk: ref,
      image: createdImage,
      imageReceipt: {
        volumeUuid: fixtureVolumeUuid,
        inode: createdImage!.inode,
      },
    });
    await expect(
      disk.inspectAttachedMount(ref.vmId, signal(), {
        image: { ...createdImage!, inode: 'wrong-inode' },
      }),
    ).resolves.toEqual({ state: 'unknown' });

    // Every one of the four root directories (root, warm, cold, manifests) must
    // still be verified by privateDirectory before calling hdiutil.
    for (const subdir of ['cold', 'manifests', 'warm', ''] as const) {
      const targetDir = join(root, `symlink-${subdir || 'root'}`);
      const symlinkRoot = join(targetDir, 'volume');
      const decoy = join(targetDir, 'decoy');
      const isolatedDisk = new ApfsPersonVmDisk({
        root: symlinkRoot,
        keys,
        capacityGiB: 8,
        runner: async () => {
          throw new Error('hdiutil must not run when privateDirectory fails');
        },
      });
      const parent = subdir ? symlinkRoot : targetDir;
      await import('node:fs/promises').then(async (fs) => {
        await fs.mkdir(parent, { recursive: true, mode: 0o700 });
        await fs.mkdir(decoy, { recursive: true, mode: 0o700 });
      });
      const badPath = subdir ? join(symlinkRoot, subdir) : symlinkRoot;
      await symlink(decoy, badPath);
      await expect(
        isolatedDisk.inspectAttachedMount(ref.vmId, signal()),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    }
  });
});
