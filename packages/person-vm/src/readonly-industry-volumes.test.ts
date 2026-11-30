import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { realpath } from 'node:fs/promises';
import { afterEach, expect, it } from 'vitest';
import {
  assertReadonlyArtifactInspection,
  assertReadonlyGuestMounts,
  checkedPersonVmLaunchProfile,
  createReadonlyVolumeResolver,
  readonlyArtifactMounts,
  readonlyArtifactReference,
  type PersonVmLaunchProfile,
  type ReadOnlyVolume,
} from './readonly-artifact.ts';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

const signal = new AbortController().signal;
const imageDigest = `sha256:${'a'.repeat(64)}`;
const profile: PersonVmLaunchProfile = {
  imageRef: 'docker.io/library/node@' + imageDigest,
  imageDigest,
  platform: 'linux/arm64',
  memoryMiB: 4096,
  readOnlyVolumes: [],
};
const block = (
  artifactId: string,
  guestMount = '/mnt/' + artifactId,
): ReadOnlyVolume => ({
  artifactId,
  guestMount,
  digest: createHash('sha256').update(artifactId).digest('hex'),
  kind: 'disk',
  format: 'raw',
  fsType: 'ext4',
  mode: 'ro',
});
const failure = { code: 'PROVIDER_FAILED' };

async function library() {
  const dir = await realpath(await mkdtemp('/tmp/a7-artifacts-'));
  dirs.push(dir);
  const a = block('a');
  const b = block('b');
  const put = async (v: ReadOnlyVolume) => {
    const folder = join(dir, v.artifactId, v.digest);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(join(folder, 'volume.ext4'), v.artifactId, { mode: 0o444 });
    return join(folder, 'volume.ext4');
  };
  const pathA = await put(a);
  const pathB = await put(b);
  const executable = Buffer.alloc(120);
  executable.writeUInt32BE(0x7f454c46);
  executable[4] = 2;
  executable[5] = 1;
  executable.writeUInt16LE(183, 18);
  executable.writeBigUInt64LE(64n, 32);
  executable.writeUInt16LE(56, 54);
  executable.writeUInt16LE(1, 56);
  executable.writeUInt32LE(1, 64);
  const probe = async (bytes: Buffer) => {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const path = join(dir, '.mount-probe', sha256);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, 'mount-proof'), bytes, { mode: 0o555 });
    return createReadonlyVolumeResolver(dir, sha256);
  };
  const resolve = await probe(executable);
  const interpreted = Buffer.from(executable);
  interpreted.writeUInt32LE(3, 64);
  const dynamic = await probe(interpreted);
  const selected = checkedPersonVmLaunchProfile({
    ...profile,
    readOnlyVolumes: [b, a],
  });
  return {
    dir,
    pathA,
    pathB,
    selected,
    resolve,
    dynamic,
  };
}

it.each([
  '/work',
  '/work/reports',
  '/opt',
  '/opt/allrice/dsh/custom',
  '/var/lib/allrice/host-private',
  '/mnt/a/../b',
  '/mnt/a/b',
])('rejects guest target %s overlapping a reserved or sealed mount', (target) =>
  expect(() =>
    checkedPersonVmLaunchProfile({
      ...profile,
      readOnlyVolumes: [block('a'), block('b', target)],
    }),
  ).toThrow(expect.objectContaining(failure)),
);

it('pins both volumes by publisher ID, digest and physical path across native generations', async () => {
  const f = await library();
  await expect(f.dynamic(f.selected, signal)).rejects.toMatchObject(failure);
  const launch = await f.resolve(f.selected, signal);
  expect(launch.readOnlyVolumes.map((volume) => volume.hostPath)).toEqual([
    f.pathA,
    f.pathB,
  ]);
  const binding = {
    vmId: randomUUID(),
    personId: randomUUID(),
    organizationId: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 1,
  };
  const home = join(f.dir, 'vm');
  await mkdir(home);
  await readonlyArtifactReference(
    home,
    binding,
    undefined,
    true,
    signal,
    undefined,
    undefined,
    undefined,
    undefined,
    launch,
  );
  const check = (next = launch, current = binding) =>
    readonlyArtifactReference(
      home,
      current,
      undefined,
      false,
      signal,
      undefined,
      undefined,
      undefined,
      undefined,
      next,
    );
  await expect(
    check(launch, { ...binding, leaseEpoch: 2, instanceId: randomUUID() }),
  ).resolves.toBeUndefined();
  await expect(
    check({ ...launch, readOnlyVolumes: [launch.readOnlyVolumes[0]!] }),
  ).rejects.toMatchObject(failure);
  await expect(
    check(launch, { ...binding, organizationId: randomUUID() }),
  ).rejects.toMatchObject(failure);
  await chmod(f.pathA, 0o644);
  await writeFile(f.pathA, 'wrong');
  await chmod(f.pathA, 0o444);
  await expect(f.resolve(f.selected, signal)).rejects.toMatchObject(failure);
  await rm(f.pathA);
  await symlink(f.pathB, f.pathA);
  await expect(f.resolve(f.selected, signal)).rejects.toMatchObject(failure);
});

