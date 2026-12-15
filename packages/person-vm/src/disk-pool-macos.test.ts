import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { ApfsPersonVmDisk, FilePersonVmKeyStore } from './encrypted-disk.ts';
import { DiskPoolLedger } from './disk-pool-ledger.ts';
import { MacosPersonVmDiskPool } from './disk-pool-macos.ts';
import { PersonVmDiskPool } from './disk-pool.ts';
import {
  DiskPoolForegroundDeferred,
  type DiskPoolClaim,
} from './disk-pool-platform.ts';
import {
  isValidPublicImageCacheSeed,
  verifySeededPublicImageCacheWithReceipt,
} from './image-cache.ts';
import type { CommandRunner } from './process.ts';
import {
  fixtureVolumeUuid,
  signal,
  syntheticApfsRunner,
} from './test-support.ts';

const actions = vi.hoisted(() => ({
  beforeLstat: undefined as ((path: string) => void) | undefined,
  device: undefined as ((path: string) => bigint) | undefined,
  afterManifestSync: undefined as (() => void) | undefined,
  afterLink: undefined as ((from: string, to: string) => void) | undefined,
  afterUnlink: undefined as ((path: string) => void) | undefined,
}));
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof fs>();
  function observed<T extends { dev: number | bigint }>(stat: T, path: string) {
    const device = actions.device?.(path);
    if (device !== undefined)
      stat.dev = typeof stat.dev === 'bigint' ? device : Number(device);
    return stat;
  }
  return {
    ...actual,
    async lstat(...args: Parameters<typeof actual.lstat>) {
      actions.beforeLstat?.(String(args[0]));
      return observed(await actual.lstat(...args), String(args[0]));
    },
    async open(...args: Parameters<typeof actual.open>) {
      const file = await actual.open(...args);
      const stat = file.stat.bind(file);
      file.stat = new Proxy(stat, {
        apply: async (read, _this, options) =>
          observed(await Reflect.apply(read, file, options), String(args[0])),
      });
      if (
        actions.afterManifestSync &&
        String(args[0]).includes('/manifests/.stage-')
      ) {
        const sync = file.sync.bind(file);
        vi.spyOn(file, 'sync').mockImplementation(async () => {
          await sync();
          actions.afterManifestSync?.();
        });
      }
      return file;
    },
    link: async (from: string, to: string) => {
      await actual.link(from, to);
      actions.afterLink?.(from, to);
    },
    unlink: async (path: string) => {
      await actual.unlink(path);
      actions.afterUnlink?.(path);
    },
  };
});

