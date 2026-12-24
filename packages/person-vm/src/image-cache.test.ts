import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile,
} from 'node:fs/promises';
import type * as Filesystem from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isValidPublicImageCacheSeed,
  PublicImageCacheBudgetExceeded,
  readPublicImageCacheReceiptStats,
  seedPublicImageCache,
  verifySeededPublicImageCache,
  verifySeededPublicImageCacheWithReceipt,
  type PublicImageCacheSeed,
  type PublicImageCacheVerifyFallbackReason,
} from './image-cache.ts';
import { MicrosandboxPersonVm } from './microsandbox.ts';
import { rebindRestoredDiskInventory } from './restore-disk-inventory.ts';
import { DiskPoolLedger } from './disk-pool-ledger.ts';
import { PersonVmDiskPool } from './disk-pool.ts';
import {
  DiskPoolBudgetExceeded,
  DiskPoolForegroundDeferred,
} from './disk-pool-platform.ts';
import { MacosPersonVmDiskPool } from './disk-pool-macos.ts';
import { ApfsPersonVmDisk, FilePersonVmKeyStore } from './encrypted-disk.ts';
import type { CommandRunner } from './process.ts';
import { syntheticApfsRunner } from './test-support.ts';

const faults = vi.hoisted(() => ({
  cacheWrite: undefined as Error | undefined,
  secondCopy: undefined as Error | undefined,
  beforeLink: undefined as ((from: string, to: string) => void) | undefined,
  removeCopyStage: undefined as (() => void) | undefined,
  afterRename: undefined as ((from: string, to: string) => void) | undefined,
  onStagedOpen: undefined as
    | ((
        path: string,
        file: Awaited<ReturnType<typeof Filesystem.open>>,
      ) => void)
    | undefined,
  onCacheReadOpen: undefined as
    | ((
        path: string,
        file: Awaited<ReturnType<typeof Filesystem.open>>,
      ) => void)
    | undefined,
}));

vi.mock('node:fs/promises', async (original) => {
  const filesystem = await original<typeof Filesystem>();
  return {
    ...filesystem,
    writeFile: vi.fn(
      async (...args: Parameters<typeof filesystem.writeFile>) => {
        if (
          faults.secondCopy &&
          /\/\.public-oci-[A-Za-z0-9]{6}\/\d+$/.test(String(args[0]))
        )
          throw faults.secondCopy;
        return filesystem.writeFile(...args);
      },
    ),
    async link(from: string, to: string) {
      faults.beforeLink?.(from, to);
      await filesystem.link(from, to);
    },
    async rm(...args: Parameters<typeof filesystem.rm>) {
      if (/\/\.public-oci-[A-Za-z0-9]{6}$/.test(String(args[0])))
        faults.removeCopyStage?.();
      await filesystem.rm(...args);
    },
    async open(...args: Parameters<typeof filesystem.open>) {
      const file = await filesystem.open(...args);
      if (args[1] === 'wx' && String(args[0]).includes('/.public-oci-')) {
        if (faults.cacheWrite)
          vi.spyOn(file, 'writeFile').mockRejectedValueOnce(faults.cacheWrite);
        faults.onStagedOpen?.(String(args[0]), file);
      }
      if (
        faults.onCacheReadOpen &&
        String(args[0]).includes('/microsandbox/cache/')
      ) {
        faults.onCacheReadOpen(String(args[0]), file);
      }
      return file;
    },
    async rename(from: string, to: string) {
      await filesystem.rename(from, to);
      faults.afterRename?.(from, to);
    },
  };
});

const roots: string[] = [];
const hash = (contents: Buffer | string) =>
  createHash('sha256').update(contents).digest('hex');
const digest = (contents: Buffer | string) => 'sha256:' + hash(contents);
const blob = 'synthetic flat rootfs';
const blobPath = 'flat/blobs/' + digest(blob).replace(':', '_') + '.raw';
const layer = 'synthetic public EROFS layer';
const diffId = digest('original OCI tar layer');
const layerPath = 'layers/' + diffId.replace(':', '_') + '.erofs';

async function removeFixture(path: string) {
  if (!(await lstat(path)).isDirectory()) return;
  await chmod(path, 0o700);
  for (const name of await readdir(path)) await removeFixture(join(path, name));
}

afterEach(async () => {
  faults.cacheWrite = undefined;
  faults.secondCopy = undefined;
  faults.beforeLink = undefined;
  faults.removeCopyStage = undefined;
  faults.afterRename = undefined;
  faults.onStagedOpen = undefined;
  faults.onCacheReadOpen = undefined;
  for (const path of roots.splice(0)) {
    await removeFixture(path);
    await rm(path, { recursive: true, force: true });
  }
});