it('checks both saved and live native mounts as exact sets, with guest proof', async () => {
  const f = await library();
  const launch = await f.resolve(f.selected, signal);
  const mounts = readonlyArtifactMounts(
    undefined,
    undefined,
    undefined,
    launch,
  );
  const config = {
    image: {
      Oci: {
        reference: imageDigest.replace(
          'sha256:',
          'docker.io/library/node@sha256:',
        ),
      },
    },
    manifest_digest: imageDigest,
    resources: { memory_mib: 4096, max_memory_mib: 4096 },
    mounts: mounts.map(({ type, host, guest, dataOnly }) => ({
      type,
      host,
      guest,
      options: {
        readonly: true,
        noexec: dataOnly,
        nodev: dataOnly,
        nosuid: dataOnly,
      },
      ...(type === 'DiskImage'
        ? { format: 'Raw', fstype: 'ext4' }
        : {
            stat_virtualization: 'strict',
            host_permissions: 'private',
            follow_root_symlinks: false,
            quota_mib: null,
          }),
    })),
  };
  const snapshot = {
    name: 'allrice-test',
    status: 'Running',
    pending_changes: [],
    config,
    active_config: structuredClone(config),
  };
  snapshot.active_config.mounts.reverse();
  const check = (inspection: typeof snapshot) =>
    assertReadonlyArtifactInspection(
      inspection,
      'allrice-test',
      undefined,
      true,
      undefined,
      undefined,
      launch,
    );
  expect(() => check(snapshot)).not.toThrow();
  for (const key of ['config', 'active_config'] as const) {
    const arm = () => structuredClone(snapshot);
    const missing = arm();
    missing[key].mounts.pop();
    const extra = arm();
    extra[key].mounts.push({ ...config.mounts[0]!, guest: '/mnt/other' });
    const source = arm();
    source[key].mounts[0]!.host = '/untrusted/volume.ext4';
    const writable = arm();
    writable[key].mounts[0]!.options.readonly = false;
    const mode = arm();
    mode[key].mounts.find(
      (mount) => mount.type === 'DiskImage',
    )!.options.noexec = false;
    const image = arm();
    image[key].manifest_digest = 'sha256:' + 'b'.repeat(64);
    for (const bad of [missing, extra, source, writable, mode, image])
      expect(() => check(bad)).toThrow(expect.objectContaining(failure));
  }

  const first =
    '100 95 254:16 / /mnt/a ro,nosuid,nodev,noexec - ext4 /dev/vdb ro';
  const second =
    '101 95 254:32 / /mnt/b ro,nosuid,nodev,noexec - ext4 /dev/vdc ro';
  const device = (name: string, minor: number, guest: string, readonly = 1) =>
    `${name} 254:${minor} ${readonly} mnt_${guest}_${createHash('sha256')
      .update('/mnt/' + guest)
      .digest('hex')
      .slice(0, 8)}`;
  const devices = [device('vdb', 16, 'a'), device('vdc', 32, 'b')];
  const probeTarget = '/opt/allrice/readonly-volume-probe';
  const probeTag =
    'opt_allrice_' +
    createHash('sha256').update(probeTarget).digest('hex').slice(0, 8);
  const probe = `99 95 0:20 / ${probeTarget} ro - virtiofs ${probeTag} ro`;
  const report = (lines: string[], records = devices) =>
    [probe, ...lines, '---allrice-block-devices---', ...records, ''].join('\n');
  expect(() =>
    assertReadonlyGuestMounts(report([first, second]), mounts),
  ).not.toThrow();
  for (const bad of [
    report([first]),
    report([first.replace('ro,nosuid', 'rw,nosuid'), second]),
    report([first.replace('nodev,', ''), second]),
    report([first, second.replace('/dev/vdc', '/dev/vdb')]),
    report([first, second.replace('/mnt/b', '/mnt/b/overmount')]),
    report([first, second, second.replace('/mnt/b', '/mnt/alias')]),
    report([
      first.replace('254:16', '254:32').replace('/dev/vdb', '/dev/vdc'),
      second.replace('254:32', '254:16').replace('/dev/vdc', '/dev/vdb'),
    ]),
    report([first, second], [device('vdb', 16, 'a', 0), devices[1]!]),
    report(
      [
        first,
        second,
        '102 95 254:48 / /mnt/extra ro,nosuid,nodev,noexec - ext4 /dev/vdd ro',
      ],
      [...devices, device('vdd', 48, 'extra')],
    ),
  ])
    expect(() => assertReadonlyGuestMounts(bad, mounts)).toThrow(
      expect.objectContaining(failure),
    );
});