const roots: string[] = [];
afterEach(async () => {
  actions.beforeLstat = undefined;
  actions.device = undefined;
  actions.afterManifestSync = undefined;
  actions.afterLink = undefined;
  actions.afterUnlink = undefined;
  for (const root of roots.splice(0))
    await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await fs.realpath(
    await fs.mkdtemp(join(tmpdir(), 'ar-disk-bind-')),
  );
  roots.push(root);
  const diskRoot = join(root, 'disks');
  const keyRoot = join(root, 'keys');
  const manifestSha256 = '1'.repeat(64);
  const attachments = new Map<string, string>();
  let afterInfo: (() => void) | undefined;
  let afterKeyVerified: (() => Promise<void>) | undefined;
  let unavailable = false;
  const keyByInode = new Map<bigint, string>();
  const runner: CommandRunner = syntheticApfsRunner(
    async ({ executable, args, input }) => {
      if (executable.endsWith('/plutil'))
        return Buffer.from(input!).toString('utf8');
      if (args[0] === 'info') {
        const snapshot = JSON.stringify({
          images: [...attachments].map(([image, mount]) => ({
            'image-path': image,
            'system-entities': [{ 'mount-point': mount }],
          })),
        });
        afterInfo?.();
        return snapshot;
      }
      const verify = async (path: string) => {
        const { ino } = await fs.stat(path, { bigint: true });
        if (
          keyByInode.get(ino) !==
          createHash('sha256').update(input!).digest('hex')
        )
          throw Error('synthetic key rejected');
      };
      if (args[0] === 'create') {
        const path = args.at(-1)!;
        await fs.writeFile(path, 'synthetic physical image');
        keyByInode.set(
          (await fs.stat(path, { bigint: true })).ino,
          createHash('sha256').update(input!).digest('hex'),
        );
      }
      if (args[0] === 'imageinfo' || args[0] === 'attach') {
        await verify(args[1]!);
        await afterKeyVerified?.();
      }
      if (args[0] === 'attach')
        attachments.set(args[1]!, args[args.indexOf('-mountpoint') + 1]!);
      if (args[0] === 'detach') {
        for (const [image, mount] of attachments)
          if (mount === args[1]) attachments.delete(image);
      }
      return '';
    },
    () => {
      if (unavailable) throw Error('transient volume inventory outage');
      return fixtureVolumeUuid;
    },
  );
  const keys = new FilePersonVmKeyStore(keyRoot);
  const disk = new ApfsPersonVmDisk({
    root: diskRoot,
    keys,
    capacityGiB: 8,
    runner,
  });
  const adapter = (currentSeal = manifestSha256) =>
    new MacosPersonVmDiskPool({
      root: diskRoot,
      keyRoot,
      disk,
      keys,
      capacityGiB: 8,
      runner,
      image: `docker.io/library/node@sha256:${'2'.repeat(64)}`,
      imageCache: {
        directory: join(root, currentSeal),
        manifestSha256: currentSeal,
      },
    });
  return {
    root,
    diskRoot,
    keyRoot,
    attachments,
    runner,
    disk,
    keys,
    adapter,
    onInfo(callback: () => void) {
      afterInfo = callback;
    },
    onKeyVerified(callback: () => Promise<void>) {
      afterKeyVerified = callback;
    },
    setUnavailable(value: boolean) {
      unavailable = value;
    },
  };
}

it('requires offline ready stock, exact receipts, and known anonymous files', async () => {
  const f = await fixture();
  const platform = f.adapter();
  const ref = randomUUID();
  await platform.createEncryptedDisk(ref, signal());
  const stock = { ref, source: platform.source };
  const proof = await platform.inspectStock(stock, signal());
  const slots = [
    {
      index: 0,
      revision: 2,
      entry: { ...stock, proof, state: 'ready' as const },
    },
  ];
  const verify = () =>
    MacosPersonVmDiskPool.verifyStockInventory(
      {
        root: f.diskRoot,
        keyRoot: f.keyRoot,
        capacityGiB: 8,
        runner: f.runner,
      },
      slots,
      signal(),
    );
  const stockRoot = join(f.diskRoot, '.preprovision-images');
  const image = join(stockRoot, 'warm', ref + '.sparseimage');
  const manifest = join(stockRoot, 'manifests', ref + '.json');
  const saved = join(f.root, 'original-image');
  await expect(verify()).resolves.toBe(true);
  const mount = join(stockRoot, 'mounts', ref);
  f.attachments.set(image, mount);
  await expect(verify()).resolves.toBe(false);
  expect(f.attachments.get(image)).toBe(mount);
  f.attachments.delete(image);
  const receipt = await fs.readFile(manifest);
  await fs.writeFile(manifest, '');
  await expect(verify()).resolves.toBe(false);
  await fs.writeFile(
    manifest,
    JSON.stringify({
      ...JSON.parse(receipt.toString('utf8')),
      poolClaimId: randomUUID(),
    }),
  );
  await expect(verify()).resolves.toBe(false);
  await fs.writeFile(manifest, receipt);
  await fs.chmod(stockRoot, 0o755);
  try {
    await expect(verify()).rejects.toMatchObject({
      code: 'CLEANUP_INCOMPLETE',
    });
  } finally {
    await fs.chmod(stockRoot, 0o700);
  }
  const key = join(f.keyRoot, '.preprovision-keys', ref + '.key');
  const keyBytes = await fs.readFile(key);
  try {
    await fs.writeFile(key, Buffer.alloc(keyBytes.length));
    await expect(verify()).resolves.toBe(false);
  } finally {
    await fs.writeFile(key, keyBytes);
    keyBytes.fill(0);
  }
  await fs.rename(image, saved);
  await expect(verify()).resolves.toBe(false);
  await fs.writeFile(image, 'replacement', { flag: 'wx', mode: 0o600 });
  await expect(verify()).resolves.toBe(false);
  expect(await fs.readFile(image, 'utf8')).toBe('replacement');
  await fs.unlink(image);
  await fs.rename(saved, image);
  const cold = join(stockRoot, 'cold', ref + '.sparseimage');
  await fs.copyFile(image, cold);
  await expect(verify()).resolves.toBe(false);
  expect(await fs.readFile(cold, 'utf8')).toBe('synthetic physical image');
  await fs.unlink(cold);
  const backup = image + '.bak';
  await fs.copyFile(image, backup);
  await expect(verify()).resolves.toBe(false);
  expect(await fs.readFile(backup, 'utf8')).toBe('synthetic physical image');
  await fs.unlink(backup);
  for (const file of [
    manifest + '.bak',
    join(f.keyRoot, '.preprovision-keys', ref + '.key.bak'),
  ]) {
    await fs.writeFile(file, 'synthetic backup', { flag: 'wx', mode: 0o600 });
    await expect(verify()).resolves.toBe(false);
    expect(await fs.readFile(file, 'utf8')).toBe('synthetic backup');
    await fs.unlink(file);
  }
  await expect(verify()).resolves.toBe(true);
});

it('checks the foreground guard after platform preflight and before the first key or image write', async () => {
  const f = await fixture();
  const ref = randomUUID();
  const deferred = new DiskPoolForegroundDeferred();
  const stockColdImage = join(
    f.diskRoot,
    '.preprovision-images',
    'cold',
    ref + '.sparseimage',
  );
  const stockWarm = join(f.diskRoot, '.preprovision-images', 'warm');
  const stockKeys = join(f.keyRoot, '.preprovision-keys');
  let coldChecks = 0;
  actions.beforeLstat = (path) => {
    if (path === stockColdImage) coldChecks += 1;
  };
  const gate = vi.fn(async () => {
    // Both the pool adapter and APFS must check the exact cold image.
    expect(coldChecks).toBe(2);
    expect(await fs.readdir(stockWarm)).toEqual([]);
    expect(await fs.readdir(stockKeys)).toEqual([]);
    throw deferred;
  });
  await expect(
    f.adapter().createEncryptedDisk(ref, signal(), gate),
  ).rejects.toBe(deferred);
  expect(gate).toHaveBeenCalledOnce();
  expect(await fs.readdir(stockWarm)).toEqual([]);
  expect(await fs.readdir(stockKeys)).toEqual([]);
});

it.each([false, true])(
  'cancels untouched Mac preflight before the first-write guard and retains conflict evidence (conflict=%s)',
  async (conflicting) => {
    const f = await fixture();
    const ref = randomUUID();
    const stop = new AbortController();
    const reason = Error('caller canceled during Mac disk preflight');
    const stockRoot = join(f.diskRoot, '.preprovision-images');
    const coldRoot = join(stockRoot, 'cold');
    const coldImage = join(coldRoot, ref + '.sparseimage');
    if (conflicting) {
      await fs.mkdir(coldRoot, { recursive: true, mode: 0o700 });
      await fs.writeFile(coldImage, 'unknown disk', { mode: 0o600 });
    }
    actions.beforeLstat = (path) => {
      if (path === coldImage) stop.abort(reason);
    };
    const gate = vi.fn(async () => stop.signal.throwIfAborted());
    const create = f.adapter().createEncryptedDisk(ref, stop.signal, gate);
    if (conflicting) {
      await expect(create).rejects.toMatchObject({
        code: 'CLEANUP_INCOMPLETE',
      });
      expect(await fs.readFile(coldImage, 'utf8')).toBe('unknown disk');
    } else {
      await expect(create).rejects.toBe(reason);
      expect(await fs.readdir(coldRoot)).toEqual([]);
    }
    expect(gate).not.toHaveBeenCalled();
    expect(await fs.readdir(join(f.keyRoot, '.preprovision-keys'))).toEqual([]);
    expect(await fs.readdir(join(stockRoot, 'warm'))).toEqual([]);
  },
);

it.each([true, false])(
  'requires a fresh hdiutil view to confirm unrelated vanished paths (resolved=%s)',
  async (resolved) => {
    const f = await fixture();
    const s = await stock(f);
    await s.platform.bindDisk(s.claim, signal());
    const missingPath = join(f.root, 'vanished-other-image');
    f.attachments.set(missingPath, join(f.root, 'unrelated-mount'));
    let observed = 0;
    f.onInfo(() => {
      observed += 1;
      if (resolved && observed === 1) f.attachments.delete(missingPath);
    });
    const offline = f.disk.verifyOffline(
      { vmId: s.vmId, tier: 'warm' },
      signal(),
    );
    if (resolved) await expect(offline).resolves.toBeUndefined();
    else
      await expect(offline).rejects.toMatchObject({
        code: 'CLEANUP_INCOMPLETE',
      });
    expect(observed).toBe(2);
  },
);

it('validates the original formal receipt after rotation and keeps the warm-cache decision tied to the current seal', async () => {
  const f = await fixture();
  const s = await stock(f);
  const cut = Error('synthetic after formal receipt');
  actions.afterLink = (_from, to) => {
    if (to === s.newManifest) throw cut;
  };
  await expect(s.platform.bindDisk(s.claim, signal())).rejects.toBe(cut);
  actions.afterLink = undefined;
  const rotated = f.adapter('3'.repeat(64));
  await expect(rotated.inspectBinding(s.claim, signal())).resolves.toBe(
    'bound',
  );
  await expect(rotated.hasSeededPublicCache(s.vmId, signal())).resolves.toBe(
    false,
  );
  await expect(s.platform.hasSeededPublicCache(s.vmId, signal())).resolves.toBe(
    true,
  );
});

it.each(['cancel', 'revoke'] as const)(
  'checks %s after the formal manifest has been staged and before its final link',
  async (mode) => {
    const f = await fixture();
    const s = await stock(f);
    const stop = new AbortController();
    const reason = Error('formal manifest publication denied');
    let revoked = false;
    actions.afterManifestSync = () => {
      if (mode === 'cancel') stop.abort(reason);
      else revoked = true;
    };
    const authorize = vi.fn(async () => {
      if (revoked) throw reason;
    });
    await expect(
      s.platform.bindDisk(s.claim, stop.signal, authorize),
    ).rejects.toBe(reason);
    expect(authorize).toHaveBeenCalledTimes(mode === 'revoke' ? 1 : 0);
    await expect(fs.lstat(s.newManifest)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fs.lstat(s.oldKey)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await fs.lstat(s.newImage, { bigint: true })).ino).toBe(
      s.oldProof.image,
    );
    expect((await fs.lstat(s.newKey, { bigint: true })).ino).toBe(
      s.oldProof.key,
    );
    await expect(s.platform.inspectBinding(s.claim, signal())).resolves.toBe(
      'pending',
    );
    actions.afterManifestSync = undefined;
    revoked = false;
    await s.platform.bindDisk(s.claim, signal(), authorize);
    await expect(s.platform.inspectBinding(s.claim, signal())).resolves.toBe(
      'bound',
    );
  },
);