async function fixture(
  opts: {
    extra?: string;
    nativeEnv?: string[];
    abi?: number;
    corruptDerivation?: boolean;
    metadataSpacing?: number;
    blobContents?: Buffer | string;
  } = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pc-')));
  roots.push(root);
  const rawConfig = JSON.stringify({
    os: 'linux',
    architecture: 'arm64',
    rootfs: { type: 'layers', diff_ids: [diffId] },
    config: { Env: ['NODE_VERSION=22.23.2'], Cmd: ['node'] },
  });
  const config = {
    digest: digest(rawConfig),
    size: Buffer.byteLength(rawConfig),
    mediaType: 'application/vnd.oci.image.config.v1+json',
  };
  const descriptor = {
    digest: digest('OCI tar.gz'),
    size: 600,
    mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip',
  };
  const oci = {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config,
    layers: [descriptor],
  };
  const ociManifest = JSON.stringify(oci, null, 2);
  const imageDigest = digest(ociManifest);
  const image = 'docker.io/library/node@' + imageDigest;
  const metadataPath = 'manifests/' + hash(image) + '.json';
  const activeBlob = opts.blobContents ?? blob;
  const activeBlobPath =
    'flat/blobs/' + digest(activeBlob).replace(':', '_') + '.raw';
  const entries: Record<string, Buffer | string> = {
    [metadataPath]: JSON.stringify(
      {
        manifest_digest: imageDigest,
        config_digest: config.digest,
        raw_manifest_json: JSON.stringify(oci),
        raw_config_json: rawConfig,
        config: {
          env: opts.nativeEnv ?? ['NODE_VERSION=22.23.2'],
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
            digest: descriptor.digest,
            media_type: descriptor.mediaType,
            size_bytes: descriptor.size,
            diff_id: diffId,
          },
        ],
      },
      null,
      opts.metadataSpacing,
    ),
    ['flat/refs/' + imageDigest.replace(':', '_') + '.json']: JSON.stringify({
      schema: 1,
      manifest_digest: imageDigest,
      derivation_digest: digest(
        opts.corruptDerivation
          ? 'wrong derivation'
          : Buffer.concat([
              Buffer.from('microsandbox.flat-rootfs\0'),
              Buffer.from([2, 0, 0, 0]),
              Buffer.from(`\0linux/arm64\0${imageDigest}\0${diffId}`),
            ]),
      ),
      materializer_abi: opts.abi ?? 2,
      artifact_digest: digest(activeBlob),
      virtual_size_bytes: Buffer.byteLength(activeBlob),
    }),
    [layerPath]: layer,
    [activeBlobPath]: activeBlob,
    ...(opts.extra ? { [opts.extra]: 'not public OCI payload' } : {}),
  };
  const manifest = JSON.stringify({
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
  const manifestSha256 = hash(manifest);
  const directory = join(root, 'published', manifestSha256);
  const files: Record<string, Buffer | string> = {
    ...entries,
    'manifest.json': manifest,
  };
  await mkdir(directory, { recursive: true });
  const directories = new Set([directory]);
  for (const [path, contents] of Object.entries(files)) {
    const target = join(directory, path);
    await mkdir(dirname(target), { recursive: true });
    for (
      let parent = dirname(target);
      parent !== directory;
      parent = dirname(parent)
    )
      directories.add(parent);
    await writeFile(target, contents, { mode: 0o444 });
  }
  for (const path of directories) await chmod(path, 0o555);
  const source = { directory, manifestSha256 };
  const person = async (name: string) => {
    const mount = join(root, name);
    const native = join(mount, 'microsandbox');
    await mkdir(mount, { mode: 0o700 });
    await mkdir(native, { mode: 0o700 });
    return { mount, native, cache: join(native, 'cache') };
  };
  return {
    root,
    image,
    source,
    person,
    files,
    metadataPath,
    blobPath: activeBlobPath,
  };
}
const active = () => new AbortController().signal;

describe('sealed public OCI cache', () => {
  it('seeds two private VM caches concurrently without sharing writable inodes or private state', async () => {
    const f = await fixture();
    const [a, b] = await Promise.all([f.person('a'), f.person('b')]);
    await mkdir(join(a.native, 'secrets'), { mode: 0o700 });
    await writeFile(join(a.native, 'secrets', 'private'), 'synthetic secret');
    await Promise.all(
      [a, b].map((person) =>
        seedPublicImageCache(f.source, f.image, person.native, active()),
      ),
    );
    const copies = [a.cache, b.cache, f.source.directory].map((path) =>
      join(path, blobPath),
    );
    expect(
      new Set(
        await Promise.all(copies.map(async (path) => (await lstat(path)).ino)),
      ).size,
    ).toBe(3);
    expect(await readFile(copies[0]!, 'utf8')).toBe(blob);
    await writeFile(copies[0]!, 'synthetic local replacement');
    expect(await readFile(copies[1]!, 'utf8')).toBe(blob);
    expect(await readFile(copies[2]!, 'utf8')).toBe(blob);
    expect(await readdir(a.native)).toEqual(['cache', 'secrets']);
    expect(await readdir(b.native)).toEqual(['cache']);
    expect((await readdir(f.source.directory)).sort()).toEqual([
      'flat',
      'layers',
      'manifest.json',
      'manifests',
    ]);
  });

  it('verifies a warm disk locally against the seal and detects changed private bytes', async () => {
    const f = await fixture();
    const a = await f.person('a');
    await seedPublicImageCache(f.source, f.image, a.native, active());
    const sealedBlob = join(f.source.directory, blobPath);
    await chmod(sealedBlob, 0o600);
    await writeFile(
      sealedBlob,
      'changed while source remains sealed by its manifest',
    );
    await chmod(sealedBlob, 0o444);
    await expect(
      verifySeededPublicImageCache(f.source, f.image, a.native, active()),
    ).resolves.toBeUndefined();
    const diskBlob = join(a.cache, blobPath);
    await writeFile(diskBlob, 'private cache corruption');
    await expect(
      verifySeededPublicImageCache(f.source, f.image, a.native, active()),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  });

  it.each([
    { extra: 'secrets/local' },
    { extra: 'manifests/other.lock' },
    { nativeEnv: ['UNAPPROVED=runtime'] },
    { abi: 99 },
    { corruptDerivation: true },
  ])(
    'rejects a sealed generation with unsupported content %j',
    async (opts) => {
      const f = await fixture(opts);
      const a = await f.person('a');
      await expect(
        seedPublicImageCache(f.source, f.image, a.native, active()),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
      expect(await readdir(a.native)).toEqual([]);
    },
  );

  it('rejects a foreign image and an unsealed path', async () => {
    const f = await fixture();
    const a = await f.person('a');
    for (const [source, image] of [
      [f.source, f.image.replace('docker.io/library', 'example.test/private')],
      [f.source, f.image.slice(0, -1) + (f.image.endsWith('0') ? '1' : '0')],
      [{ ...f.source, manifestSha256: hash('unapproved') }, f.image],
    ] as const) {
      await expect(
        seedPublicImageCache(source, image, a.native, active()),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    }
    expect(await readdir(a.native)).toEqual([]);
  });

  it.each(['checksum', 'symlink', 'writable'] as const)(
    'rejects %s corruption without leaving staging or changing private files',
    async (fault) => {
      const f = await fixture();
      const a = await f.person('a');
      const path = join(f.source.directory, layerPath);
      if (fault === 'symlink') {
        await chmod(dirname(path), 0o700);
        await rm(path);
        const substitute = join(f.root, 'substitute');
        await writeFile(substitute, layer, { mode: 0o444 });
        await symlink(substitute, path);
        await chmod(dirname(path), 0o555);
      } else {
        await chmod(path, 0o600);
        if (fault === 'checksum') {
          await writeFile(path, layer.replace('public', 'forged'));
          await chmod(path, 0o444);
        }
      }
      await expect(
        seedPublicImageCache(f.source, f.image, a.native, active()),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
      expect(await readdir(a.native)).toEqual([]);
    },
  );

  it('reuses exact private files and refuses a conflict without overwriting it', async () => {
    const f = await fixture();
    const a = await f.person('a');
    const seed = () =>
      seedPublicImageCache(f.source, f.image, a.native, active());
    await seed();
    const existing = join(a.cache, blobPath);
    const inode = (await lstat(existing)).ino;
    await seed();
    expect((await lstat(existing)).ino).toBe(inode);
    await writeFile(existing, 'unexpected cache contents');
    await expect(seed()).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    expect(await readFile(existing, 'utf8')).toBe('unexpected cache contents');
    expect(await readdir(a.native)).toEqual(['cache']);
  });

  it('retries after interruption between linking a private cache file and cleaning its stage', async () => {
    const f = await fixture();
    const a = await f.person('a');
    const stage = await mkdtemp(join(a.native, '.public-oci-'));
    const staged = join(stage, '0');
    const linked = join(a.cache, layerPath);
    await mkdir(dirname(linked), { recursive: true, mode: 0o700 });
    await writeFile(staged, layer, { mode: 0o600 });
    await link(staged, linked);
    const { ino: inode, nlink } = await lstat(linked);
    expect(nlink).toBe(2);
    const stagedWrites = vi.mocked(writeFile);
    stagedWrites.mockClear();

    await seedPublicImageCache(f.source, f.image, a.native, active());

    // The cache has four entries. Reuse the installed layer without allocating
    // a second copy, so retry needs only the space for the other three.
    expect(stagedWrites).toHaveBeenCalledTimes(3);
    expect(await lstat(linked)).toMatchObject({ ino: inode, nlink: 1 });
    await expect(lstat(stage)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(a.cache, blobPath), 'utf8')).toBe(blob);
  });

  it('refuses unexpected data in the staging namespace without deleting it', async () => {
    const f = await fixture();
    const a = await f.person('a');
    const stage = await mkdtemp(join(a.native, '.public-oci-'));
    const unrelated = join(stage, 'unexpected');
    await writeFile(unrelated, 'retain me');
    await expect(
      seedPublicImageCache(f.source, f.image, a.native, active()),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    expect(await readFile(unrelated, 'utf8')).toBe('retain me');
    expect(await readdir(a.native)).toEqual([stage.split('/').at(-1)]);
  });

  it('does not replace a private destination symlink or consume a source in the same mount', async () => {
    const f = await fixture();
    const a = await f.person('a');
    const path = join(a.cache, blobPath);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const original = join(f.source.directory, blobPath);
    await symlink(original, path);
    await expect(
      seedPublicImageCache(f.source, f.image, a.native, active()),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    expect((await lstat(path)).isSymbolicLink()).toBe(true);
    expect(await readFile(original, 'utf8')).toBe(blob);

    const nested = join(a.mount, f.source.manifestSha256);
    await symlink(f.source.directory, nested);
    await expect(
      seedPublicImageCache(
        { ...f.source, directory: nested },
        f.image,
        a.native,
        active(),
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  });

  it('preserves cancellation and does not leave private staging', async () => {
    const f = await fixture();
    const a = await f.person('a');
    const abort = new AbortController();
    const cancelled = new Error('owner stopped');
    abort.abort(cancelled);
    await expect(
      seedPublicImageCache(f.source, f.image, a.native, abort.signal),
    ).rejects.toBe(cancelled);
    expect(await readdir(a.native)).toEqual([]);
  });
});

it('stops a partially copied public cache at the next observable write and removes staging', async () => {
  const f = await fixture();
  const person = await f.person('a');
  const capacity = new PublicImageCacheBudgetExceeded({
    availableBytes: 90n,
    allocatedBytes: 200n,
  });
  let writes = 0;
  await expect(
    seedPublicImageCache(f.source, f.image, person.native, active(), {
      bytes: 4096n * 32n,
      blockBytes: 4096n,
      async beforeWrite(bytes) {
        if (bytes > 0n && ++writes === 2) throw capacity;
      },
    }),
  ).rejects.toBe(capacity);
  expect(writes).toBe(2);
  expect(await readdir(person.native)).toEqual([]);
});

describe('Microsandbox create with a sealed public OCI seed', () => {
  it.each(['seeded', 'warm', 'original', 'missing'] as const)(
    'keeps native paths private and preserves the %s create behavior',
    async (mode) => {
      const f = await fixture();
      const person = await f.person('a');
      const socketRoot = await mkdtemp('/tmp/a-');
      roots.push(socketRoot);
      const calls: string[][] = [];
      const seededPublicCache = vi.fn(async () => true);
      if (mode === 'warm')
        await seedPublicImageCache(f.source, f.image, person.native, active());
      const vm = new MicrosandboxPersonVm({
        binary: '/fixture/msb',
        agentd: '/fixture/agentd',
        libkrunfw: '/fixture/libkrunfw',
        image: f.image,
        rootDiskGiB: 8,
        socketRoot,
        ...(mode === 'original' ? {} : { publicImageCache: f.source }),
        ...(mode === 'warm' ? { seededPublicCache } : {}),
        runner: async ({ args }) => {
          calls.push([...args]);
          if (args[0] === '--version') return 'microsandbox 0.7.16';
          if (args[0] === 'list') return '[]';
          if (args[0] === 'inspect')
            return JSON.stringify({
              name: args[1],
              status: 'Stopped',
              config: { resources: { memory_mib: 2048, max_memory_mib: 2048 } },
              active_config: null,
            });
          if (args[0] === 'create' && (mode === 'seeded' || mode === 'warm'))
            expect(await readFile(join(person.cache, blobPath), 'utf8')).toBe(
              blob,
            );
          return '';
        },
      });
      const binding = {
        vmId: randomUUID(),
        personId: randomUUID(),
        organizationId: randomUUID(),
        instanceId: randomUUID(),
        leaseEpoch: 1,
      };
      if (mode === 'missing') {
        await removeFixture(f.source.directory);
        await rm(f.source.directory, { recursive: true });
      }
      await vm.prepare(binding, person.mount, active());
      const config = JSON.parse(
        await readFile(join(person.mount, 'msb-config.json'), 'utf8'),
      );
      const alias = join(socketRoot, binding.vmId);
      expect(config.paths.cache).toBe(join(alias, 'cache'));
      expect(config.paths.secrets).toBe(join(alias, 'secrets'));
      expect(config.paths.sandboxes).toBe(join(person.native, 'sandboxes'));
      const receipt = { binding, bindingId: randomUUID(), gatewayPorts: [] };
      if (mode === 'missing') {
        await expect(
          vm.create(binding, receipt, active()),
        ).rejects.toMatchObject({
          code: 'PROVIDER_FAILED',
        });
        expect(calls.map(([command]) => command)).toEqual([
          '--version',
          'list',
        ]);
        // Retained disks keep their private configuration if the seed is removed.
        await vm.start(binding, active());
        expect(calls.map(([command]) => command)).toEqual([
          '--version',
          'list',
          'inspect',
          'start',
        ]);
        return;
      }
      await vm.create(binding, receipt, active());
      expect(calls.map(([command]) => command)).toEqual(
        mode === 'seeded' || mode === 'warm'
          ? ['--version', 'list', 'create']
          : ['--version', 'list', 'pull', 'create'],
      );
      expect(calls.at(-1)).toEqual(
        expect.arrayContaining([
          '--pull',
          'never',
          '--net-default',
          'deny',
          '--root-disk',
          'flat:8G,clone=reflink',
        ]),
      );
      if (mode === 'warm')
        expect(seededPublicCache).toHaveBeenCalledWith(
          binding.vmId,
          expect.any(AbortSignal),
        );
    },
  );
});

it.each(['ENOSPC', 'EDQUOT'] as const)(
  'keeps actual owned %s write failure as a capacity error after staging settles',
  async (code) => {
    const f = await fixture();
    const person = await f.person('budget');
    const failure = Object.assign(new Error('synthetic owned disk write'), {
      code,
      syscall: 'write',
    });
    faults.cacheWrite = failure;
    await expect(
      seedPublicImageCache(f.source, f.image, person.native, active(), {
        bytes: 32n * 4096n,
        blockBytes: 4096n,
      }),
    ).rejects.toMatchObject({
      name: 'Error',
      message: 'PERSON_VM_PUBLIC_CACHE_BUDGET_EXCEEDED',
      cause: failure,
    });
    expect(await readdir(person.native)).toEqual([]);
  },
);

it('refreshes a verified older bound disk before first native create, resumes cutover, and retains all old state', async () => {
  const old = await fixture();
  const next = await fixture({ metadataSpacing: 2 });
  expect(old.image).toBe(next.image);
  expect(old.metadataPath).toBe(next.metadataPath);
  expect(old.files[old.metadataPath]).not.toBe(next.files[next.metadataPath]);
  const root = join(old.root, 'pool');
  const keyRoot = join(old.root, 'keys');
  const attachments = new Map<string, string>();
  const diskRunner: CommandRunner = syntheticApfsRunner(
    async ({ args, executable, input }) => {
      if (executable.endsWith('/plutil')) return Buffer.from(input!).toString();
      if (args[0] === 'info')
        return JSON.stringify({
          images: [...attachments].map(([path, mount]) => ({
            'image-path': path,
            'system-entities': [{ 'mount-point': mount }],
          })),
        });
      if (args[0] === 'create')
        await writeFile(args.at(-1)!, 'synthetic encrypted disk payload');
      if (args[0] === 'attach')
        attachments.set(args[1]!, args[args.indexOf('-mountpoint') + 1]!);
      return '';
    },
  );
  const keys = new FilePersonVmKeyStore(keyRoot);
  const disk = new ApfsPersonVmDisk({
    root,
    keys,
    capacityGiB: 8,
    runner: diskRunner,
  });
  const adapter = (seed: typeof old) =>
    new MacosPersonVmDiskPool({
      root,
      keyRoot,
      capacityGiB: 8,
      keys,
      disk,
      runner: diskRunner,
      image: seed.image,
      imageCache: seed.source,
    });
  const older = adapter(old),
    current = adapter(next);
  const binding = {
    vmId: randomUUID(),
    personId: randomUUID(),
    organizationId: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 1,
  };
  const { vmId, personId, organizationId } = binding;
  const ref = randomUUID();
  const oldStock = { ref, source: older.source };
  await older.readCapacity([], active());
  await expect(older.assertSourceFitsReserve(1n, active())).rejects.toThrow(
    'PERSON_VM_DISK_POOL_BUDGET_EXCEEDED',
  );
  expect(await readdir(join(root, '.preprovision-images', 'warm'))).toEqual([]);
  await older.createEncryptedDisk(ref, active());
  const proof = await older.inspectStock(oldStock, active());
  const claim = {
    ...oldStock,
    proof,
    intent: {
      id: randomUUID(),
      requestId: randomUUID(),
      owner: { vmId, personId, organizationId },
    },
  };
  const ledger = new DiskPoolLedger(root);
  const append = async (entry: Parameters<DiskPoolLedger['append']>[1]) => {
    await ledger.append(
      (await ledger.read(active())).slots[0]!,
      entry,
      active(),
    );
  };
  await append({ ...oldStock, state: 'filling' });
  await append({ ...oldStock, proof, state: 'ready' });
  await append({ ...claim, state: 'claiming' });
  await older.bindDisk(claim, active());
  await append({ ...claim, state: 'bound' });
  const mount = await disk.attach({ vmId, tier: 'warm' }, active());
  const nativeRoot = join(mount, 'microsandbox');
  await mkdir(nativeRoot, { mode: 0o700 });
  await seedPublicImageCache(old.source, old.image, nativeRoot, active());
  await mkdir(join(nativeRoot, 'secrets'), { mode: 0o700 });
  await writeFile(
    join(nativeRoot, 'secrets', 'private'),
    'retained native state',
  );
  await writeFile(
    join(nativeRoot, 'cache', 'unknown'),
    'retained unknown cache bytes',
  );
  const metadata = join(nativeRoot, 'cache', old.metadataPath);
  expect(await readFile(metadata, 'utf8')).toBe(old.files[old.metadataPath]);
  const socketRoot = await mkdtemp('/tmp/ar-');
  roots.push(socketRoot);
  const calls: string[][] = [];
  const native = new MicrosandboxPersonVm({
    binary: '/fixture/msb',
    libkrunfw: '/fixture/libkrunfw',
    agentd: '/fixture/agentd',
    image: next.image,
    publicImageCache: next.source,
    rootDiskGiB: 8,
    socketRoot,
    seededPublicCache: current.hasSeededPublicCache.bind(current),
    refreshBoundPublicCache: current.refreshBoundPublicCache.bind(current),
    runner: async ({ args }) => {
      calls.push([...args]);
      if (args[0] === '--version') return 'microsandbox 0.7.16';
      if (args[0] === 'list') return '[]';
      if (args[0] === 'create')
        expect(await readFile(metadata, 'utf8')).toBe(
          next.files[next.metadataPath],
        );
      return '';
    },
  });
  const receipt = { binding, bindingId: randomUUID(), gatewayPorts: [] };
  await native.prepare(binding, mount, active());
  await expect(
    current.refreshBoundPublicCache(
      { ...binding, organizationId: randomUUID() },
      mount,
      active(),
    ),
  ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
  vi.mocked(writeFile).mockRejectedValueOnce(
    Object.assign(new Error('synthetic staging disk full'), { code: 'ENOSPC' }),
  );
  await expect(native.create(binding, receipt, active())).rejects.toMatchObject(
    { code: 'PROVIDER_FAILED' },
  );
  expect(await readFile(metadata, 'utf8')).toBe(old.files[old.metadataPath]);
  expect(await readFile(join(nativeRoot, 'cache', 'unknown'), 'utf8')).toBe(
    'retained unknown cache bytes',
  );
  const beforePublication = Error(
    'synthetic cut after staged bytes and before journal link',
  );
  faults.beforeLink = (_from, to) => {
    if (to.endsWith('/intent.json')) throw beforePublication;
  };
  await expect(native.create(binding, receipt, active())).rejects.toBe(
    beforePublication,
  );
  faults.beforeLink = undefined;
  const transaction = (await readdir(nativeRoot)).find((name) =>
    /^\.public-oci-refresh-[a-f0-9]{64}$/.test(name),
  );
  expect(transaction).toBeDefined();
  const transactionRoot = join(nativeRoot, transaction!);
  expect(
    await readFile(join(transactionRoot, 'cache', next.metadataPath), 'utf8'),
  ).toBe(next.files[next.metadataPath]);
  expect(await readFile(metadata, 'utf8')).toBe(old.files[old.metadataPath]);
  // The disk can hold the previous cache plus exactly one new payload.
  faults.secondCopy = Object.assign(
    new Error('no room for another staged copy'),
    { code: 'ENOSPC' },
  );
  const interruption = Error('synthetic restart after cache archive');
  faults.afterRename = (_from, to) => {
    if (to.endsWith('/previous')) throw interruption;
  };
  await expect(native.create(binding, receipt, active())).rejects.toBe(
    interruption,
  );
  faults.afterRename = undefined;
  expect(calls.map(([command]) => command)).toEqual([
    '--version',
    'list',
    'list',
    'list',
  ]);
  await native.prepare(binding, mount, active());
  expect(await readFile(metadata, 'utf8')).toBe(next.files[next.metadataPath]);
  await expect(
    native.create(binding, receipt, active()),
  ).resolves.toBeUndefined();
  const preserved = join(transactionRoot, 'previous');
  expect(await readFile(join(preserved, 'unknown'), 'utf8')).toBe(
    'retained unknown cache bytes',
  );
  expect(await readFile(join(preserved, old.metadataPath), 'utf8')).toBe(
    old.files[old.metadataPath],
  );
  expect(await readFile(join(nativeRoot, 'secrets', 'private'), 'utf8')).toBe(
    'retained native state',
  );
  expect(calls.filter(([command]) => command === 'create')).toHaveLength(1);
  await writeFile(metadata, 'corruption of installed current seal');
  await expect(native.create(binding, receipt, active())).rejects.toMatchObject(
    { code: 'PROVIDER_FAILED' },
  );
  expect(calls.filter(([command]) => command === 'create')).toHaveLength(1);
});

it.each(['foreground', 'capacity', 'fixed pool capacity'] as const)(
  'preserves the %s and cleanup errors across concurrent cancellation',
  async (kind) => {
    const f = await fixture();
    const person = await f.person('cleanup');
    const stop = new AbortController();
    const cleanup = Object.assign(new Error('synthetic stage cleanup failed'), {
      code: 'EIO',
    });
    const failure =
      kind === 'foreground'
        ? new DiskPoolForegroundDeferred()
        : kind === 'capacity'
          ? new PublicImageCacheBudgetExceeded({
              availableBytes: 50n,
              allocatedBytes: 100n,
            })
          : new DiskPoolBudgetExceeded(
              { availableBytes: 50n, allocatedBytes: 100n },
              { fixed: true },
            );
    faults.removeCopyStage = () => {
      stop.abort(Error('synthetic caller cancellation during cleanup'));
      throw cleanup;
    };
    const copied = seedPublicImageCache(
      f.source,
      f.image,
      person.native,
      stop.signal,
      {
        bytes: 4096n * 32n,
        blockBytes: 4096n,
        async beforeWrite(bytes) {
          if (bytes > 0n) throw failure;
        },
      },
    );
    await expect(copied).rejects.toBeInstanceOf(failure.constructor);
    await expect(copied).rejects.toMatchObject({
      cause: { errors: [failure, cleanup] },
      ...(kind === 'fixed pool capacity' && { fixed: true }),
    });
  },
);

it('keeps the ordinary unbudgeted seed cancellation reason when copy cleanup also fails', async () => {
  const f = await fixture();
  const person = await f.person('ordinary-cold');
  const stop = new AbortController();
  const reason = Error('synthetic cold start cancelled');
  faults.removeCopyStage = () => {
    stop.abort(reason);
    throw Error('synthetic stage cleanup failed');
  };
  await expect(
    seedPublicImageCache(f.source, f.image, person.native, stop.signal),
  ).rejects.toBe(reason);
});

it('batches budgeted beforeWrite and output.sync at 16 MiB strides with exact partial-tail flush', async () => {
  const stride = 16 * 1024 * 1024;
  const remainder = 3 * 1024 * 1024 + 123;
  const payload = Buffer.alloc(2 * stride + remainder);
  // Fill with non-repeating byte pattern so any slice/offset bug fails SHA-256.
  for (let i = 0; i < payload.length; i += 4096) {
    payload.writeUInt32LE(i, i);
  }
  const f = await fixture({ blobContents: payload });
  const person = await f.person('stride-tail');
  const syncsByFile = new Map<string, number>();
  const writesByFile = new Map<string, number>();
  const trace: string[] = [];
  faults.onStagedOpen = (path, file) => {
    const origWrite = file.writeFile.bind(file);
    const origSync = file.sync.bind(file);
    vi.spyOn(file, 'writeFile').mockImplementation(async (data) => {
      writesByFile.set(
        path,
        (writesByFile.get(path) ?? 0) + (data as Buffer).length,
      );
      return origWrite(data);
    });
    vi.spyOn(file, 'sync').mockImplementation(async () => {
      syncsByFile.set(path, (syncsByFile.get(path) ?? 0) + 1);
      trace.push(`sync:${writesByFile.get(path) ?? 0}`);
      return origSync();
    });
  };
  const beforeWrites: bigint[] = [];
  let checkpoints = 0;
  await seedPublicImageCache(f.source, f.image, person.native, active(), {
    bytes: BigInt(payload.length) + 1024n * 1024n,
    blockBytes: 4096n,
    async checkpoint() {
      checkpoints += 1;
    },
    async beforeWrite(bytes) {
      beforeWrites.push(bytes);
      if (bytes > 0n) trace.push(`before:${bytes}`);
    },
  });

  // Initial beforeWrite(0n) must remain present, and the 35 MiB + 123 byte
  // blob must emit exact [16 MiB, 16 MiB, 3 MiB + 123] strides.
  expect(beforeWrites[0]).toBe(0n);
  const largeStrides = beforeWrites.filter((b) => b > 10_000n);
  expect(largeStrides).toEqual([
    BigInt(stride),
    BigInt(stride),
    BigInt(remainder),
  ]);
  // Pre-write authorization must precede each stride's post-write sync.
  const blobTrace = trace.slice(-6);
  expect(blobTrace).toEqual([
    `before:${stride}`,
    `sync:${stride}`,
    `before:${stride}`,
    `sync:${2 * stride}`,
    `before:${remainder}`,
    `sync:${payload.length}`,
  ]);
  // 4 files total: 3 tiny files (1 sync each) + 1 large blob (3 syncs).
  const syncCounts = [...syncsByFile.values()].sort((a, b) => a - b);
  expect(syncCounts).toEqual([1, 1, 1, 3]);
  // Sub-stride checkpoint ran between 256 KiB write chunks.
  expect(checkpoints).toBeGreaterThan(100);
  // Copied bytes match source SHA-256 identically and pass full verify.
  const copied = await readFile(join(person.cache, f.blobPath));
  expect(copied.length).toBe(payload.length);
  expect(hash(copied)).toBe(hash(payload));
  await expect(
    verifySeededPublicImageCache(f.source, f.image, person.native, active()),
  ).resolves.toBeUndefined();
});

it('flushes exact 16 MiB files once with no empty tail and yields mid-stride on foreground checkpoint', async () => {
  const stride = 16 * 1024 * 1024;
  const payload = Buffer.alloc(stride, 0x5a);
  const f = await fixture({ blobContents: payload });
  const exactPerson = await f.person('exact-16m');
  const syncs: number[] = [];
  faults.onStagedOpen = (_path, file) => {
    let count = 0;
    const origSync = file.sync.bind(file);
    vi.spyOn(file, 'sync').mockImplementation(async () => {
      count += 1;
      return origSync();
    });
    const origClose = file.close.bind(file);
    vi.spyOn(file, 'close').mockImplementation(async () => {
      syncs.push(count);
      return origClose();
    });
  };
  const positiveWrites: bigint[] = [];
  await seedPublicImageCache(f.source, f.image, exactPerson.native, active(), {
    bytes: BigInt(stride) + 1024n * 1024n,
    blockBytes: 4096n,
    async beforeWrite(bytes) {
      if (bytes > 0n) positiveWrites.push(bytes);
    },
  });
  expect(positiveWrites.filter((b) => b > 10_000n)).toEqual([BigInt(stride)]);
  expect(syncs).toEqual([1, 1, 1, 1]);

  // Mid-stride foreground yield must interrupt well before 16 MiB and clean up staging.
  faults.onStagedOpen = undefined;
  const yieldPerson = await f.person('yield-mid-stride');
  let checks = 0;
  await expect(
    seedPublicImageCache(f.source, f.image, yieldPerson.native, active(), {
      bytes: BigInt(stride) + 1024n * 1024n,
      blockBytes: 4096n,
      async checkpoint() {
        if (++checks === 3) throw new DiskPoolForegroundDeferred();
      },
    }),
  ).rejects.toBeInstanceOf(DiskPoolForegroundDeferred);
  expect(checks).toBe(3);
  expect(await readdir(yieldPerson.native)).toEqual([]);
});

it('verifies multi-chunk (>4 MiB) seeded files with full SHA-256 and detects tail corruption', async () => {
  const payload = Buffer.alloc(5 * 1024 * 1024 + 17, 0x33);
  payload[0] = 0x11;
  payload[payload.length - 1] = 0x77;
  const f = await fixture({ blobContents: payload });
  const person = await f.person('verify-2m');
  await seedPublicImageCache(f.source, f.image, person.native, active());
  await expect(
    verifySeededPublicImageCache(f.source, f.image, person.native, active()),
  ).resolves.toBeUndefined();

  // Flip the very last byte (in the 3rd 2 MiB read chunk) -> MUST fail full SHA-256.
  const diskBlob = join(person.cache, f.blobPath);
  const corrupted = Buffer.from(payload);
  corrupted[corrupted.length - 1] = 0x78;
  await writeFile(diskBlob, corrupted, { mode: 0o600 });
  await expect(
    verifySeededPublicImageCache(f.source, f.image, person.native, active()),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
});

it.skipIf(
  process.platform !== 'darwin' ||
    process.env.ALLRICE_RUN_APFS_DISK_POOL !== '1',
)(
  'fills all three encrypted APFS stocks, claims one offline and refills the exact vacancy',
  { tags: ['manual:ALLRICE_RUN_APFS_DISK_POOL'], timeout: 240_000 },
  async () => {
    const f = await fixture();
    const root = join(f.root, 'disks');
    const keyRoot = join(f.root, 'keys');
    const keys = new FilePersonVmKeyStore(keyRoot);
    const disk = new ApfsPersonVmDisk({ root, keys, capacityGiB: 8 });
    const platform = new MacosPersonVmDiskPool({
      root,
      keyRoot,
      keys,
      disk,
      capacityGiB: 8,
      image: f.image,
      imageCache: f.source,
    });
    const pool = new PersonVmDiskPool(
      root,
      {
        withLock: (_kind, signal, work) =>
          work({
            signal,
            ownerSignal: signal,
            assertOwned: async () => {},
            foregroundStarting: async () => false,
          }),
      },
      () => {},
      {
        platform,
        source: platform.source,
        minimumFreeBytes: 0n,
        reserveBytes: 512n * 1024n ** 2n,
        cleanupTimeoutMs: 30_000,
      },
    );
    const ledger = new DiskPoolLedger(root);
    const signal = AbortSignal.timeout(215_000);
    const owner = {
      vmId: randomUUID(),
      organizationId: randomUUID(),
      personId: randomUUID(),
    };
    async function verifyCleanup() {
      try {
        // A failed test must not recursively remove a possibly mounted image.
        const cleanup = AbortSignal.timeout(20_000);
        for (const { entry } of (await ledger.read(cleanup)).slots)
          if (entry) await platform.unmountDisk(entry.ref, cleanup);
        await disk.verifyOffline({ vmId: owner.vmId, tier: 'warm' }, cleanup);
      } catch (error) {
        roots.splice(roots.indexOf(f.root), 1);
        throw new Error('Isolated APFS cleanup unconfirmed: ' + f.root, {
          cause: error,
        });
      }
    }
    try {
      for (let i = 0; i < 3; i++) await pool.refill(signal);
      const initial = (await ledger.read(signal)).slots;
      expect(initial.map(({ entry }) => entry?.state)).toEqual([
        'ready',
        'ready',
        'ready',
      ]);
      for (const { entry } of initial) {
        if (entry?.state !== 'ready') throw Error('Stock proof missing');
        const offlineProof = JSON.parse(
          await platform.inspectStock(entry, signal),
        );
        const storedProof = JSON.parse(entry.proof);
        expect(storedProof).toMatchObject(offlineProof);
        expect(typeof storedProof.cache).toBe('string');
      }
      expect(
        await pool.claim(owner, randomUUID(), 'admin', {
          signal,
          assertCurrent: async () => {},
          assertOwner: async () => {},
        }),
      ).toBe(true);
      const { bound, slots } = await ledger.read(signal);
      const claim = bound.get(owner.vmId)!;
      expect(claim).toMatchObject({
        ref: slots[0]?.entry?.ref,
        intent: { owner },
      });
      expect(await platform.inspectBinding(claim, signal)).toBe('bound');

      await pool.refill(signal);
      const refilled = await ledger.read(signal);
      expect(refilled.slots.map(({ entry }) => entry?.state)).toEqual([
        'ready',
        'ready',
        'ready',
      ]);
      expect(refilled.slots[0]?.entry?.ref).not.toBe(claim.ref);
      expect(refilled.slots.slice(1)).toEqual(initial.slice(1));
      expect(refilled.bound.get(owner.vmId)).toEqual(claim);
    } finally {
      await verifyCleanup();
    }
  },
);

it.skipIf(
  process.platform !== 'darwin' ||
    process.env.ALLRICE_RUN_APFS_DISK_POOL !== '1',
)(
  'opens a real encrypted v1 account disk and retires a real encrypted v1 stock after device-number drift',
  { tags: ['manual:ALLRICE_RUN_APFS_DISK_POOL'], timeout: 60_000 },
  async () => {
    const f = await fixture();
    const root = join(f.root, 'disks');
    const keyRoot = join(f.root, 'keys');
    const keys = new FilePersonVmKeyStore(keyRoot);
    const options = { root, keyRoot, capacityGiB: 1 };
    const disk = new ApfsPersonVmDisk({ ...options, keys });
    const platform = new MacosPersonVmDiskPool({
      ...options,
      disk,
      keys,
      image: f.image,
      imageCache: f.source,
    });
    const ref = { vmId: randomUUID(), tier: 'warm' as const };
    const stock = { ref: randomUUID(), source: platform.source };
    const signal = AbortSignal.timeout(45_000);
    await disk.create(ref, signal);
    const actual = await lstat(disk.poolFiles(ref).image, { bigint: true });
    const device = actual.dev === 16777234n ? '16777229' : '16777234';
    await writeFile(
      disk.poolFiles(ref).manifest,
      JSON.stringify({
        version: 1,
        vmId: ref.vmId,
        device,
        inode: String(actual.ino),
      }),
    );
    const restarted = new ApfsPersonVmDisk({ ...options, keys });
    async function verifyCleanup() {
      try {
        const cleanup = AbortSignal.timeout(10_000);
        await restarted.detach(ref, cleanup);
        await restarted.verifyOffline(ref, cleanup);
      } catch (error) {
        roots.splice(roots.indexOf(f.root), 1);
        throw new Error('Isolated APFS cleanup unconfirmed: ' + f.root, {
          cause: error,
        });
      }
    }
    try {
      expect((await restarted.inspect(ref.vmId, signal)).state).toBe('ready');
      const mount = await restarted.attach(ref, signal);
      const bytes = join(mount, 'pr9d-persisted');
      await writeFile(bytes, 'encrypted APFS after reboot');
      expect(await restarted.verifyAttachedMount(ref, signal)).toBe(mount);
      await restarted.detach(ref, signal);
      await restarted.attach(ref, signal);
      expect(await readFile(bytes, 'utf8')).toBe('encrypted APFS after reboot');
      await restarted.detach(ref, signal);

      const keyPath = keys.filePath(ref.vmId);
      const original = await readFile(keyPath);
      try {
        await writeFile(keyPath, 'x'.repeat(96));
        expect((await restarted.inspect(ref.vmId, signal)).state).toBe(
          'unknown',
        );
      } finally {
        await writeFile(keyPath, original);
        original.fill(0);
      }

      await platform.createEncryptedDisk(stock.ref, signal);
      const observed = JSON.parse(await platform.inspectStock(stock, signal));
      const image = { device, inode: observed.image.inode };
      const key = { device, inode: observed.key.inode };
      const stockRoot = join(root, '.preprovision-images');
      await writeFile(
        join(stockRoot, 'manifests', `${stock.ref}.json`),
        JSON.stringify({
          version: 1,
          vmId: stock.ref,
          ...image,
        }),
      );
      const proof = JSON.stringify({ image, key });
      expect(
        await MacosPersonVmDiskPool.verifyStockInventory(
          options,
          [
            {
              index: 0,
              revision: 2,
              entry: { ...stock, state: 'ready', proof },
            },
          ],
          signal,
        ),
      ).toBe(true);
      await platform.destroyStock({ ...stock, proof }, signal);
      await expect(
        lstat(join(stockRoot, 'warm', `${stock.ref}.sparseimage`)),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await verifyCleanup();
    }
  },
);

describe('PR6 OCI cache seed receipt and 7-class adversarial fallback suite', () => {
  it('captures complete fstat metadata after fsync and verifies cache hit without reading file bytes', async () => {
    const f = await fixture();
    const person = await f.person('receipt-hit');
    const seed = await seedPublicImageCache(
      f.source,
      f.image,
      person.native,
      active(),
    );
    expect(isValidPublicImageCacheSeed(seed)).toBe(true);
    expect(seed.version).toBe(1);
    expect(seed.image).toBe(f.image);
    expect(seed.manifestSha256).toBe(f.source.manifestSha256);
    expect(seed.root.relPath).toBe('.');
    expect(seed.directories.map((d) => d.relPath)).toEqual([
      '.',
      'flat',
      'flat/blobs',
      'flat/refs',
      'layers',
      'manifests',
    ]);
    expect(seed.directories.every((d) => d.dev === seed.root.dev)).toBe(true);
    expect(seed.files).toHaveLength(4);
    expect(seed.files.every((entry) => entry.dev === seed.root.dev)).toBe(true);

    let fileByteReads = 0;
    faults.onCacheReadOpen = (_path, file) => {
      const origRead = file.read.bind(file);
      vi.spyOn(file, 'read').mockImplementation(((...args: unknown[]) => {
        fileByteReads += 1;
        return (origRead as (...a: unknown[]) => unknown)(...args);
      }) as typeof file.read);
    };
    const beforeStats = readPublicImageCacheReceiptStats();
    const result = await verifySeededPublicImageCacheWithReceipt(
      f.source,
      f.image,
      person.native,
      active(),
      { receipt: seed },
    );
    expect(result).toEqual({
      cacheReceipt: 'hit',
      verifiedFiles: 4,
      verifiedDirectories: 6,
    });
    expect(fileByteReads).toBe(0);
    expect(readPublicImageCacheReceiptStats().hitCount).toBe(
      beforeStats.hitCount + 1,
    );

    // Simulating APFS detach/remount assigning a new mount st_dev: all live
    // dirs/files share the live rootDev while receipt internal dev consistency holds.
    const remountedSeed: PublicImageCacheSeed = {
      ...seed,
      root: { ...seed.root, dev: '99999999' },
      directories: seed.directories.map((d) => ({ ...d, dev: '99999999' })),
      files: seed.files.map((entry) => ({ ...entry, dev: '99999999' })),
    };
    const remountResult = await verifySeededPublicImageCacheWithReceipt(
      f.source,
      f.image,
      person.native,
      active(),
      { receipt: remountedSeed },
    );
    expect(remountResult).toEqual({
      cacheReceipt: 'hit',
      verifiedFiles: 4,
      verifiedDirectories: 6,
    });
    expect(fileByteReads).toBe(0);
  });

  it('falls back fail-closed on missing receipt, invalid receipt, seal mismatch, or file sha256 mismatch', async () => {
    const f = await fixture();
    const person = await f.person('receipt-meta-fallback');
    const seed = await seedPublicImageCache(
      f.source,
      f.image,
      person.native,
      active(),
    );
    const cases: readonly {
      label: string;
      receipt: PublicImageCacheSeed | null | undefined;
      expectedReason: PublicImageCacheVerifyFallbackReason;
    }[] = [
      {
        label: 'missing',
        receipt: undefined,
        expectedReason: 'missing-receipt',
      },
      {
        label: 'null-invalid',
        receipt: null,
        expectedReason: 'invalid-receipt',
      },
      {
        label: 'bad-version',
        receipt: { ...seed, version: 2 } as unknown as PublicImageCacheSeed,
        expectedReason: 'invalid-receipt',
      },
      {
        label: 'inconsistent-dev',
        receipt: {
          ...seed,
          files: seed.files.map((entry, idx) =>
            idx === 0 ? { ...entry, dev: '1234567890' } : entry,
          ),
        },
        expectedReason: 'invalid-receipt',
      },
      {
        label: 'seal-mismatch',
        receipt: { ...seed, manifestSha256: '0'.repeat(64) },
        expectedReason: 'seal-mismatch',
      },
      {
        label: 'file-sha256-mismatch',
        receipt: {
          ...seed,
          files: seed.files.map((entry, idx) =>
            idx === 0 ? { ...entry, sha256: 'f'.repeat(64) } : entry,
          ),
        },
        expectedReason: 'file-sha256-mismatch',
      },
    ];
    for (const c of cases) {
      const before = readPublicImageCacheReceiptStats();
      const fallbacks: PublicImageCacheVerifyFallbackReason[] = [];
      const result = await verifySeededPublicImageCacheWithReceipt(
        f.source,
        f.image,
        person.native,
        active(),
        {
          receipt: c.receipt,
          onFallback: (reason) => fallbacks.push(reason),
        },
      );
      expect(result, c.label).toEqual({
        cacheReceipt: 'fallback-full',
        reason: c.expectedReason,
        verifiedFiles: 4,
      });
      expect(fallbacks, c.label).toEqual([c.expectedReason]);
      const after = readPublicImageCacheReceiptStats();
      expect(after.fallbackCount, c.label).toBe(before.fallbackCount + 1);
      expect(after.fallbackByReason[c.expectedReason], c.label).toBe(
        (before.fallbackByReason[c.expectedReason] ?? 0) + 1,
      );
    }
  });

  it('Adversarial #1: utimes/futimes restoring exact bit-for-bit mtimeNs is caught via ctimeNs and falls back', async () => {
    const f = await fixture();
    const person = await f.person('adv-1-utimes');
    await seedPublicImageCache(f.source, f.image, person.native, active());
    const diskBlob = join(person.cache, f.blobPath);
    // Align mtime to an exact integer second before capturing receipt so
    // restoring mtime via utimes/futimes reproduces the exact mtimeNs bit-for-bit.
    const wholeSec = Math.floor(Date.now() / 1000) - 60;
    await utimes(diskBlob, wholeSec, wholeSec);
    const seed = await seedPublicImageCache(
      f.source,
      f.image,
      person.native,
      active(),
    );
    const seededBlob = seed.files.find(
      (entry) => entry.relPath === f.blobPath,
    )!;
    expect(seededBlob.mtimeNs).toBe(String(BigInt(wholeSec) * 1_000_000_000n));

    // Subcase 1a: futimes touches metadata and restores exact mtimeNs without
    // changing file bytes -> ctimeNs changes -> must NOT hit, must fallback & pass.
    await new Promise((r) => setTimeout(r, 15));
    const handle = await open(diskBlob, 'r+');
    try {
      await handle.utimes(wholeSec, wholeSec);
    } finally {
      await handle.close();
    }
    const statAfterFutimes = await lstat(diskBlob, { bigint: true });
    expect(String(statAfterFutimes.mtimeNs)).toBe(seededBlob.mtimeNs);
    expect(String(statAfterFutimes.ctimeNs)).not.toBe(seededBlob.ctimeNs);

    const fallbacksA: PublicImageCacheVerifyFallbackReason[] = [];
    const resultA = await verifySeededPublicImageCacheWithReceipt(
      f.source,
      f.image,
      person.native,
      active(),
      { receipt: seed, onFallback: (r) => fallbacksA.push(r) },
    );
    expect(resultA).toEqual({
      cacheReceipt: 'fallback-full',
      reason: 'file-stat-mismatch',
      verifiedFiles: 4,
    });
    expect(fallbacksA).toEqual(['file-stat-mismatch']);

    // Subcase 1b: modify content with exact same size AND restore exact mtimeNs
    // via utimes -> ctimeNs catches tamper -> fallback full SHA-256 rejects!
    const forged = Buffer.from(blob);
    forged[0] = forged[0]! ^ 0xff;
    expect(forged.length).toBe(Buffer.byteLength(blob));
    await writeFile(diskBlob, forged, { mode: 0o600 });
    await utimes(diskBlob, wholeSec, wholeSec);
    const statAfterForge = await lstat(diskBlob, { bigint: true });
    expect(String(statAfterForge.size)).toBe(seededBlob.size);
    expect(String(statAfterForge.mtimeNs)).toBe(seededBlob.mtimeNs);
    expect(String(statAfterForge.ctimeNs)).not.toBe(seededBlob.ctimeNs);

    const fallbacksB: PublicImageCacheVerifyFallbackReason[] = [];
    await expect(
      verifySeededPublicImageCacheWithReceipt(
        f.source,
        f.image,
        person.native,
        active(),
        { receipt: seed, onFallback: (r) => fallbacksB.push(r) },
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    expect(fallbacksB).toEqual(['file-stat-mismatch']);
  });

  it('Adversarial #2: same-size content rewrite triggers fallback and full SHA-256 rejects tamper', async () => {
    const f = await fixture();
    const person = await f.person('adv-2-same-size');
    const seed = await seedPublicImageCache(
      f.source,
      f.image,
      person.native,
      active(),
    );
    const diskLayer = join(person.cache, layerPath);
    const seededLayer = seed.files.find(
      (entry) => entry.relPath === layerPath,
    )!;
    const tampered = Buffer.from(layer);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0x01;
    expect(tampered.length).toBe(Number(seededLayer.size));
    await new Promise((r) => setTimeout(r, 15));
    await writeFile(diskLayer, tampered, { mode: 0o600 });
    expect((await lstat(diskLayer, { bigint: true })).size).toBe(
      BigInt(seededLayer.size),
    );

    const fallbacks: PublicImageCacheVerifyFallbackReason[] = [];
    await expect(
      verifySeededPublicImageCacheWithReceipt(
        f.source,
        f.image,
        person.native,
        active(),
        { receipt: seed, onFallback: (r) => fallbacks.push(r) },
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    expect(fallbacks).toEqual(['file-stat-mismatch']);
  });

  it('Adversarial #3: rename swap of single file or entire directory is caught and falls back', async () => {
    const f = await fixture();
    const person = await f.person('adv-3-rename');
    const seed = await seedPublicImageCache(
      f.source,
      f.image,
      person.native,
      active(),
    );

    // 3a. Single file rename swap with identical content (different inode + ctimeNs)
    const diskBlob = join(person.cache, f.blobPath);
    const oldIno = (await lstat(diskBlob, { bigint: true })).ino;
    const swapTmp = join(person.mount, 'swap-blob');
    await writeFile(swapTmp, blob, { mode: 0o600 });
    await rename(swapTmp, diskBlob);
    expect((await lstat(diskBlob, { bigint: true })).ino).not.toBe(oldIno);

    const fileSwapFallbacks: PublicImageCacheVerifyFallbackReason[] = [];
    const fileSwapResult = await verifySeededPublicImageCacheWithReceipt(
      f.source,
      f.image,
      person.native,
      active(),
      { receipt: seed, onFallback: (r) => fileSwapFallbacks.push(r) },
    );
    expect(fileSwapResult.cacheReceipt).toBe('fallback-full');
    expect(fileSwapFallbacks).toHaveLength(1);

    // 3a-isolated. Refresh parent dir ctimeNs to prove file-level ino mismatch
    // itself catches single-file rename swap even if parent dir ctime matched.
    const blobsDirStat = await lstat(join(person.cache, 'flat/blobs'), {
      bigint: true,
    });
    const receiptWithCurrentParentDir: PublicImageCacheSeed = {
      ...seed,
      directories: seed.directories.map((d) =>
        d.relPath === 'flat/blobs'
          ? { ...d, ctimeNs: String(blobsDirStat.ctimeNs) }
          : d,
      ),
    };
    const isolatedInoFallbacks: PublicImageCacheVerifyFallbackReason[] = [];
    const isolatedInoResult = await verifySeededPublicImageCacheWithReceipt(
      f.source,
      f.image,
      person.native,
      active(),
      {
        receipt: receiptWithCurrentParentDir,
        onFallback: (r) => isolatedInoFallbacks.push(r),
      },
    );
    expect(isolatedInoResult).toEqual({
      cacheReceipt: 'fallback-full',
      reason: 'file-stat-mismatch',
      verifiedFiles: 4,
    });
    expect(isolatedInoFallbacks).toEqual(['file-stat-mismatch']);

    // 3b. Single-file rename swap with forged bytes must trigger fallback and reject.
    const forgedSwapTmp = join(person.mount, 'swap-forged-blob');
    await writeFile(forgedSwapTmp, 'forged single-file swap bytes', {
      mode: 0o600,
    });
    await rename(forgedSwapTmp, diskBlob);
    const forgedSingleFallbacks: PublicImageCacheVerifyFallbackReason[] = [];
    await expect(
      verifySeededPublicImageCacheWithReceipt(
        f.source,
        f.image,
        person.native,
        active(),
        { receipt: seed, onFallback: (r) => forgedSingleFallbacks.push(r) },
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    expect(forgedSingleFallbacks).toHaveLength(1);

    // Restore valid blob before whole-directory rename tests.
    await writeFile(diskBlob, blob, { mode: 0o600 });

    // Re-capture clean receipt, then swap an entire directory via rename!
    const cleanSeed = await seedPublicImageCache(
      f.source,
      f.image,
      person.native,
      active(),
    );
    const layersDir = join(person.cache, 'layers');
    const oldLayersIno = (await lstat(layersDir, { bigint: true })).ino;
    const cloneDir = join(person.mount, 'layers-clone');
    await mkdir(cloneDir, { mode: 0o700 });
    await writeFile(join(cloneDir, layerPath.split('/')[1]!), layer, {
      mode: 0o600,
    });
    const oldBackup = join(person.mount, 'layers-old');
    await rename(layersDir, oldBackup);
    await rename(cloneDir, layersDir);
    await rm(oldBackup, { recursive: true, force: true });
    expect((await lstat(layersDir, { bigint: true })).ino).not.toBe(
      oldLayersIno,
    );

    const dirSwapFallbacks: PublicImageCacheVerifyFallbackReason[] = [];
    const dirSwapResult = await verifySeededPublicImageCacheWithReceipt(
      f.source,
      f.image,
      person.native,
      active(),
      { receipt: cleanSeed, onFallback: (r) => dirSwapFallbacks.push(r) },
    );
    expect(dirSwapResult).toEqual({
      cacheReceipt: 'fallback-full',
      reason: 'directory-mismatch',
      verifiedFiles: 4,
    });
    expect(dirSwapFallbacks).toEqual(['directory-mismatch']);

    // Whole directory rename swap containing tampered bytes must fail closed!
    const forgedDir = join(person.mount, 'layers-forged');
    await mkdir(forgedDir, { mode: 0o700 });
    await writeFile(
      join(forgedDir, layerPath.split('/')[1]!),
      'forged layer content',
      { mode: 0o600 },
    );
    const oldBackup2 = join(person.mount, 'layers-old-2');
    await rename(layersDir, oldBackup2);
    await rename(forgedDir, layersDir);
    await rm(oldBackup2, { recursive: true, force: true });

    const dirForgeFallbacks: PublicImageCacheVerifyFallbackReason[] = [];
    await expect(
      verifySeededPublicImageCacheWithReceipt(
        f.source,
        f.image,
        person.native,
        active(),
        { receipt: cleanSeed, onFallback: (r) => dirForgeFallbacks.push(r) },
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    expect(dirForgeFallbacks).toEqual(['directory-mismatch']);

    // 3d. Root `cache/` directory rename swap with identical cloned tree must be caught.
    const personRootSwap = await f.person('adv-3d-root-cache-rename');
    const rootSwapSeed = await seedPublicImageCache(
      f.source,
      f.image,
      personRootSwap.native,
      active(),
    );
    const cloneParent = join(personRootSwap.mount, 'cloned-native');
    await mkdir(cloneParent, { mode: 0o700 });
    await seedPublicImageCache(f.source, f.image, cloneParent, active());
    const oldRootCache = join(personRootSwap.mount, 'old-root-cache');
    await rename(personRootSwap.cache, oldRootCache);
    await rename(join(cloneParent, 'cache'), personRootSwap.cache);
    await rm(oldRootCache, { recursive: true, force: true });
    const rootSwapFallbacks: PublicImageCacheVerifyFallbackReason[] = [];
    const rootSwapResult = await verifySeededPublicImageCacheWithReceipt(
      f.source,
      f.image,
      personRootSwap.native,
      active(),
      { receipt: rootSwapSeed, onFallback: (r) => rootSwapFallbacks.push(r) },
    );
    expect(rootSwapResult).toEqual({
      cacheReceipt: 'fallback-full',
      reason: 'directory-mismatch',
      verifiedFiles: 4,
    });
    expect(rootSwapFallbacks).toEqual(['directory-mismatch']);
  });

  it('Adversarial #4: hard link (nlink > 1) is rejected as file-nlink-invalid and full verification fails', async () => {
    const f = await fixture();
    const person = await f.person('adv-4-hardlink');
    const seed = await seedPublicImageCache(
      f.source,
      f.image,
      person.native,
      active(),
    );
    const diskBlob = join(person.cache, f.blobPath);
    // Linking outside cache/ leaves all cache directory ctimeNs untouched so
    // the file-level nlink === 1n check directly intercepts the hard link.
    const externalLink = join(person.mount, 'external-hardlink');
    await link(diskBlob, externalLink);
    expect((await lstat(diskBlob, { bigint: true })).nlink).toBe(2n);

    const fallbacks: PublicImageCacheVerifyFallbackReason[] = [];
    await expect(
      verifySeededPublicImageCacheWithReceipt(
        f.source,
        f.image,
        person.native,
        active(),
        { receipt: seed, onFallback: (r) => fallbacks.push(r) },
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    expect(fallbacks).toEqual(['file-nlink-invalid']);
  });

  it('Adversarial #5: file symlink and directory symlink are blocked by O_NOFOLLOW and full verification fails', async () => {
    const f = await fixture();

    // 5a. File replaced with symlink to valid bytes
    const personFile = await f.person('adv-5a-file-symlink');
    const fileSeed = await seedPublicImageCache(
      f.source,
      f.image,
      personFile.native,
      active(),
    );
    const diskBlob = join(personFile.cache, f.blobPath);
    const outsideBlob = join(personFile.mount, 'real-blob');
    await rename(diskBlob, outsideBlob);
    await symlink(outsideBlob, diskBlob);
    // Refresh parent dir ctimeNs in a copy of the receipt to prove file-level
    // O_NOFOLLOW itself catches ELOOP even if directory ctime matched.
    const blobsDirStat = await lstat(join(personFile.cache, 'flat/blobs'), {
      bigint: true,
    });
    const receiptWithCurrentDirCtime: PublicImageCacheSeed = {
      ...fileSeed,
      directories: fileSeed.directories.map((d) =>
        d.relPath === 'flat/blobs'
          ? { ...d, ctimeNs: String(blobsDirStat.ctimeNs) }
          : d,
      ),
    };
    const fileSymlinkFallbacks: PublicImageCacheVerifyFallbackReason[] = [];
    await expect(
      verifySeededPublicImageCacheWithReceipt(
        f.source,
        f.image,
        personFile.native,
        active(),
        {
          receipt: receiptWithCurrentDirCtime,
          onFallback: (r) => fileSymlinkFallbacks.push(r),
        },
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    expect(fileSymlinkFallbacks).toEqual(['file-open-failed']);

    // 5b. Directory replaced with symlink to valid directory
    const personDir = await f.person('adv-5b-dir-symlink');
    const dirSeed = await seedPublicImageCache(
      f.source,
      f.image,
      personDir.native,
      active(),
    );
    const layersDir = join(personDir.cache, 'layers');
    const outsideLayers = join(personDir.mount, 'real-layers');
    await rename(layersDir, outsideLayers);
    await symlink(outsideLayers, layersDir);
    const cacheRootStat = await lstat(personDir.cache, { bigint: true });
    const receiptWithCurrentRootCtime: PublicImageCacheSeed = {
      ...dirSeed,
      root: { ...dirSeed.root, ctimeNs: String(cacheRootStat.ctimeNs) },
      directories: dirSeed.directories.map((d) =>
        d.relPath === '.'
          ? { ...d, ctimeNs: String(cacheRootStat.ctimeNs) }
          : d,
      ),
    };
    const dirSymlinkFallbacks: PublicImageCacheVerifyFallbackReason[] = [];
    await expect(
      verifySeededPublicImageCacheWithReceipt(
        f.source,
        f.image,
        personDir.native,
        active(),
        {
          receipt: receiptWithCurrentRootCtime,
          onFallback: (r) => dirSymlinkFallbacks.push(r),
        },
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    expect(dirSymlinkFallbacks).toEqual(['directory-mismatch']);
  });

  it('Adversarial #6: extra files, missing files, and missing directories trigger entry-set-mismatch fallback', async () => {
    const f = await fixture();

    // 6a. Extra file in subdirectory -> triggers entry-set-mismatch fallback
    const personExtra = await f.person('adv-6a-extra');
    const extraSeed = await seedPublicImageCache(
      f.source,
      f.image,
      personExtra.native,
      active(),
    );
    await writeFile(
      join(personExtra.cache, 'layers', 'unexpected.erofs'),
      'stray file',
      { mode: 0o600 },
    );
    const extraFallbacks: PublicImageCacheVerifyFallbackReason[] = [];
    const extraResult = await verifySeededPublicImageCacheWithReceipt(
      f.source,
      f.image,
      personExtra.native,
      active(),
      { receipt: extraSeed, onFallback: (r) => extraFallbacks.push(r) },
    );
    expect(extraResult).toEqual({
      cacheReceipt: 'fallback-full',
      reason: 'entry-set-mismatch',
      verifiedFiles: 4,
    });
    expect(extraFallbacks).toEqual(['entry-set-mismatch']);

    // 6b. Missing file -> triggers entry-set-mismatch fallback & full SHA-256 fails
    const personMissingFile = await f.person('adv-6b-missing-file');
    const missingFileSeed = await seedPublicImageCache(
      f.source,
      f.image,
      personMissingFile.native,
      active(),
    );
    await rm(join(personMissingFile.cache, layerPath));
    const missingFileFallbacks: PublicImageCacheVerifyFallbackReason[] = [];
    await expect(
      verifySeededPublicImageCacheWithReceipt(
        f.source,
        f.image,
        personMissingFile.native,
        active(),
        {
          receipt: missingFileSeed,
          onFallback: (r) => missingFileFallbacks.push(r),
        },
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    expect(missingFileFallbacks).toEqual(['entry-set-mismatch']);

    // 6c. Missing directory -> triggers entry-set-mismatch fallback & full SHA-256 fails
    const personMissingDir = await f.person('adv-6c-missing-dir');
    const missingDirSeed = await seedPublicImageCache(
      f.source,
      f.image,
      personMissingDir.native,
      active(),
    );
    await rm(join(personMissingDir.cache, 'layers'), {
      recursive: true,
      force: true,
    });
    const missingDirFallbacks: PublicImageCacheVerifyFallbackReason[] = [];
    await expect(
      verifySeededPublicImageCacheWithReceipt(
        f.source,
        f.image,
        personMissingDir.native,
        active(),
        {
          receipt: missingDirSeed,
          onFallback: (r) => missingDirFallbacks.push(r),
        },
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    expect(missingDirFallbacks).toEqual(['entry-set-mismatch']);
  });

  it('Adversarial #7: truncate then extend back to original size is caught and rejected by full SHA-256 fallback', async () => {
    const f = await fixture();
    const person = await f.person('adv-7-truncate-extend');
    await seedPublicImageCache(f.source, f.image, person.native, active());
    const diskBlob = join(person.cache, f.blobPath);
    const wholeSec = Math.floor(Date.now() / 1000) - 30;
    await utimes(diskBlob, wholeSec, wholeSec);
    const seed = await seedPublicImageCache(
      f.source,
      f.image,
      person.native,
      active(),
    );
    const seededBlob = seed.files.find(
      (entry) => entry.relPath === f.blobPath,
    )!;
    const origSize = Number(seededBlob.size);

    await new Promise((r) => setTimeout(r, 15));
    await truncate(diskBlob, origSize - 1);
    await truncate(diskBlob, origSize);
    await utimes(diskBlob, wholeSec, wholeSec);
    const afterStat = await lstat(diskBlob, { bigint: true });
    expect(String(afterStat.size)).toBe(seededBlob.size);
    expect(String(afterStat.mtimeNs)).toBe(seededBlob.mtimeNs);
    expect(String(afterStat.ctimeNs)).not.toBe(seededBlob.ctimeNs);

    const fallbacks: PublicImageCacheVerifyFallbackReason[] = [];
    await expect(
      verifySeededPublicImageCacheWithReceipt(
        f.source,
        f.image,
        person.native,
        active(),
        { receipt: seed, onFallback: (r) => fallbacks.push(r) },
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    expect(fallbacks).toEqual(['file-stat-mismatch']);
  });

  it('isolates throwing onFallback telemetry callbacks and handles chmod drift, extra dirs, dangling symlinks, and file-as-dir', async () => {
    const f = await fixture();

    // P1-3: throwing onFallback callback must NEVER abort fail-closed fallback.
    const personCallback = await f.person('adv-callback-isolation');
    await seedPublicImageCache(
      f.source,
      f.image,
      personCallback.native,
      active(),
    );
    const callbackResult = await verifySeededPublicImageCacheWithReceipt(
      f.source,
      f.image,
      personCallback.native,
      active(),
      {
        receipt: undefined,
        onFallback() {
          throw new Error('synthetic telemetry observer crash');
        },
      },
    );
    expect(callbackResult).toEqual({
      cacheReceipt: 'fallback-full',
      reason: 'missing-receipt',
      verifiedFiles: 4,
    });

    // File chmod drift: 0o600 -> 0o400 (still private, fallback full SHA-256 passes)
    // and 0o600 -> 0o644 (group/world writable/readable drift -> full check mode check).
    const personChmod = await f.person('adv-chmod');
    const chmodSeed = await seedPublicImageCache(
      f.source,
      f.image,
      personChmod.native,
      active(),
    );
    const chmodBlob = join(personChmod.cache, f.blobPath);
    await chmod(chmodBlob, 0o400);
    const chmodFileFallbacks: PublicImageCacheVerifyFallbackReason[] = [];
    const chmodFileResult = await verifySeededPublicImageCacheWithReceipt(
      f.source,
      f.image,
      personChmod.native,
      active(),
      {
        receipt: chmodSeed,
        onFallback: (r) => chmodFileFallbacks.push(r),
      },
    );
    expect(chmodFileResult).toEqual({
      cacheReceipt: 'fallback-full',
      reason: 'file-stat-mismatch',
      verifiedFiles: 4,
    });
    expect(chmodFileFallbacks).toEqual(['file-stat-mismatch']);

    // File chmod to group-writable 0o620 -> receipt rejects AND full SHA-256 rejects.
    await chmod(chmodBlob, 0o620);
    await expect(
      verifySeededPublicImageCacheWithReceipt(
        f.source,
        f.image,
        personChmod.native,
        active(),
        { receipt: chmodSeed },
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });

    // Directory chmod to group-writable 0o720 -> receipt rejects AND full SHA-256 rejects.
    await chmod(chmodBlob, 0o600);
    const layersDir = join(personChmod.cache, 'layers');
    await chmod(layersDir, 0o720);
    try {
      const dirModeFallbacks: PublicImageCacheVerifyFallbackReason[] = [];
      await expect(
        verifySeededPublicImageCacheWithReceipt(
          f.source,
          f.image,
          personChmod.native,
          active(),
          {
            receipt: chmodSeed,
            onFallback: (r) => dirModeFallbacks.push(r),
          },
        ),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
      expect(dirModeFallbacks).toEqual(['directory-mismatch']);
    } finally {
      await chmod(layersDir, 0o700);
    }

    // Extra subdirectory inside cache/ -> entry-set-mismatch fallback.
    const personExtraDir = await f.person('adv-extra-dir');
    const extraDirSeed = await seedPublicImageCache(
      f.source,
      f.image,
      personExtraDir.native,
      active(),
    );
    await mkdir(join(personExtraDir.cache, 'rogue-subdir'), { mode: 0o700 });
    const extraDirFallbacks: PublicImageCacheVerifyFallbackReason[] = [];
    const extraDirResult = await verifySeededPublicImageCacheWithReceipt(
      f.source,
      f.image,
      personExtraDir.native,
      active(),
      {
        receipt: extraDirSeed,
        onFallback: (r) => extraDirFallbacks.push(r),
      },
    );
    expect(extraDirResult).toEqual({
      cacheReceipt: 'fallback-full',
      reason: 'entry-set-mismatch',
      verifiedFiles: 4,
    });
    expect(extraDirFallbacks).toEqual(['entry-set-mismatch']);

    // Dangling symlink replacing a cached file -> fallback & PROVIDER_FAILED.
    const personDangling = await f.person('adv-dangling-symlink');
    const danglingSeed = await seedPublicImageCache(
      f.source,
      f.image,
      personDangling.native,
      active(),
    );
    const danglingTarget = join(personDangling.cache, f.blobPath);
    await rm(danglingTarget);
    await symlink(join(personDangling.mount, 'nonexistent'), danglingTarget);
    const danglingDirStat = await lstat(
      join(personDangling.cache, 'flat/blobs'),
      { bigint: true },
    );
    const danglingFallbacks: PublicImageCacheVerifyFallbackReason[] = [];
    await expect(
      verifySeededPublicImageCacheWithReceipt(
        f.source,
        f.image,
        personDangling.native,
        active(),
        {
          receipt: {
            ...danglingSeed,
            directories: danglingSeed.directories.map((d) =>
              d.relPath === 'flat/blobs'
                ? { ...d, ctimeNs: String(danglingDirStat.ctimeNs) }
                : d,
            ),
          },
          onFallback: (r) => danglingFallbacks.push(r),
        },
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    expect(danglingFallbacks).toEqual(['file-open-failed']);

    // Cached file replaced by a directory of the same name -> fallback & PROVIDER_FAILED.
    const personFileAsDir = await f.person('adv-file-as-dir');
    const fileAsDirSeed = await seedPublicImageCache(
      f.source,
      f.image,
      personFileAsDir.native,
      active(),
    );
    const fileAsDirPath = join(personFileAsDir.cache, layerPath);
    await rm(fileAsDirPath);
    await mkdir(fileAsDirPath, { mode: 0o700 });
    const layersDirStat = await lstat(join(personFileAsDir.cache, 'layers'), {
      bigint: true,
    });
    const fileAsDirFallbacks: PublicImageCacheVerifyFallbackReason[] = [];
    await expect(
      verifySeededPublicImageCacheWithReceipt(
        f.source,
        f.image,
        personFileAsDir.native,
        active(),
        {
          receipt: {
            ...fileAsDirSeed,
            directories: fileAsDirSeed.directories.map((d) =>
              d.relPath === 'layers'
                ? { ...d, ctimeNs: String(layersDirStat.ctimeNs) }
                : d,
            ),
          },
          onFallback: (r) => fileAsDirFallbacks.push(r),
        },
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    expect(fileAsDirFallbacks).toEqual(['file-stat-mismatch']);
  });
});

it.skipIf(
  process.platform !== 'darwin' ||
    process.env.ALLRICE_RUN_APFS_DISK_POOL !== '1',
)(
  'replays outer restore identity publication for real warm and cold encrypted APFS images',
  { tags: ['manual:ALLRICE_RUN_APFS_DISK_POOL'], timeout: 90_000 },
  async () => {
    const f = await fixture();
    const options = {
      root: join(f.root, 'target-disks'),
      keyRoot: join(f.root, 'target-keys'),
      capacityGiB: 1,
    };
    const sourceKeys = new FilePersonVmKeyStore(join(f.root, 'source-keys'));
    const source = new ApfsPersonVmDisk({
      capacityGiB: 1,
      root: join(f.root, 'source-disks'),
      keys: sourceKeys,
    });
    const targetKeys = new FilePersonVmKeyStore(options.keyRoot);
    const target = new ApfsPersonVmDisk({ ...options, keys: targetKeys });
    const signal = AbortSignal.timeout(80_000);
    const files = ['warm', 'cold'].map((tier) => ({
      vmId: randomUUID(),
      tier: tier as 'warm' | 'cold',
    }));
    const sourceUuid = randomUUID();
    const journalRoot = join(f.root, 'restore-journal');
    await mkdir(journalRoot, { mode: 0o700 });
    for (const disk of files) {
      const warm = { ...disk, tier: 'warm' as const };
      await source.create(warm, signal);
      const mount = await source.attach(warm, signal);
      try {
        await writeFile(join(mount, 'original'), disk.vmId);
      } finally {
        await source.detach(warm, signal);
      }
      if (disk.tier === 'cold') await source.move(warm, 'cold', signal);
      const before = source.poolFiles(disk);
      const after = target.poolFiles(disk);
      for (const path of [
        after.image,
        after.manifest,
        targetKeys.filePath(disk.vmId),
      ])
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await copyFile(before.image, after.image);
      await copyFile(
        sourceKeys.filePath(disk.vmId),
        targetKeys.filePath(disk.vmId),
      );
      const stat = await lstat(before.image, { bigint: true });
      await writeFile(
        after.manifest,
        JSON.stringify({
          vmId: disk.vmId,
          version: 2,
          volumeUuid: sourceUuid,
          inode: stat.ino.toString(),
        }),
        { mode: 0o600 },
      );
    }
    const assertStopped = async () => {};
    const prepare = vi.fn<
      Parameters<typeof rebindRestoredDiskInventory>[4]['prepareFormal']
    >(async (disk, plan) => {
      expect(plan.original.volumeUuid).toBe(sourceUuid);
      expect(plan.imageReceipt.volumeUuid).not.toBe(sourceUuid);
      expect(plan.original.inode).not.toBe(plan.imageReceipt.inode);
      await plan.withOriginalMount(async (mount) => {
        expect(await readFile(join(mount, 'original'), 'utf8')).toBe(disk.vmId);
      });
    });
    const restore = {
      operationId: randomUUID(),
      journalRoot,
      prepareFormal: prepare,
    };
    async function assertOfflineAfterTest() {
      try {
        for (const disk of files) {
          await target.verifyOffline(disk, AbortSignal.timeout(10_000));
          await source.verifyOffline(disk, AbortSignal.timeout(10_000));
        }
      } catch (cause) {
        roots.splice(roots.indexOf(f.root), 1);
        throw Error('Isolated APFS restore cleanup unconfirmed: ' + f.root, {
          cause,
        });
      }
    }
    const verify = () =>
      rebindRestoredDiskInventory(options, files, signal, assertStopped, {
        ...restore,
        verifyOnly: true,
      });
    try {
      faults.afterRename = (_from, to) => {
        if (to === target.poolFiles(files[0]!).manifest) {
          faults.afterRename = undefined;
          throw Error('between outer identity publications');
        }
      };
      await expect(
        rebindRestoredDiskInventory(
          options,
          files,
          signal,
          assertStopped,
          restore,
        ),
      ).rejects.toThrow('between outer identity publications');
      await expect(verify()).rejects.toMatchObject({
        code: 'CLEANUP_INCOMPLETE',
      });
      expect(prepare).toHaveBeenCalledTimes(2);
      const resumed = await rebindRestoredDiskInventory(
        options,
        files,
        signal,
        assertStopped,
        restore,
      );
      await verify();
      expect(prepare).toHaveBeenCalledTimes(2);
      for (const disk of files) {
        expect(await target.inspect(disk.vmId, signal)).toMatchObject({
          state: 'ready',
          disk,
        });
        const proof = resumed.formal.get(disk.vmId)!;
        expect(proof.original.volumeUuid).toBe(sourceUuid);
        expect(
          JSON.parse(await readFile(target.poolFiles(disk).manifest, 'utf8')),
        ).toMatchObject(proof.imageReceipt);
      }
      const { image } = target.poolFiles(files[0]!);
      const original = image + '.original';
      await rename(image, original);
      try {
        await copyFile(original, image);
        await expect(verify()).rejects.toMatchObject({
          code: 'CLEANUP_INCOMPLETE',
        });
      } finally {
        await rename(original, image);
      }
    } finally {
      faults.afterRename = undefined;
      await assertOfflineAfterTest();
    }
  },
);
