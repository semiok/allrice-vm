import { createHash, randomUUID } from 'node:crypto';
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAccountWorkDiskProvisioner } from './account-work-disk.ts';
import type { PersonVmBinding } from './contract.ts';
import {
  ACCOUNT_WORK_DISK_NAME,
  type PersonVmWorkDiskOwner,
} from './readonly-artifact.ts';

let root: string;
const signal = new AbortController().signal;
const stageName = '.allrice-work-4.1-staging';
beforeEach(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), 'account-volume-'));
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function fixture(sha?: string) {
  const binding: PersonVmBinding = {
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 1,
  };
  const mount = join(root, 'account');
  await mkdir(mount, { mode: 0o700 });
  const volume = { vmId: binding.vmId, tier: 'warm' as const };
  const image = { device: '420', inode: '18' };
  const disk = {
    inspect: vi.fn<PersonVmWorkDiskOwner['disk']['inspect']>(async () => ({
      state: 'ready',
      disk: volume,
      image,
    })),
    inspectMount: vi.fn<PersonVmWorkDiskOwner['disk']['inspectMount']>(
      async () => ({ state: 'attached', mount, image }),
    ),
  };
  // The sealed publisher owns actual ext4 generation. Use a tiny sparse
  // image with the ext4 superblock signature to exercise Host custody.
  const contents = Buffer.alloc(1024 ** 2 + 1);
  contents.writeUInt16LE(0xef53, 1024 + 56);
  contents[contents.length - 1] = 42;
  const path = join(root, 'empty-work.ext4');
  await writeFile(path, contents, { mode: 0o444 });
  const sha256 = sha ?? createHash('sha256').update(contents).digest('hex');
  const provisioner = createAccountWorkDiskProvisioner(
    disk,
    { path, sha256 },
    2 * 1024 ** 2,
  );
  const target = join(mount, ACCOUNT_WORK_DISK_NAME);
  const assertCurrent = vi.fn(async () => {});
  return {
    binding,
    contents,
    disk,
    mount,
    image,
    path,
    target,
    provisioner,
    assertCurrent,
    provision: () =>
      provisioner.provision(binding, mount, signal, assertCurrent),
  };
}

it('copies the sealed template into the exact account mount and reuses an unchanged interrupted create', async () => {
  const f = await fixture();
  expect(await f.provisioner.verifyTemplate(signal)).toBe(1024n ** 2n + 1n);
  await f.provision();
  const initial = await lstat(f.target);
  expect(initial.mode & 0o777).toBe(0o600);
  expect(initial.nlink).toBe(1);
  expect(f.contents.equals(await readFile(f.target))).toBe(true);
  expect(f.disk.inspect).toHaveBeenCalledWith(f.binding.vmId, signal);
  await f.provision();
  expect((await lstat(f.target)).ino).toBe(initial.ino);
  expect((await lstat(f.path)).ino).not.toBe(initial.ino);
  expect(f.contents.equals(await readFile(f.path))).toBe(true);
});

it('reuses only a current anonymous Work volume stamp after it is assigned', async () => {
  const f = await fixture();
  const beforeWrite = vi.fn<(bytes: bigint) => Promise<void>>(async () => {});
  const seed = await f.provisioner.seedAnonymous(
    f.binding.vmId,
    f.mount,
    signal,
    {
      checkpoint: f.assertCurrent,
      beforeWrite,
    },
  );
  expect(beforeWrite.mock.calls.some(([bytes]) => bytes > 0n)).toBe(true);
  const initial = await lstat(f.target);
  expect((await readFile(f.target)).equals(f.contents)).toBe(true);
  await rm(f.path);
  const nextTemplate = Buffer.from(f.contents);
  nextTemplate[nextTemplate.length - 1] = 41;
  await writeFile(f.path, nextTemplate, { mode: 0o444 });
  const next = createAccountWorkDiskProvisioner(
    f.disk,
    {
      path: f.path,
      sha256: createHash('sha256').update(nextTemplate).digest('hex'),
    },
    2 * 1024 ** 2,
  );
  const provision = () =>
    next.provision(f.binding, f.mount, signal, f.assertCurrent, seed);
  await provision();
  expect((await readFile(f.target)).equals(f.contents)).toBe(true);
  expect((await lstat(f.target)).ino).toBe(initial.ino);

  const changed = Buffer.from(f.contents);
  changed[changed.length - 1] = 43;
  await writeFile(f.target, changed);
  await expect(provision()).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  expect((await readFile(f.target)).equals(changed)).toBe(true);
});