it('retires only exact verified unassigned storage, including both its key and image', async () => {
  const f = await fixture();
  const s = await stock(f);
  const rotated = f.adapter('3'.repeat(64));
  await expect(
    rotated.destroyStock({ ...s.claim, proof: 'unrelated-identity' }, signal()),
  ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
  expect((await fs.lstat(s.oldImage, { bigint: true })).ino).toBe(
    s.oldProof.image,
  );
  expect((await fs.lstat(s.oldKey, { bigint: true })).ino).toBe(s.oldProof.key);
  await expect(
    rotated.destroyStock(s.claim, signal()),
  ).resolves.toBeUndefined();
  await expect(fs.lstat(s.oldImage)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.lstat(s.oldKey)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(f.attachments.size).toBe(0);
});

async function stock(f: Awaited<ReturnType<typeof fixture>>) {
  const platform = f.adapter();
  const ref = randomUUID();
  const vmId = randomUUID();
  await platform.createEncryptedDisk(ref, signal());
  const mount = await platform.mountDisk(ref, signal());
  expect(f.attachments.size).toBe(1);
  expect(mount).toContain(ref);
  await platform.unmountDisk(ref, signal());
  expect(f.attachments.size).toBe(0);
  const proof = await platform.inspectStock(
    { ref, source: platform.source },
    signal(),
  );
  const claim: DiskPoolClaim = {
    ref,
    proof,
    source: platform.source,
    intent: {
      id: randomUUID(),
      requestId: randomUUID(),
      owner: {
        personId: randomUUID(),
        organizationId: randomUUID(),
        vmId,
      },
    },
  };
  const oldImage = join(
    f.diskRoot,
    '.preprovision-images',
    'warm',
    `${ref}.sparseimage`,
  );
  const oldKey = join(f.keyRoot, '.preprovision-keys', `${ref}.key`);
  const oldManifest = join(
    f.diskRoot,
    '.preprovision-images',
    'manifests',
    `${ref}.json`,
  );
  const files = f.disk.poolFiles({ vmId, tier: 'warm' });
  const oldProof = {
    image: (await fs.lstat(oldImage, { bigint: true })).ino,
    key: (await fs.lstat(oldKey, { bigint: true })).ino,
  };
  return {
    platform,
    claim,
    vmId,
    ref,
    oldImage,
    oldKey,
    oldManifest,
    newImage: files.image,
    newManifest: files.manifest,
    newKey: f.keys.filePath(vmId),
    oldProof,
  };
}

async function legacyStock(s: Awaited<ReturnType<typeof stock>>) {
  const image = { device: '16777234', inode: String(s.oldProof.image) };
  const key = { device: '16777234', inode: String(s.oldProof.key) };
  await fs.writeFile(
    s.oldManifest,
    JSON.stringify({ version: 1, vmId: s.ref, ...image }),
  );
  return { ...s.claim, proof: JSON.stringify({ image, key }) };
}

async function recordStock(ledger: DiskPoolLedger, claim: DiskPoolClaim) {
  const stock = { ref: claim.ref, source: claim.source };
  await ledger.append(
    (await ledger.read(signal())).slots[0]!,
    { ...stock, state: 'filling' },
    signal(),
  );
  await ledger.append(
    (await ledger.read(signal())).slots[0]!,
    { ...stock, proof: claim.proof, state: 'ready' },
    signal(),
  );
}

function verifyReady(
  f: Awaited<ReturnType<typeof fixture>>,
  stock: DiskPoolClaim,
) {
  return MacosPersonVmDiskPool.verifyStockInventory(
    { root: f.diskRoot, keyRoot: f.keyRoot, capacityGiB: 8, runner: f.runner },
    [
      {
        index: 0,
        revision: 2,
        entry: {
          ref: stock.ref,
          source: stock.source,
          proof: stock.proof,
          state: 'ready',
        },
      },
    ],
    signal(),
  );
}

it.each([1, 2] as const)(
  'verifies and destroys offline v%i stock on the same volume after st_dev changes',
  async (version) => {
    actions.device = () => 16777234n;
    const f = await fixture();
    const s = await stock(f);
    const expected = version === 1 ? await legacyStock(s) : s.claim;
    if (version === 2) {
      expect(JSON.parse(expected.proof)).toEqual({
        image: {
          volumeUuid: fixtureVolumeUuid,
          inode: String(s.oldProof.image),
        },
        key: { volumeUuid: fixtureVolumeUuid, inode: String(s.oldProof.key) },
      });
    }
    expect(await verifyReady(f, expected)).toBe(true);
    actions.device = () => 16777229n;
    expect(await fs.lstat(s.oldImage, { bigint: true })).toMatchObject({
      dev: 16777229n,
      ino: s.oldProof.image,
      nlink: 1n,
    });
    expect(await verifyReady(f, expected)).toBe(true);
    await f.adapter().destroyStock(expected, signal());
    for (const path of [s.oldImage, s.oldKey, s.oldManifest])
      await expect(fs.lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

it.each([
  'image-uuid',
  'key-uuid',
  'image-device',
  'key-device',
  'image-inode',
  'key-inode',
  'image-link',
  'key-link',
  'key-bytes',
  'legacy-device',
] as const)(
  'refuses inventory, claim and destruction when %s changed',
  async (conflict) => {
    actions.device = () => 16777234n;
    const f = await fixture();
    const s = await stock(f);
    const legacy = [
      'image-device',
      'key-device',
      'key-bytes',
      'legacy-device',
    ].includes(conflict);
    const claim = legacy ? await legacyStock(s) : s.claim;
    const proof = JSON.parse(claim.proof);
    actions.device = () => 16777229n;
    if (conflict === 'image-uuid') proof.image.volumeUuid = randomUUID();
    if (conflict === 'key-uuid') proof.key.volumeUuid = randomUUID();
    if (conflict === 'image-inode') proof.image.inode = '0';
    if (conflict === 'key-inode') proof.key.inode = '0';
    if (conflict === 'legacy-device') proof.image.device = '16777235';
    if (conflict === 'image-device')
      actions.device = (path) => (path === s.oldImage ? 16777231n : 16777229n);
    if (conflict === 'key-device')
      actions.device = (path) => (path === s.oldKey ? 16777231n : 16777229n);
    if (conflict === 'image-link')
      await fs.link(s.oldImage, join(f.root, 'image-alias'));
    if (conflict === 'key-link')
      await fs.link(s.oldKey, join(f.root, 'key-alias'));
    if (conflict === 'key-bytes') await fs.writeFile(s.oldKey, 'x'.repeat(96));
    const altered = { ...claim, proof: JSON.stringify(proof) };
    const after = f.adapter();
    expect(await verifyReady(f, altered)).toBe(false);
    expect(await after.inspectBinding(altered, signal())).toBe('unknown');
    await expect(after.destroyStock(altered, signal())).rejects.toMatchObject({
      code: 'CLEANUP_INCOMPLETE',
    });
    expect((await fs.lstat(s.oldImage, { bigint: true })).ino).toBe(
      s.oldProof.image,
    );
    expect((await fs.lstat(s.oldKey, { bigint: true })).ino).toBe(
      s.oldProof.key,
    );
    await expect(fs.lstat(s.newImage)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  },
);

const bindingStages = [
  'image-link',
  'key-link',
  'image-unlink',
  'key-unlink',
  'receipt-link',
] as const;
it.each(
  bindingStages.flatMap((stage) =>
    [1, 2].map((version) => [stage, version] as const),
  ),
)(
  'resumes the no-overwrite file binding after %s and a reboot with v%i stock',
  async (stage, version) => {
    actions.device = () => 16777234n;
    const f = await fixture();
    const s = await stock(f);
    if (version === 1) s.claim = await legacyStock(s);
    const ledger = new DiskPoolLedger(f.diskRoot);
    await recordStock(ledger, s.claim);
    await ledger.append(
      (await ledger.read(signal())).slots[0]!,
      { ...s.claim, state: 'claiming' },
      signal(),
    );
    const original = Error(`synthetic interruption at ${stage}`);
    actions.afterLink = (_from, to) => {
      if (
        (stage === 'image-link' && to === s.newImage) ||
        (stage === 'key-link' && to === s.newKey) ||
        (stage === 'receipt-link' && to === s.newManifest)
      )
        throw original;
    };
    actions.afterUnlink = (file) => {
      if (
        (stage === 'image-unlink' && file === s.oldImage) ||
        (stage === 'key-unlink' && file === s.oldKey)
      )
        throw original;
    };
    await expect(s.platform.bindDisk(s.claim, signal())).rejects.toBe(original);
    actions.afterLink = undefined;
    actions.afterUnlink = undefined;
    actions.device = () => 16777229n;
    const after = f.adapter();
    expect(await after.inspectBinding(s.claim, signal())).toBe(
      stage === 'receipt-link' ? 'bound' : 'pending',
    );
    await after.bindDisk(s.claim, signal());
    expect(await after.inspectBinding(s.claim, signal())).toBe('bound');
    await ledger.append(
      (await ledger.read(signal())).slots[0]!,
      { ...s.claim, state: 'bound' },
      signal(),
    );
    expect(await after.hasSeededPublicCache(s.vmId, signal())).toBe(true);
    expect(await fs.lstat(s.newImage, { bigint: true })).toMatchObject({
      ino: s.oldProof.image,
      nlink: 1n,
    });
    expect(await fs.lstat(s.newKey, { bigint: true })).toMatchObject({
      ino: s.oldProof.key,
      nlink: 1n,
      mode: expect.any(BigInt),
    });
    for (const path of [s.oldImage, s.oldKey])
      await expect(fs.lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await f.disk.inspect(s.vmId, signal())).toEqual({
      state: 'ready',
      disk: { vmId: s.vmId, tier: 'warm' },
    });
  },
);

it('keeps the original claiming intent when a fresh volume lookup fails transiently', async () => {
  const f = await fixture();
  const s = await stock(f);
  const ledger = new DiskPoolLedger(f.diskRoot);
  await recordStock(ledger, s.claim);
  const platform = f.adapter();
  const pool = new PersonVmDiskPool(
    f.diskRoot,
    {
      withLock: (_kind, active, work) =>
        work({
          signal: active,
          ownerSignal: active,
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
      targetReadyDisks: 1,
      cleanupTimeoutMs: 5_000,
    },
  );
  const claim = () =>
    pool.claim(s.claim.intent.owner, s.claim.intent.requestId, 'foreground', {
      signal: signal(),
      assertCurrent: async () => {},
      assertOwner: async () => {},
    });
  f.setUnavailable(true);
  await expect(
    pool.refill(signal(), { lane: 'account' }),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  expect((await ledger.read(signal())).slots[0]?.entry?.state).toBe('ready');
  await expect(claim()).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  const pending = (await ledger.read(signal())).slots[0]?.entry;
  expect(pending?.state).toBe('claiming');
  f.setUnavailable(false);
  await expect(claim()).resolves.toBe(true);
  expect((await ledger.read(signal())).slots[0]?.entry).toEqual({
    ...pending,
    state: 'bound',
  });
});

it('retains the original links when a formal path is removed after decrypting the linked image', async () => {
  const f = await fixture();
  const s = await stock(f);
  f.onKeyVerified(() => fs.unlink(s.newImage));
  await expect(s.platform.bindDisk(s.claim, signal())).rejects.toMatchObject({
    code: 'CLEANUP_INCOMPLETE',
  });
  expect((await fs.lstat(s.oldImage, { bigint: true })).ino).toBe(
    s.oldProof.image,
  );
  expect((await fs.lstat(s.oldKey, { bigint: true })).ino).toBe(s.oldProof.key);
  expect((await fs.lstat(s.oldManifest)).isFile()).toBe(true);
});

it('refuses retirement if verified stock was replaced before the destructive operation', async () => {
  const f = await fixture();
  const s = await stock(f);
  const remove = await s.platform.prepareStockRetirement(s.claim, signal());
  for (const path of [s.oldImage, s.oldKey, s.oldManifest])
    await fs.rename(path, join(f.root, path.split('/').at(-1)!));
  await s.platform.createEncryptedDisk(s.ref, signal());
  await expect(remove(signal())).rejects.toMatchObject({ code: 'LEASE_LOST' });
  expect((await fs.lstat(s.oldImage, { bigint: true })).ino).not.toBe(
    s.oldProof.image,
  );
  expect((await fs.lstat(s.oldKey, { bigint: true })).ino).not.toBe(
    s.oldProof.key,
  );
});

it.each(['claiming', 'claim-quarantined'] as const)(
  'requires offline custody before accepting drain with a %s slot',
  async (state) => {
    const f = await fixture();
    const s = await stock(f);
    const verify = () =>
      MacosPersonVmDiskPool.verifyStockInventory(
        {
          root: f.diskRoot,
          keyRoot: f.keyRoot,
          capacityGiB: 8,
          runner: f.runner,
        },
        [{ index: 0, revision: 3, entry: { ...s.claim, state } }],
        signal(),
      );
    f.attachments.set(s.oldImage, join(f.root, 'unexpected-attachment'));
    await expect(verify()).resolves.toBe(false);
    f.attachments.clear();
    await expect(verify()).resolves.toBe(true);
  },
);

it.each(['destination', 'key-material', 'mounted-alias'] as const)(
  'retains the original stock when the %s evidence conflicts',
  async (conflict) => {
    const f = await fixture();
    const s = await stock(f);
    if (conflict === 'destination')
      await fs.writeFile(s.newImage, 'unrelated file', { mode: 0o600 });
    if (conflict === 'key-material')
      await fs.writeFile(s.oldKey, 'x'.repeat(96));
    if (conflict === 'mounted-alias') {
      const alias = join(f.root, 'synthetic-image-alias');
      await fs.symlink(s.oldImage, alias);
      f.attachments.set(alias, join(f.root, 'other-mount'));
    }
    await expect(s.platform.inspectBinding(s.claim, signal())).resolves.toBe(
      'unknown',
    );
    // A rejected binding leaves both original references present.
    expect((await fs.lstat(s.oldImage, { bigint: true })).ino).toBe(
      s.oldProof.image,
    );
    expect((await fs.lstat(s.oldKey, { bigint: true })).ino).toBe(
      s.oldProof.key,
    );
    if (conflict === 'destination')
      expect(await fs.readFile(s.newImage, 'utf8')).toBe('unrelated file');
  },
);

async function createMultiLayerPublicCache(root: string, layerCount: number) {
  const hash = (value: Buffer | string) =>
    createHash('sha256').update(value).digest('hex');
  const digest = (value: Buffer | string) => 'sha256:' + hash(value);
  const diffIds = Array.from({ length: layerCount }, (_, idx) =>
    digest(`synthetic-tar-layer-${idx}`),
  );
  const rawConfig = JSON.stringify({
    os: 'linux',
    architecture: 'arm64',
    rootfs: { type: 'layers', diff_ids: diffIds },
    config: { Env: ['NODE_VERSION=22.23.2'], Cmd: ['node'] },
  });
  const config = {
    digest: digest(rawConfig),
    size: Buffer.byteLength(rawConfig),
    mediaType: 'application/vnd.oci.image.config.v1+json',
  };
  const layerDescriptors = diffIds.map((_, idx) => ({
    digest: digest(`synthetic-tar-gz-${idx}`),
    size: 512 + idx,
    mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip',
  }));
  const oci = {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config,
    layers: layerDescriptors,
  };
  const ociManifest = JSON.stringify(oci, null, 2);
  const imageDigest = digest(ociManifest);
  const image = `docker.io/library/node@${imageDigest}`;
  const blob = 'synthetic flat rootfs payload for multi-layer stock proof';
  const entries: Record<string, string> = {
    [`manifests/${hash(image)}.json`]: JSON.stringify({
      manifest_digest: imageDigest,
      config_digest: config.digest,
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
      layers: layerDescriptors.map((descriptor, idx) => ({
        digest: descriptor.digest,
        media_type: descriptor.mediaType,
        size_bytes: descriptor.size,
        diff_id: diffIds[idx]!,
      })),
    }),
    [`flat/refs/${imageDigest.replace(':', '_')}.json`]: JSON.stringify({
      schema: 1,
      manifest_digest: imageDigest,
      derivation_digest: digest(
        Buffer.concat([
          Buffer.from('microsandbox.flat-rootfs\0'),
          Buffer.from([2, 0, 0, 0]),
          Buffer.from(`\0linux/arm64\0${imageDigest}\0${diffIds.join('\0')}`),
        ]),
      ),
      materializer_abi: 2,
      artifact_digest: digest(blob),
      virtual_size_bytes: Buffer.byteLength(blob),
    }),
    [`flat/blobs/${digest(blob).replace(':', '_')}.raw`]: blob,
  };
  for (const [idx, diffId] of diffIds.entries()) {
    entries[`layers/${diffId.replace(':', '_')}.erofs`] =
      `synthetic-erofs-layer-${idx}`;
  }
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
  const directory = join(root, 'sealed-cache', manifestSha256);
  await fs.mkdir(directory, { recursive: true });
  const directories = new Set([directory]);
  for (const [rel, contents] of Object.entries({
    ...entries,
    'manifest.json': manifestJson,
  })) {
    const target = join(directory, rel);
    await fs.mkdir(dirname(target), { recursive: true });
    for (
      let parent = dirname(target);
      parent !== directory;
      parent = dirname(parent)
    )
      directories.add(parent);
    await fs.writeFile(target, contents, { mode: 0o444 });
  }
  for (const dir of directories) await fs.chmod(dir, 0o555);
  return {
    image,
    source: { directory, manifestSha256 },
    fileCount: Object.keys(entries).length,
    cleanup: async () => {
      for (const dir of [...directories].sort((a, b) => a.length - b.length))
        await fs.chmod(dir, 0o700);
    },
  };
}

it('binds PublicImageCacheSeed into StockProof within the 4096-char ledger limit and enforces strict readPreparedPublicImageCache checks', async () => {
  const f = await fixture();
  // Match real Dev OCI cache scale (8 layers + 3 metadata/ref/blob = 11 files).
  const cacheFixture = await createMultiLayerPublicCache(f.root, 8);
  expect(cacheFixture.fileCount).toBe(11);
  try {
    const platform = new MacosPersonVmDiskPool({
      root: f.diskRoot,
      keyRoot: f.keyRoot,
      disk: f.disk,
      keys: f.keys,
      capacityGiB: 8,
      runner: f.runner,
      image: cacheFixture.image,
      imageCache: cacheFixture.source,
    });
    const ref = randomUUID();
    const binding = {
      vmId: randomUUID(),
      personId: randomUUID(),
      organizationId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
    };
    await platform.createEncryptedDisk(ref, signal());
    const stockMount = await platform.mountDisk(ref, signal());
    const seed = await platform.seedPublicCache(
      ref,
      stockMount,
      platform.source,
      {
        reserveBytes: 512n * 1024n ** 2n,
        minimumFreeBytes: 0n,
      },
      signal(),
    );
    expect(seed?.cache).toBeDefined();
    expect(isValidPublicImageCacheSeed(seed?.cache)).toBe(true);
    expect(seed?.cache?.files).toHaveLength(11);
    await platform.unmountDisk(ref, signal());

    const stockEntry = { ref, source: platform.source };
    const proof = await platform.inspectStock(stockEntry, signal(), seed);
    // Must stay comfortably inside DiskPoolLedger's validText(entry.proof, 4096).
    expect(proof.length).toBeLessThanOrEqual(4096);

    const claim: DiskPoolClaim = {
      ...stockEntry,
      proof,
      intent: {
        id: randomUUID(),
        requestId: randomUUID(),
        owner: {
          vmId: binding.vmId,
          personId: binding.personId,
          organizationId: binding.organizationId,
        },
      },
    };
    const ledger = new DiskPoolLedger(f.diskRoot);
    const append = async (entry: Parameters<DiskPoolLedger['append']>[1]) => {
      await ledger.append(
        (await ledger.read(signal())).slots[0]!,
        entry,
        signal(),
      );
    };
    await append({ ...stockEntry, state: 'filling' });
    await append({ ...stockEntry, proof, state: 'ready' });
    await append({ ...claim, state: 'claiming' });
    await platform.bindDisk(claim, signal());
    await append({ ...claim, state: 'bound' });

    const formalMount = await f.disk.attach(
      { vmId: binding.vmId, tier: 'warm' },
      signal(),
    );
    // Simulate the same encrypted sparseimage mounted at the formal mountpoint
    // by moving the seeded microsandbox tree from stockMount to formalMount.
    await fs.rename(
      join(stockMount, 'microsandbox'),
      join(formalMount, 'microsandbox'),
    );

    const readBack = await platform.readPreparedPublicImageCache(
      binding,
      formalMount,
      signal(),
    );
    expect(readBack).toEqual(seed?.cache);

    // Fast-path receipt verification succeeds directly against the read-back seed.
    const verifyResult = await verifySeededPublicImageCacheWithReceipt(
      cacheFixture.source,
      cacheFixture.image,
      join(formalMount, 'microsandbox'),
      signal(),
      { receipt: readBack },
    );
    expect(verifyResult).toEqual({
      cacheReceipt: 'hit',
      verifiedFiles: 11,
      verifiedDirectories: 6,
    });

    // Cross-account / cross-organization binding MUST be rejected (no cross-lease trust).
    await expect(
      platform.readPreparedPublicImageCache(
        { ...binding, personId: randomUUID() },
        formalMount,
        signal(),
      ),
    ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
    await expect(
      platform.readPreparedPublicImageCache(
        { ...binding, organizationId: randomUUID() },
        formalMount,
        signal(),
      ),
    ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });

    // Wrong mount path MUST be rejected.
    await expect(
      platform.readPreparedPublicImageCache(
        binding,
        join(f.root, 'wrong-mount'),
        signal(),
      ),
    ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });

    // Hardlinked formal image (links !== 1n) MUST be rejected.
    const formalImage = f.disk.poolFiles({
      vmId: binding.vmId,
      tier: 'warm',
    }).image;
    const hardlinkImage = join(f.root, 'image-hardlink');
    await fs.link(formalImage, hardlinkImage);
    try {
      await expect(
        platform.readPreparedPublicImageCache(binding, formalMount, signal()),
      ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
    } finally {
      await fs.unlink(hardlinkImage);
    }

    // Hardlinked formal key (links !== 1n) MUST be rejected.
    const formalKey = f.keys.filePath(binding.vmId);
    const hardlinkKey = join(f.root, 'key-hardlink');
    await fs.link(formalKey, hardlinkKey);
    try {
      await expect(
        platform.readPreparedPublicImageCache(binding, formalMount, signal()),
      ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
    } finally {
      await fs.unlink(hardlinkKey);
    }

    // Seal rotation returns undefined so caller never reuses an old-seal receipt.
    const rotated = f.adapter('9'.repeat(64));
    await expect(
      rotated.readPreparedPublicImageCache(binding, formalMount, signal()),
    ).resolves.toBeUndefined();

    // Legacy pre-PR6 StockProof without `cache` field returns undefined (triggers fallback).
    const legacyBinding = {
      vmId: randomUUID(),
      personId: randomUUID(),
      organizationId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
    };
    const legacyRef = randomUUID();
    actions.device = () => 16777229n;
    await platform.createEncryptedDisk(legacyRef, signal());
    const legacyStock = { ref: legacyRef, source: platform.source };
    const saved = JSON.parse(
      await platform.inspectStock(legacyStock, signal()),
    );
    const legacyDevice = '16777234';
    const legacyImage = { device: legacyDevice, inode: saved.image.inode };
    const legacyProof = JSON.stringify({
      image: legacyImage,
      key: { device: legacyDevice, inode: saved.key.inode },
    });
    const oldReceipt = join(
      f.diskRoot,
      '.preprovision-images',
      'manifests',
      `${legacyRef}.json`,
    );
    await fs.writeFile(
      oldReceipt,
      JSON.stringify({ version: 1, vmId: legacyRef, ...legacyImage }),
    );
    const legacyClaim: DiskPoolClaim = {
      ...legacyStock,
      proof: legacyProof,
      intent: {
        id: randomUUID(),
        requestId: randomUUID(),
        owner: {
          vmId: legacyBinding.vmId,
          personId: legacyBinding.personId,
          organizationId: legacyBinding.organizationId,
        },
      },
    };
    const appendSlot1 = async (
      entry: Parameters<DiskPoolLedger['append']>[1],
    ) => {
      await ledger.append(
        (await ledger.read(signal())).slots[1]!,
        entry,
        signal(),
      );
    };
    await appendSlot1({ ...legacyStock, state: 'filling' });
    await appendSlot1({ ...legacyStock, proof: legacyProof, state: 'ready' });
    await appendSlot1({ ...legacyClaim, state: 'claiming' });
    await platform.bindDisk(legacyClaim, signal());
    await appendSlot1({ ...legacyClaim, state: 'bound' });
    const boundPath = f.disk.poolFiles({
      vmId: legacyBinding.vmId,
      tier: 'warm',
    }).manifest;
    await fs.writeFile(
      boundPath,
      JSON.stringify({
        version: 1,
        vmId: legacyBinding.vmId,
        ...legacyImage,
        poolClaimId: legacyClaim.intent.id,
        poolSource: platform.source,
      }),
    );
    const legacyMount = await f.disk.attach(
      { vmId: legacyBinding.vmId, tier: 'warm' },
      signal(),
    );
    await expect(
      platform.readPreparedPublicImageCache(
        legacyBinding,
        legacyMount,
        signal(),
      ),
    ).resolves.toBeUndefined();
    const migrated = JSON.parse(await fs.readFile(boundPath, 'utf8'));
    expect(migrated).toMatchObject({
      version: 2,
      legacyDevice,
      volumeUuid: fixtureVolumeUuid,
    });
    await fs.writeFile(
      boundPath,
      JSON.stringify({ ...migrated, legacyDevice: '16777235' }),
    );
    await expect(
      platform.readPreparedPublicImageCache(
        legacyBinding,
        legacyMount,
        signal(),
      ),
    ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
    expect(await f.disk.inspect(legacyBinding.vmId, signal())).toEqual({
      state: 'unknown',
    });
    expect(
      await f.disk.inspectDeletionTarget(legacyBinding.vmId, signal()),
    ).toEqual({ state: 'unknown' });

    // Corrupted `cache` string inside StockProof returns null (triggers invalid-receipt fallback).
    const corruptBinding = {
      vmId: randomUUID(),
      personId: randomUUID(),
      organizationId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
    };
    const corruptRef = randomUUID();
    await platform.createEncryptedDisk(corruptRef, signal());
    const corruptStock = { ref: corruptRef, source: platform.source };
    const baseProofObj = JSON.parse(
      await platform.inspectStock(corruptStock, signal()),
    );
    const corruptProof = JSON.stringify({
      ...baseProofObj,
      cache: 'not_valid_deflate_payload',
    });
    const corruptClaim: DiskPoolClaim = {
      ...corruptStock,
      proof: corruptProof,
      intent: {
        id: randomUUID(),
        requestId: randomUUID(),
        owner: {
          vmId: corruptBinding.vmId,
          personId: corruptBinding.personId,
          organizationId: corruptBinding.organizationId,
        },
      },
    };
    const appendSlot2 = async (
      entry: Parameters<DiskPoolLedger['append']>[1],
    ) => {
      await ledger.append(
        (await ledger.read(signal())).slots[2]!,
        entry,
        signal(),
      );
    };
    await appendSlot2({ ...corruptStock, state: 'filling' });
    await appendSlot2({ ...corruptStock, proof: corruptProof, state: 'ready' });
    await appendSlot2({ ...corruptClaim, state: 'claiming' });
    await platform.bindDisk(corruptClaim, signal());
    await appendSlot2({ ...corruptClaim, state: 'bound' });
    const corruptMount = await f.disk.attach(
      { vmId: corruptBinding.vmId, tier: 'warm' },
      signal(),
    );
    await expect(
      platform.readPreparedPublicImageCache(
        corruptBinding,
        corruptMount,
        signal(),
      ),
    ).resolves.toBeNull();
  } finally {
    await cacheFixture.cleanup();
  }
});

it('enforces StockProof boundary guards: rejects zip-bomb deflate, rejects non-string proof.cache, and omits cache cleanly when >4096 chars', async () => {
  const f = await fixture();
  // 80 layers -> 83 files reliably pushes compressed StockProof > 4,096 chars on both macOS and Linux zlib.
  const largeCache = await createMultiLayerPublicCache(f.root, 80);
  try {
    const platform = new MacosPersonVmDiskPool({
      root: f.diskRoot,
      keyRoot: f.keyRoot,
      disk: f.disk,
      keys: f.keys,
      capacityGiB: 8,
      runner: f.runner,
      image: largeCache.image,
      imageCache: largeCache.source,
    });
    const ref = randomUUID();
    await platform.createEncryptedDisk(ref, signal());
    const stockMount = await platform.mountDisk(ref, signal());
    const seed = await platform.seedPublicCache(
      ref,
      stockMount,
      platform.source,
      { reserveBytes: 512n * 1024n ** 2n, minimumFreeBytes: 0n },
      signal(),
    );
    expect(seed?.cache?.files).toHaveLength(83);
    await platform.unmountDisk(ref, signal());
    const stockEntry = { ref, source: platform.source };
    const overflowProof = await platform.inspectStock(
      stockEntry,
      signal(),
      seed,
    );
    // Must never exceed DiskPoolLedger's 4096-char limit; omits cache cleanly instead.
    expect(overflowProof.length).toBeLessThanOrEqual(4096);
    expect(JSON.parse(overflowProof).cache).toBeUndefined();

    // Zip-bomb (>64 KiB inflated) inside proof.cache must safely return null (fail-closed fallback).
    const bombDeflate = deflateRawSync(Buffer.alloc(128 * 1024, 0x41)).toString(
      'base64url',
    );
    expect(bombDeflate.length).toBeLessThan(512);
    const bombBinding = {
      vmId: randomUUID(),
      personId: randomUUID(),
      organizationId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
    };
    const bombProof = JSON.stringify({
      ...JSON.parse(overflowProof),
      cache: bombDeflate,
    });
    const bombClaim: DiskPoolClaim = {
      ...stockEntry,
      proof: bombProof,
      intent: {
        id: randomUUID(),
        requestId: randomUUID(),
        owner: {
          vmId: bombBinding.vmId,
          personId: bombBinding.personId,
          organizationId: bombBinding.organizationId,
        },
      },
    };
    const ledger = new DiskPoolLedger(f.diskRoot);
    const appendSlot0 = async (
      entry: Parameters<DiskPoolLedger['append']>[1],
    ) => {
      await ledger.append(
        (await ledger.read(signal())).slots[0]!,
        entry,
        signal(),
      );
    };
    await appendSlot0({ ...stockEntry, state: 'filling' });
    await appendSlot0({ ...stockEntry, proof: bombProof, state: 'ready' });
    await appendSlot0({ ...bombClaim, state: 'claiming' });
    await platform.bindDisk(bombClaim, signal());
    await appendSlot0({ ...bombClaim, state: 'bound' });
    const bombMount = await f.disk.attach(
      { vmId: bombBinding.vmId, tier: 'warm' },
      signal(),
    );
    await expect(
      platform.readPreparedPublicImageCache(bombBinding, bombMount, signal()),
    ).resolves.toBeNull();

    // Non-string proof.cache in StockProof must be rejected by checkedStockProof.
    const badTypeRef = randomUUID();
    await platform.createEncryptedDisk(badTypeRef, signal());
    const badTypeStock = { ref: badTypeRef, source: platform.source };
    const badTypeProof = JSON.stringify({
      ...JSON.parse(await platform.inspectStock(badTypeStock, signal())),
      cache: 12345,
    });
    await expect(
      platform.destroyStock({ ...badTypeStock, proof: badTypeProof }, signal()),
    ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
  } finally {
    await largeCache.cleanup();
  }
});
