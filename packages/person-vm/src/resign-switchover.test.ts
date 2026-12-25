import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import {
  ACCOUNT_WORK_DISK_NAME,
  rebindRestoredReadonlyReference,
  retainedReadonlyMounts,
  type SavedWorkDisk,
} from './readonly-artifact.ts';
import { resignSystemDiskPending } from './resign-system-disk.ts';
import {
  createPersonVmResignSwitchover,
  finalizePersonVmResignSystemDisk,
  inspectStoppedIndustryResignCatalog,
  type PersonVmResignRequest,
} from './resign-switchover.ts';

const roots: string[] = [];
const digest = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');

afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

const oldImage =
  'sha256:af0bb4bf5b7318e3269417a7684a9e116c3c22eaf05382578b0d0d33de597ad2';
const newImage =
  'sha256:ac64809a8efb131e69ba488389d48cabac18d0256faf8348d39636db85cda903';
const ref = (image: string) => 'docker.io/library/node@' + image;

async function setup(
  rotateBase = false,
  otherOperations?: string | readonly string[],
  transition?: 'industry-enable' | 'restore-rebind',
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'resign-unit-')));
  roots.push(root);
  const scope = {
    vmId: randomUUID(),
    personId: randomUUID(),
    organizationId: randomUUID(),
  };
  const nativeName = 'allrice-' + scope.vmId;
  const operationId = randomUUID();
  const allowedOperations = [
    operationId,
    ...(typeof otherOperations === 'string'
      ? [otherOperations]
      : (otherOperations ?? [])),
  ];
  const dir = join(root, 'microsandbox');
  const path = join(dir, 'allrice-readonly-dsh.json');
  const backup = join(dir, '.allrice-dsh-resign-' + operationId + '.json');
  const dbPath = join(dir, 'db/msb.db');
  const endpointPath = join(dir, 'allrice-native-web-endpoints.json');
  const systemPath = join(dir, 'sandboxes', nativeName, 'rootfs.raw');
  const originalSystem = Buffer.from(
    'Node 22 old system and mutable boot records',
  );
  const replacementSystem = Buffer.from('Node 24 sealed system');
  await mkdir(dirname(dbPath), { recursive: true, mode: 0o700 });
  if (rotateBase) {
    await mkdir(dirname(systemPath), { recursive: true, mode: 0o700 });
    await writeFile(systemPath, originalSystem, { mode: 0o600 });
  }
  function reference(label: string) {
    const artifactSha256 = digest(label);
    const imageDigest = label === 'old' || transition ? oldImage : newImage;
    return {
      version: transition ? 3 : 2,
      vmId: scope.vmId,
      personId: scope.personId,
      artifactSha256,
      descriptorSha256: digest(label + 'descriptor'),
      sealedManifestSha256: digest(label + 'descriptor'),
      treeSha256: digest(label + 'tree'),
      manifestSha256: digest(label + 'manifest'),
      hostDirectory: join(root, artifactSha256, 'public'),
      descriptorPath: join(root, artifactSha256, 'descriptor.json'),
      guestDirectory: '/opt/allrice/dsh/' + artifactSha256,
      ...((rotateBase || transition) && {
        organizationId: scope.organizationId,
        launch: {
          imageRef: ref(imageDigest),
          imageDigest,
          platform: 'linux/arm64',
          memoryMiB: transition ? 2048 : 512,
          mountProbe: {
            hostPath: join(root, 'probe.ext4'),
            sha256: digest('probe'),
          },
          readOnlyVolumes: [],
          workDisk: { hostPath: join(root, 'work.ext4'), inode: '30' },
        },
      }),
    };
  }
  const old = reference('old');
  const workPath = join(root, ACCOUNT_WORK_DISK_NAME);
  const bytes = Buffer.from('retained account data');
  if (transition) await writeFile(workPath, bytes, { mode: 0o600 });
  const controlsDigest = digest('controls');
  const originalLayout = {
    diskRoot: join(root, 'old-disks'),
    dshDirectory: old.hostDirectory,
    descriptorPath: old.descriptorPath,
    controlsHost: join(root, 'old-controls', controlsDigest),
    artifactRoot: join(root, 'old-artifacts'),
    industryRoot: join(root, 'old-media'),
  };
  const restoredLayout = {
    diskRoot: join(root, 'new-disks'),
    dshDirectory: join(root, 'new', old.artifactSha256, 'public'),
    descriptorPath: join(root, 'new', old.artifactSha256, 'descriptor.json'),
    controlsHost: join(root, 'new/controls', controlsDigest),
    artifactRoot: join(root, 'new/artifacts'),
    industryRoot: join(root, 'new/media'),
  };
  if (transition === 'restore-rebind') {
    Object.assign(old, { commandMemorySha256: controlsDigest });
    old.launch!.workDisk = {
      hostPath: join(
        originalLayout.diskRoot,
        'mounts',
        scope.vmId,
        ACCOUNT_WORK_DISK_NAME,
      ),
      inode: '30',
    };
    old.launch!.mountProbe.hostPath = join(
      originalLayout.artifactRoot,
      '.mount-probe',
      old.launch!.mountProbe.sha256,
      'volume.ext4',
    );
  }
  const volume = {
    artifactId: 'science',
    digest: digest('data'),
    hostPath: join(root, 'industry/volume.ext4'),
    guestMount: '/opt/science/data',
    kind: 'disk',
    format: 'raw',
    fsType: 'ext4',
    mode: 'ro',
    role: 'data',
  } as const;
  const originalWork = {
    ...old.launch?.workDisk,
    accountImage: { volumeUuid: randomUUID(), inode: '99' },
  };
  const next =
    transition === 'industry-enable'
      ? {
          ...old,
          version: 4,
          launch: {
            ...old.launch!,
            memoryMiB: 4096,
            readOnlyVolumes: [volume],
          },
        }
      : transition === 'restore-rebind'
        ? rebindRestoredReadonlyReference(
            { ...old, launch: { ...old.launch, workDisk: originalWork } },
            {
              original: originalWork as SavedWorkDisk,
              restored: {
                hostPath: join(
                  restoredLayout.diskRoot,
                  'mounts',
                  scope.vmId,
                  ACCOUNT_WORK_DISK_NAME,
                ),
                inode: '30',
                accountImage: { volumeUuid: randomUUID(), inode: '456' },
              },
              layouts: { original: originalLayout, restored: restoredLayout },
            },
          )
        : reference('new');
  if (transition === 'restore-rebind')
    Object.assign(old.launch!, { workDisk: originalWork });
  const raw = Buffer.from(JSON.stringify(old, null, 2) + '\n');
  await writeFile(path, raw, { mode: 0o600 });
  const endpointManifest = {
    ...scope,
    version: 2,
    endpoints: [],
    digest:
      'sha256:' +
      digest(
        JSON.stringify({
          personId: scope.personId,
          organizationId: scope.organizationId,
          entries: [],
        }),
      ),
    slots: [{ hostPort: 32822, guestPort: 32823 }],
  };
  await writeFile(endpointPath, JSON.stringify(endpointManifest), {
    mode: 0o600,
  });
  const imageSpec = {
    Oci: {
      reference: ref(oldImage),
      root_disk: { kind: 'flat', size_mib: 4096 },
    },
  };
  const config = JSON.stringify({
    name: nativeName,
    ...((rotateBase || transition) && {
      image: imageSpec,
      manifest_digest: oldImage,
      resources: {
        memory_mib: old.launch!.memoryMiB,
        max_memory_mib: old.launch!.memoryMiB,
      },
      env: [
        { key: 'NODE_VERSION', value: '22.23.2' },
        { key: 'OTHER', value: 'same' },
      ],
    }),
    network: {
      ports: [
        {
          host_bind: '127.0.0.1',
          host_port: 32822,
          guest_port: 32823,
          protocol: 'tcp',
        },
      ],
      policy: {
        default_ingress: 'deny',
        rules: [
          {
            direction: 'ingress',
            action: 'allow',
            destination: { cidr: '127.0.0.1/32' },
            protocols: ['tcp'],
            ports: [{ start: 32823, end: 32823 }],
          },
        ],
      },
    },
    mounts: retainedReadonlyMounts(old, originalLayout.controlsHost),
    untouched: { ports: [8888], image: 'retained' },
  });
  const overrides = JSON.stringify({
    config_digest: [...createHash('sha256').update(config).digest()],
    caller_config_overrides: {
      spec: {
        mounts: retainedReadonlyMounts(old, originalLayout.controlsHost),
        labels: { owned: 'true' },
        ...(rotateBase && { image: imageSpec, env: [true, []] }),
      },
    },
  });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE sandbox(id integer primary key,name text,config text,
      caller_config_overrides text,status text,active_config text,network_slot integer,ephemeral integer,creation_state text)`);
    db.prepare(
      "INSERT INTO sandbox VALUES(1,?,?,?,'Stopped',NULL,NULL,0,NULL)",
    ).run(nativeName, config, overrides);
  } finally {
    db.close();
  }
  const readCatalog = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return db
        .prepare(
          'SELECT config, caller_config_overrides AS overrides FROM sandbox',
        )
        .get();
    } finally {
      db.close();
    }
  };
  const image = { device: '9', inode: '42' };
  const backing = { volumeUuid: randomUUID(), inode: image.inode };
  let stopped = true;
  let storageDigest = 'storage digest';
  let workDigest = 'work digest';
  let mounted = false;
  let writableMounts = 0;
  const runner = createPersonVmResignSwitchover({
    async withResignMount(disk, id, write, _signal, work) {
      expect(disk.vmId).toBe(scope.vmId);
      expect(allowedOperations).toContain(id);
      if (mounted) throw Error('occupied mount');
      if (write) writableMounts++;
      mounted = true;
      try {
        return await work(root, image, backing);
      } finally {
        mounted = false;
      }
    },
  });
  const request: PersonVmResignRequest = {
    scope,
    originalDigest: 'sha256:' + digest(raw),
    imageInode: image.inode,
    tier: 'warm',
    phase: 'stopped',
    operationId,
    transition,
    signal: new AbortController().signal,
    async assertStopped() {
      if (!stopped) throw Error('writer open');
    },
    async readNativeName() {
      return nativeName;
    },
    async readStorage() {
      const current = transition
        ? digest(await readFile(workPath))
        : workDigest;
      return {
        storageDigest:
          transition === 'industry-enable' ? current : storageDigest,
        workDigest: current,
      };
    },
    ...(rotateBase && { readSystemDisk: async () => systemPath }),
    original: {
      controlsHost:
        transition === 'restore-rebind' ? originalLayout.controlsHost : '',
      async verify(value) {
        expect(value).toEqual(old);
      },
    },
    candidate: {
      controlsHost:
        transition === 'restore-rebind' ? restoredLayout.controlsHost : '',
      ...(rotateBase && {
        rollbackJournalContract: 1,
        systemDisk: {
          bytes: replacementSystem.length,
          sha256: digest(replacementSystem),
          async copyTo(destination: string, signal: AbortSignal) {
            await writeFile(destination, replacementSystem, {
              flag: 'wx',
              mode: 0o600,
              signal,
            });
          },
        },
      }),
      async prepare() {
        return next;
      },
      async verify(value) {
        expect(value).toEqual(next);
      },
    },
  };
  return {
    runner,
    request,
    original: old,
    workPath,
    bytes,
    path,
    systemPath,
    backing,
    systemBackup: join(
      dirname(systemPath),
      '.allrice-system-disk-' + operationId + '.raw',
    ),
    nativeName,
    originalSystem,
    replacementSystem,
    pending: join(dir, resignSystemDiskPending),
    raw,
    next,
    reference,
    backup,
    endpointPath,
    replaceCatalog(nextConfig: string, nextOverrides: string | null) {
      const catalog = new DatabaseSync(dbPath);
      try {
        catalog
          .prepare('UPDATE sandbox SET config=?, caller_config_overrides=?')
          .run(nextConfig, nextOverrides);
      } finally {
        catalog.close();
      }
    },
    changeWork: () => {
      workDigest = 'changed outside native storage';
    },
    config,
    overrides,
    readCatalog,
    setStopped: (value: boolean) => {
      stopped = value;
    },
    changeStorage: () => {
      storageDigest = 'changed';
    },
    writableMounts: () => writableMounts,
    mounted: () => mounted,
  };
}

it('keeps the original receipt through an idempotent reapply and restores its bytes and saved mount intent', async () => {
  const f = await setup();
  expect(await f.runner.prepare(f.request)).toMatchObject({
    status: 'original',
  });
  expect(f.writableMounts()).toBe(0);
  await expect(f.runner.apply(f.request)).resolves.toMatchObject({
    status: 'applied',
  });
  const receipt = await readFile(f.backup);
  expect(JSON.parse(await readFile(f.path, 'utf8'))).toEqual(f.next);
  const row = f.readCatalog();
  const config = JSON.parse(String(row?.config));
  expect(config.mounts).toEqual(retainedReadonlyMounts(f.next));
  expect(config.untouched).toEqual({ ports: [8888], image: 'retained' });
  const overrides = JSON.parse(String(row?.overrides));
  expect(overrides.config_digest).toEqual([
    ...createHash('sha256').update(String(row?.config)).digest(),
  ]);
  expect(overrides.caller_config_overrides.spec.labels).toEqual({
    owned: 'true',
  });
  await f.runner.apply(f.request);
  expect(await readFile(f.backup)).toEqual(receipt);
  for (let retry = 0; retry < 2; retry++)
    await expect(f.runner.rollback(f.request)).resolves.toMatchObject({
      status: 'original',
    });
  expect(await readFile(f.path)).toEqual(f.raw);
  expect(f.readCatalog()).toMatchObject({
    config: f.config,
    overrides: f.overrides,
  });
  expect(f.mounted()).toBe(false);
});

it('changes the pinned system disk together with its catalog and restores the full original after a candidate boot', async () => {
  const f = await setup(true);
  await expect(f.runner.prepare(f.request)).resolves.toMatchObject({
    status: 'original',
  });
  expect(f.writableMounts()).toBe(0);
  await expect(f.runner.apply(f.request)).resolves.toMatchObject({
    status: 'applied',
  });
  const installed = await readFile(f.systemPath);
  expect(installed.length).toBe(f.originalSystem.length);
  expect(installed.subarray(0, f.replacementSystem.length)).toEqual(
    f.replacementSystem,
  );
  expect(installed.subarray(f.replacementSystem.length)).toEqual(
    Buffer.alloc(installed.length - f.replacementSystem.length),
  );
  const after = JSON.parse(String(f.readCatalog()?.config));
  expect(after).toMatchObject({
    image: { Oci: { reference: ref(newImage) } },
    manifest_digest: newImage,
    env: [
      { key: 'NODE_VERSION', value: '24.22.3' },
      { key: 'OTHER', value: 'same' },
    ],
  });
  await expect(readFile(f.pending)).rejects.toMatchObject({ code: 'ENOENT' });
  await writeFile(
    f.systemPath,
    Buffer.from('ephemeral changes from the candidate boot'),
  );
  await expect(
    f.runner.rollback({ ...f.request, candidate: undefined }),
  ).resolves.toMatchObject({ status: 'original' });
  expect(await readFile(f.systemPath)).toEqual(f.originalSystem);
  expect(await readFile(f.path)).toEqual(f.raw);
  expect(f.readCatalog()).toEqual({ config: f.config, overrides: f.overrides });
});

it('restores the old root, catalog and seal when the candidate fails independent readback', async () => {
  const f = await setup(true);
  const failure = Error('Candidate boot seal failed');
  await expect(
    f.runner.apply({
      ...f.request,
      candidate: {
        ...f.request.candidate!,
        async verify(value) {
          await f.request.candidate!.verify(value, '', {
            device: '',
            inode: '',
            volumeUuid: '',
          });
          if (
            JSON.parse(String(f.readCatalog()?.config)).manifest_digest ===
            newImage
          )
            throw failure;
        },
      },
    }),
  ).rejects.toBe(failure);
  expect(await readFile(f.systemPath)).toEqual(f.originalSystem);
  expect(await readFile(f.path)).toEqual(f.raw);
  expect(f.readCatalog()).toEqual({ config: f.config, overrides: f.overrides });
  await expect(readFile(f.pending)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('disables the old seal before replacing the root and recovers a crash at that boundary', async () => {
  const f = await setup(true);
  const interrupted = new AbortController();
  const fault = Error('stop after the pending seal is durable');
  await expect(
    f.runner.apply({
      ...f.request,
      signal: interrupted.signal,
      candidate: {
        ...f.request.candidate!,
        systemDisk: {
          ...f.request.candidate!.systemDisk!,
          async copyTo() {
            expect(await readFile(f.systemPath)).toEqual(f.originalSystem);
            expect(JSON.parse(await readFile(f.path, 'utf8'))).toEqual({
              resignPending: f.request.operationId,
            });
            expect(await readFile(f.systemBackup)).toEqual(f.originalSystem);
            interrupted.abort(fault);
            throw fault;
          },
        },
      },
    }),
  ).rejects.toBe(fault);
  await expect(f.runner.inspect(f.request)).resolves.toMatchObject({
    status: 'interrupted',
  });
  await f.runner.rollback(f.request);
  expect(await readFile(f.path)).toEqual(f.raw);
  expect(await readFile(f.systemPath)).toEqual(f.originalSystem);
  await expect(readFile(f.systemBackup)).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

it('keeps the system disk backup until the new seal is active and the old journal contract is retired', async () => {
  const f = await setup(true);
  await f.runner.apply(f.request);
  const current = await readFile(f.path);
  const finalize = (highWater: number) =>
    finalizePersonVmResignSystemDisk(
      dirname(f.path),
      f.nativeName,
      f.request.scope,
      f.systemPath,
      highWater,
      f.request.signal,
      { backing: f.backing, seal: current },
    );
  await finalize(1);
  expect(await readFile(f.systemBackup)).toEqual(f.originalSystem);
  expect(await readFile(f.backup)).toBeDefined();
  await writeFile(f.pending, f.request.operationId, { mode: 0o600 });
  await finalize(2);
  expect(await readFile(f.systemBackup)).toEqual(f.originalSystem);
  expect(await readFile(f.backup)).toBeDefined();
  await rm(f.pending);
  await finalize(2);
  await expect(readFile(f.systemBackup)).rejects.toMatchObject({
    code: 'ENOENT',
  });
  expect(await readFile(f.path)).toEqual(current);
  await expect(readFile(f.backup)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('retires the journals of earlier rolled-back attempts after the same sealed generation boots', async () => {
  const operationId = randomUUID();
  const f = await setup(true, operationId);
  await f.runner.apply(f.request);
  await f.runner.rollback(f.request);
  await expect(readFile(f.systemBackup)).rejects.toMatchObject({
    code: 'ENOENT',
  });
  const rolledBack = await readFile(f.backup);
  const finalize = async () =>
    finalizePersonVmResignSystemDisk(
      dirname(f.path),
      f.nativeName,
      f.request.scope,
      f.systemPath,
      2,
      f.request.signal,
      { backing: f.backing, seal: await readFile(f.path) },
    );
  await finalize();
  expect(await readFile(f.backup)).toEqual(rolledBack);
  await f.runner.apply({ ...f.request, operationId });
  const current = await readFile(f.path);
  await finalize();
  await finalize();
  await expect(readFile(f.backup)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(
    readFile(
      join(dirname(f.path), '.allrice-dsh-resign-' + operationId + '.json'),
    ),
  ).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(f.path)).toEqual(current);
});

it.each([1, 2])(
  'walks two cold VM revisions from contract %i and retains the same-contract rollback window',
  async (firstContract) => {
    const operationId = randomUUID();
    const f = await setup(true, operationId);
    const first = {
      ...f.request,
      candidate: {
        ...f.request.candidate!,
        rollbackJournalContract: firstContract,
      },
    };
    await f.runner.apply(first);
    const middle = await readFile(f.path);
    const latest = f.reference('ga');
    const second: PersonVmResignRequest = {
      ...f.request,
      operationId,
      originalDigest: 'sha256:' + digest(middle),
      original: {
        controlsHost: '',
        async verify(value) {
          expect(value).toEqual(f.next);
        },
      },
      candidate: {
        controlsHost: '',
        rollbackJournalContract: 2,
        async prepare() {
          return latest;
        },
        async verify(value) {
          expect(value).toEqual(latest);
        },
      },
    };
    await f.runner.apply(second);
    const newest = await readFile(f.path);
    const finalReceipt = join(
      dirname(f.path),
      '.allrice-dsh-resign-' + operationId + '.json',
    );
    const activeBinding = {
      ...first.scope,
      instanceId: randomUUID(),
      leaseEpoch: 2,
    };
    const finalize = (highWater: number, seal = newest) =>
      finalizePersonVmResignSystemDisk(
        dirname(f.path),
        f.nativeName,
        activeBinding,
        f.systemPath,
        highWater,
        first.signal,
        { backing: f.backing, seal },
      );

    const readBackup = () =>
      readFile(f.systemBackup).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    const expectedBackup = firstContract === 2 ? f.originalSystem : undefined;
    await finalize(2, middle);
    expect(await readBackup()).toEqual(f.originalSystem);
    await writeFile(finalReceipt + '.seal.tmp', 'unfinished newer operation');
    await finalize(2);
    expect(await readBackup()).toEqual(f.originalSystem);
    await rm(finalReceipt + '.seal.tmp');
    await finalize(2);
    expect(await readBackup()).toEqual(expectedBackup);
    expect(await readFile(finalReceipt)).toBeDefined();
    await f.runner.rollback(second);
    expect(await readFile(f.path)).toEqual(middle);
    expect(await readBackup()).toEqual(expectedBackup);
    await f.runner.apply(second);
    // An interruption after the backup unlink leaves its receipt and the successor.
    if (firstContract === 2) await rm(f.systemBackup);
    await finalize(3);
    await finalize(3);
    await expect(readFile(f.backup)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(finalReceipt)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await readFile(f.path)).toEqual(newest);
    expect(
      (await readFile(f.systemPath)).subarray(0, f.replacementSystem.length),
    ).toEqual(f.replacementSystem);
  },
);

it('rejects a replaced backup with the right filename and size', async () => {
  const f = await setup(true);
  await f.runner.apply(f.request);
  await writeFile(f.systemBackup, Buffer.alloc(f.originalSystem.length, 1));
  await expect(
    finalizePersonVmResignSystemDisk(
      dirname(f.path),
      f.nativeName,
      f.request.scope,
      f.systemPath,
      2,
      f.request.signal,
      { backing: f.backing, seal: await readFile(f.path) },
    ),
  ).rejects.toThrow('vm_resign_system_disk_digest');
  expect(await readFile(f.systemBackup)).toEqual(
    Buffer.alloc(f.originalSystem.length, 1),
  );
  expect(await readFile(f.backup)).toBeDefined();
});

it('recovers after the catalog commits and the seal rename is interrupted', async () => {
  const f = await setup();
  const request = {
    ...f.request,
    async assertStopped() {
      if (f.readCatalog()?.config !== f.config)
        throw Error('release process interrupted');
    },
  };
  await expect(f.runner.apply(request)).rejects.toThrow(
    'release process interrupted',
  );
  expect(await readFile(f.path)).toEqual(f.raw);
  expect(f.mounted()).toBe(false);
  await expect(f.runner.inspect(f.request)).resolves.toMatchObject({
    status: 'interrupted',
  });
  await f.runner.rollback(f.request);
  expect(await readFile(f.path)).toEqual(f.raw);
  expect(f.readCatalog()).toMatchObject({
    config: f.config,
    overrides: f.overrides,
  });
});

it('reconciles the catalog ahead of its industry seal when policy returns to the sealed launch', async () => {
  const second = randomUUID();
  const f = await setup(false, second, 'industry-enable');
  const inspectCatalog = async () =>
    inspectStoppedIndustryResignCatalog({
      mount: dirname(dirname(f.path)),
      scope: f.request.scope,
      nativeName: f.nativeName,
      backing: f.backing,
      seal: await readFile(f.path),
      controlsHost: '',
      signal: f.request.signal,
      readWorkDigest: async () => digest(await readFile(f.workPath)),
    });
  const initial = await inspectCatalog();
  expect(initial.interrupted).toBeUndefined();
  await expect(
    f.runner.apply({
      ...f.request,
      async assertStopped() {
        if (f.readCatalog()?.config !== f.config)
          throw Error('catalog committed before interruption');
      },
    }),
  ).rejects.toThrow('catalog committed before interruption');
  expect(await readFile(f.path)).toEqual(f.raw);
  const { interrupted, mountDigest } = await inspectCatalog();
  expect(mountDigest).toBe(initial.mountDigest);
  expect(interrupted).toEqual({
    operationId: f.request.operationId,
    transition: 'industry-enable',
  });
  await expect(
    f.runner.rollback({ ...f.request, ...interrupted! }),
  ).resolves.toMatchObject({
    status: 'original',
  });
  expect(await inspectCatalog()).toEqual(initial);
  expect(f.readCatalog()?.config).toBe(f.config);
  expect(await readFile(f.workPath)).toEqual(f.bytes);

  await f.runner.apply(f.request);
  const upgraded = await readFile(f.path);
  expect(JSON.parse(upgraded.toString()).version).toBe(4);
  await expect(
    f.runner.apply({
      ...f.request,
      operationId: second,
      transition: 'industry-disable',
      originalDigest: 'sha256:' + digest(upgraded),
      original: { controlsHost: '', verify: f.request.candidate!.verify },
      candidate: {
        controlsHost: '',
        prepare: async () => f.original,
        verify: f.request.original.verify,
      },
    }),
  ).resolves.toMatchObject({ status: 'applied' });
  expect(JSON.parse(await readFile(f.path, 'utf8'))).toEqual(f.original);
  expect(await readFile(f.workPath)).toEqual(f.bytes);
  expect(JSON.parse(String(f.readCatalog()?.config)).network).toEqual(
    JSON.parse(f.config).network,
  );
});

it('uses the current work and storage digests after repeated industry switches', async () => {
  const earlier = '00000000-0000-4000-8000-000000000001';
  const later = '00000000-0000-4000-8000-000000000003';
  const f = await setup(false, [earlier, later], 'industry-enable');
  const original = Buffer.from(JSON.stringify(f.original));
  await writeFile(f.path, original);
  const enable = { ...f.request, originalDigest: 'sha256:' + digest(original) };
  const readWorkDigest = vi.fn(async () => digest(await readFile(f.workPath)));
  const inspect = async () =>
    inspectStoppedIndustryResignCatalog({
      mount: dirname(dirname(f.path)),
      nativeName: f.nativeName,
      scope: f.request.scope,
      backing: f.backing,
      seal: await readFile(f.path),
      controlsHost: '',
      signal: f.request.signal,
      readWorkDigest,
    });

  const activeCatalog = await inspect();
  expect(readWorkDigest).not.toHaveBeenCalled();
  await expect(
    f.runner.apply({ ...enable, operationId: earlier }),
  ).resolves.toMatchObject({ status: 'applied' });
  const industrySeal = await readFile(f.path);
  const changedWork = Buffer.from(
    'account work after the earlier industry launch',
  );
  await writeFile(f.workPath, changedWork);
  await expect(
    f.runner.apply({
      ...f.request,
      transition: 'industry-disable',
      originalDigest: 'sha256:' + digest(industrySeal),
      original: f.request.candidate!,
      candidate: { ...f.request.original, prepare: async () => f.original },
    }),
  ).resolves.toMatchObject({ status: 'applied' });
  expect(await readFile(f.path)).toEqual(original);
  expect(f.readCatalog()?.config).toBe(f.config);

  await expect(
    f.runner.apply({
      ...enable,
      operationId: later,
      async assertStopped() {
        if (f.readCatalog()?.config !== f.config)
          throw Error('interrupted after catalog commit');
      },
    }),
  ).rejects.toThrow('interrupted after catalog commit');
  const receiptPath = join(
    dirname(f.path),
    '.allrice-dsh-resign-' + later + '.json',
  );
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  await writeFile(
    receiptPath,
    JSON.stringify({ ...receipt, storageDigest: digest(f.bytes) }),
  );
  await expect(inspect()).rejects.toThrow('vm_resign_unknown_revision');
  expect(readWorkDigest).toHaveBeenCalledOnce();

  await writeFile(receiptPath, JSON.stringify(receipt));
  readWorkDigest.mockClear();
  const current = await inspect();
  expect(readWorkDigest).toHaveBeenCalledOnce();
  expect(current).toEqual({
    ...activeCatalog,
    interrupted: { operationId: later, transition: 'industry-enable' },
  });
  await expect(
    f.runner.rollback({ ...enable, ...current.interrupted! }),
  ).resolves.toMatchObject({ status: 'original' });
  expect(await readFile(f.path)).toEqual(original);
  expect(await readFile(f.workPath)).toEqual(changedWork);
  expect(f.readCatalog()?.config).toBe(f.config);
});

it('keeps foreign rollback custody while collecting the verified current-host backup', async () => {
  const f = await setup(true);
  await f.runner.apply(f.request);
  const upgrade = JSON.parse(await readFile(f.backup, 'utf8'));
  const operationId = randomUUID();
  const foreignJournal = join(
    dirname(f.path),
    '.allrice-dsh-resign-' + operationId + '.json',
  );
  const foreignBackup = join(
    dirname(f.systemPath),
    '.allrice-system-disk-' + operationId + '.raw',
  );
  await writeFile(
    foreignJournal,
    JSON.stringify({
      ...upgrade,
      operationId,
      backing: { volumeUuid: randomUUID(), inode: '999' },
    }),
    { mode: 0o600 },
  );
  await writeFile(foreignBackup, f.originalSystem, { mode: 0o600 });
  await finalizePersonVmResignSystemDisk(
    dirname(f.path),
    f.nativeName,
    f.request.scope,
    f.systemPath,
    2,
    f.request.signal,
    { backing: f.backing, seal: await readFile(f.path) },
  );
  await expect(readFile(f.systemBackup)).rejects.toMatchObject({
    code: 'ENOENT',
  });
  await expect(readFile(f.backup)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(foreignBackup)).toEqual(f.originalSystem);
  expect(await readFile(foreignJournal)).toBeDefined();
});

it('collects across industry cycles on either side of a system upgrade with the journal fence intact', async () => {
  const [disable, upgrade, enableNew, disableNew] = Array.from(
    { length: 4 },
    () => randomUUID(),
  );
  const f = await setup(
    true,
    [disable!, upgrade!, enableNew!, disableNew!],
    'industry-enable',
  );
  const old = f.original;
  const industry = f.next as typeof old;
  const replacement = (value: typeof old) => ({
    ...value,
    launch: {
      ...value.launch!,
      imageRef: ref(newImage),
      imageDigest: newImage,
    },
  });
  const next = replacement(old);
  const nextIndustry = replacement(industry);
  await writeFile(f.path, JSON.stringify(old));
  async function apply(
    operationId: string,
    original: typeof old,
    candidate: typeof old,
    transition?: 'industry-enable' | 'industry-disable',
  ) {
    await expect(
      f.runner.apply({
        ...f.request,
        transition,
        operationId,
        originalDigest: 'sha256:' + digest(await readFile(f.path)),
        original: {
          controlsHost: '',
          async verify(value) {
            expect(value).toEqual(original);
          },
        },
        candidate: {
          controlsHost: '',
          ...(!transition && {
            systemDisk: f.request.candidate!.systemDisk,
            rollbackJournalContract: 2,
          }),
          async prepare() {
            return candidate;
          },
          async verify(value) {
            expect(value).toEqual(candidate);
          },
        },
      }),
    ).resolves.toMatchObject({ status: 'applied' });
  }
  await apply(f.request.operationId, old, industry, 'industry-enable');
  await apply(disable!, industry, old, 'industry-disable');
  await apply(upgrade!, old, next);
  await apply(enableNew!, next, nextIndustry, 'industry-enable');
  await apply(disableNew!, nextIndustry, next, 'industry-disable');

  const backup = join(
    dirname(f.systemPath),
    '.allrice-system-disk-' + upgrade + '.raw',
  );
  const journal = join(
    dirname(f.path),
    '.allrice-dsh-resign-' + upgrade + '.json',
  );
  const seal = await readFile(f.path);
  const finalize = (highWater: number) =>
    finalizePersonVmResignSystemDisk(
      dirname(f.path),
      f.nativeName,
      f.request.scope,
      f.systemPath,
      highWater,
      f.request.signal,
      { backing: f.backing, seal },
    );
  await finalize(2);
  expect(await readFile(backup)).toEqual(f.originalSystem);
  await finalize(3);
  await finalize(3);
  await expect(readFile(backup)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(journal)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(f.backup)).toBeDefined();
  expect(await readFile(f.path)).toEqual(seal);
});

it('collects a verified system rollback disk after an earlier metadata-only transition', async () => {
  const f = await setup(true, undefined, 'restore-rebind');
  const candidate = {
    ...f.original,
    launch: {
      ...f.original.launch!,
      imageRef: ref(newImage),
      imageDigest: newImage,
    },
  };
  await f.runner.apply({
    ...f.request,
    transition: undefined,
    candidate: {
      ...f.request.candidate!,
      controlsHost: f.request.original.controlsHost,
      async prepare() {
        return candidate;
      },
      async verify(value) {
        expect(value).toEqual(candidate);
      },
    },
  });
  const upgrade = JSON.parse(await readFile(f.backup, 'utf8'));
  const previous = Buffer.from(
    JSON.stringify({
      ...f.original,
      descriptorPath: '/previous/descriptor.json',
    }),
  );
  const operationId = randomUUID();
  const metadata = join(
    dirname(f.path),
    '.allrice-dsh-resign-' + operationId + '.json',
  );
  await writeFile(
    metadata,
    JSON.stringify({
      ...upgrade,
      operationId,
      transition: 'restore-rebind',
      systemDisk: undefined,
      original: {
        ...upgrade.original,
        reference: previous.toString('base64'),
        digest: 'sha256:' + digest(previous),
      },
      candidate: upgrade.original,
    }),
    { mode: 0o600 },
  );
  await finalizePersonVmResignSystemDisk(
    dirname(f.path),
    f.nativeName,
    f.request.scope,
    f.systemPath,
    2,
    f.request.signal,
    { backing: f.backing, seal: await readFile(f.path) },
  );
  await expect(readFile(f.systemBackup)).rejects.toMatchObject({
    code: 'ENOENT',
  });
  expect(await readFile(metadata)).toBeDefined();
});

it('rejects an unauthorized write and refuses to restore over changed retained storage', async () => {
  const f = await setup();
  f.setStopped(false);
  await expect(f.runner.apply(f.request)).rejects.toThrow('writer open');
  expect(f.writableMounts()).toBe(0);
  f.setStopped(true);
  await expect(
    f.runner.apply({
      ...f.request,
      imageInode: '777',
    }),
  ).rejects.toThrow('vm_resign_image_identity');
  expect(f.writableMounts()).toBe(0);
  expect(await readFile(f.path)).toEqual(f.raw);
  await f.runner.apply(f.request);
  const applied = await readFile(f.path);
  f.changeStorage();
  await expect(f.runner.rollback(f.request)).rejects.toThrow(
    'vm_resign_storage_changed',
  );
  expect(await readFile(f.path)).toEqual(applied);
  expect(f.mounted()).toBe(false);
});

it('requires the unchanged original catalog and its caller override checksum even without a receipt', async () => {
  const f = await setup();
  f.replaceCatalog(f.config, '{"config_digest":[]}');
  await expect(f.runner.rollback(f.request)).rejects.toThrow(
    'vm_resign_native_mounts',
  );
  const tampered = JSON.parse(f.config);
  tampered.mounts[0].host = '/wrong/source';
  f.replaceCatalog(JSON.stringify(tampered), null);
  await expect(f.runner.rollback(f.request)).rejects.toThrow(
    'vm_resign_native_mounts',
  );
  expect(f.writableMounts()).toBe(0);
  expect(await readFile(f.path)).toEqual(f.raw);
});

it.each(['missing', 'port', 'ingress'] as const)(
  'refuses a volume with %s retained Web endpoint proof before writable attachment',
  async (fault) => {
    const f = await setup();
    const config = JSON.parse(f.config);
    if (fault === 'missing') await rm(f.endpointPath);
    if (fault === 'port') config.network.ports[0].host_port++;
    if (fault === 'ingress') config.network.policy.rules = [];
    f.replaceCatalog(JSON.stringify(config), null);
    await expect(f.runner.apply(f.request)).rejects.toThrow();
    expect(f.writableMounts()).toBe(0);
    expect(await readFile(f.path)).toEqual(f.raw);
  },
);

it('rolls back an unchanged native journal after the guest updated other filesystem bytes', async () => {
  const f = await setup();
  await f.runner.apply(f.request);
  f.changeWork();
  await expect(f.runner.rollback(f.request)).resolves.toMatchObject({
    status: 'original',
  });
  expect(await readFile(f.path)).toEqual(f.raw);
});

it('confirms an untouched original without comparing live journals to a pre-stop capture', async () => {
  const f = await setup();
  const request = {
    ...f.request,
    async readStorage(): Promise<never> {
      throw Error('pre-stop capture is stale');
    },
  };
  await expect(f.runner.inspectOriginal(request)).resolves.toMatchObject({
    status: 'original',
  });
  await writeFile(f.backup + '.seal.tmp', 'interrupted');
  await expect(f.runner.inspectOriginal(request)).rejects.toThrow(
    'vm_resign_unexpected_receipt',
  );
  expect(f.writableMounts()).toBe(0);
  expect(await readFile(f.path)).toEqual(f.raw);
});

it('rejects a non-UUID operation before reaching the mount adapter', async () => {
  const f = await setup();
  await expect(
    f.runner.inspectOriginal({ ...f.request, operationId: '../other' }),
  ).rejects.toThrow('vm_resign_operation_id');
  expect(f.writableMounts()).toBe(0);
});

it('rewrites a stopped Microsandbox SQLite catalog and seal across both industry directions', async () => {
  const reverseOperation = randomUUID();
  const x = await setup(false, reverseOperation, 'industry-enable');
  const source = x.readCatalog();
  await expect(x.runner.apply(x.request)).resolves.toMatchObject({
    status: 'applied',
  });
  const enabled = await readFile(x.path);
  expect(JSON.parse(enabled.toString())).toEqual(x.next);
  const nextCatalog = x.readCatalog();
  const config = JSON.parse(String(nextCatalog?.config));
  expect(config.resources).toMatchObject({
    memory_mib: 4096,
    max_memory_mib: 4096,
  });
  expect(config.mounts).toEqual(retainedReadonlyMounts(x.next));
  const caller = JSON.parse(String(nextCatalog?.overrides));
  expect(caller.caller_config_overrides.spec.mounts).toEqual(config.mounts);
  expect(caller.config_digest).toEqual([
    ...createHash('sha256').update(String(nextCatalog?.config)).digest(),
  ]);
  expect(await readFile(x.workPath)).toEqual(x.bytes);

  await expect(
    x.runner.apply({
      ...x.request,
      operationId: reverseOperation,
      transition: 'industry-disable',
      originalDigest: 'sha256:' + digest(enabled),
      original: x.request.candidate!,
      candidate: { ...x.request.original, prepare: async () => x.original },
    }),
  ).resolves.toMatchObject({ status: 'applied' });
  expect(JSON.parse(await readFile(x.path, 'utf8'))).toEqual(x.original);
  expect(x.readCatalog()).toEqual(source);
  expect(await readFile(x.workPath)).toEqual(x.bytes);
});

it('replays a restore after the relocated catalog published and the original seal survived', async () => {
  const x = await setup(false, undefined, 'restore-rebind');
  await expect(x.runner.apply(x.request)).resolves.toMatchObject({
    status: 'applied',
  });
  const finished = x.readCatalog();
  const mounts = JSON.parse(String(finished?.config)).mounts;
  const hosts = mounts.map(({ host }: { host: string }) => host);
  expect(
    hosts.filter((path: string) => /\/new(\/|-disks)/.test(path)),
  ).toHaveLength(4);
  expect(hosts.every((path: string) => !/\/old-/.test(path))).toBe(true);
  await writeFile(x.path, x.raw);
  await expect(x.runner.apply(x.request)).resolves.toMatchObject({
    status: 'applied',
  });
  expect(x.readCatalog()).toEqual(finished);
  expect(JSON.parse(await readFile(x.path, 'utf8'))).toEqual(x.next);
  expect(await readFile(x.workPath)).toEqual(x.bytes);
});