it('settles the exact staging hardlink after a crash between link and unlink', async () => {
  const f = await fixture();
  await f.provision();
  const stage = join(f.mount, stageName);
  await mkdir(stage, { mode: 0o700 });
  await link(f.target, join(stage, 'image'));
  const initial = await lstat(f.target);
  expect(initial.nlink).toBe(2);
  await f.provision();
  expect(await lstat(f.target)).toMatchObject({
    ino: initial.ino,
    nlink: 1,
  });
  await expect(lstat(stage)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rejects a replaced mount before publishing a writable image', async () => {
  const f = await fixture();
  f.disk.inspectMount
    .mockReset()
    .mockResolvedValueOnce({
      state: 'attached',
      mount: f.mount,
      image: f.image,
    })
    .mockResolvedValue({
      state: 'attached',
      mount: f.mount,
      image: { ...f.image, inode: '19' },
    });
  await expect(f.provision()).rejects.toMatchObject({
    code: 'PROVIDER_FAILED',
  });
  await expect(lstat(f.target)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('refuses template digest drift and an existing account path that is a symlink', async () => {
  const f = await fixture('0'.repeat(64));
  await expect(f.provisioner.verifyTemplate(signal)).rejects.toMatchObject({
    code: 'PROVIDER_FAILED',
  });
  await expect(f.provision()).rejects.toMatchObject({
    code: 'PROVIDER_FAILED',
  });
  await expect(lstat(f.target)).rejects.toMatchObject({ code: 'ENOENT' });
  await symlink(f.path, f.target);
  await expect(f.provision()).rejects.toBeInstanceOf(Error);
  expect((await lstat(f.target)).isSymbolicLink()).toBe(true);
  expect(f.contents.equals(await readFile(f.path))).toBe(true);
});

it('never replaces an existing changed work filesystem on a fresh create path', async () => {
  const f = await fixture();
  await f.provision();
  const original = await lstat(f.target);
  await writeFile(f.target, 'retained data');
  await expect(f.provision()).rejects.toMatchObject({
    code: 'PROVIDER_FAILED',
  });
  expect(await readFile(f.target, 'utf8')).toBe('retained data');
  expect((await lstat(f.target)).ino).toBe(original.ino);
});

it('uses inspectAttachedMount when available instead of double inspect + inspectMount', async () => {
  const f = await fixture();
  const inspectAttachedMount = vi.fn<
    NonNullable<PersonVmWorkDiskOwner['disk']['inspectAttachedMount']>
  >(async (vmId) => ({
    state: 'attached',
    mount: f.mount,
    disk: { vmId, tier: 'warm' },
    image: f.image,
  }));
  const singlePassDisk: PersonVmWorkDiskOwner['disk'] = {
    inspect: vi.fn(async () => {
      throw new Error(
        'inspect must not be called when inspectAttachedMount exists',
      );
    }),
    inspectMount: vi.fn(async () => {
      throw new Error(
        'inspectMount must not be called when inspectAttachedMount exists',
      );
    }),
    inspectAttachedMount,
  };
  const sha256 = createHash('sha256').update(f.contents).digest('hex');
  const provisioner = createAccountWorkDiskProvisioner(
    singlePassDisk,
    { path: f.path, sha256 },
    2 * 1024 ** 2,
  );
  await provisioner.provision(f.binding, f.mount, signal, f.assertCurrent);
  expect(inspectAttachedMount).toHaveBeenCalledWith(f.binding.vmId, signal);
  expect(singlePassDisk.inspect).not.toHaveBeenCalled();
  expect(singlePassDisk.inspectMount).not.toHaveBeenCalled();

  // Rejects mismatched vmId returned by inspectAttachedMount.
  inspectAttachedMount.mockResolvedValueOnce({
    state: 'attached',
    mount: f.mount,
    disk: { vmId: randomUUID(), tier: 'warm' },
    image: f.image,
  });
  await expect(
    provisioner.provision(f.binding, f.mount, signal, f.assertCurrent),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
});
