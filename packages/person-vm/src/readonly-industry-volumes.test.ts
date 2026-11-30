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
  const selected = checkedPersonVmLaunchProfile({
    ...profile,
    readOnlyVolumes: [b, a],
  });
  return {
    dir,
    pathA,
    pathB,
    selected,
    resolve: createReadonlyVolumeResolver(dir),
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
    mounts: mounts.map(({ host, guest }) => ({
      type: 'DiskImage',
      host,
      guest,
      format: 'Raw',
      fstype: 'ext4',
      options: { readonly: true, noexec: true, nodev: true, nosuid: true },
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
    mode[key].mounts[0]!.options.noexec = false;
    const image = arm();
    image[key].manifest_digest = 'sha256:' + 'b'.repeat(64);
    for (const bad of [missing, extra, source, writable, mode, image])
      expect(() => check(bad)).toThrow(expect.objectContaining(failure));
  }

  const first =
    '100 95 254:16 / /mnt/a ro,nosuid,nodev,noexec - ext4 /dev/vdb ro';
  const second =
    '101 95 254:32 / /mnt/b ro,nosuid,nodev,noexec - ext4 /dev/vdc ro';
  const ok = first + '\n' + second;
  expect(() => assertReadonlyGuestMounts(ok, mounts)).not.toThrow();
  for (const bad of [
    first,
    ok.replace('ro,nosuid', 'rw,nosuid'),
    ok.replace('nodev,', ''),
    ok.replace('/dev/vdc', '/dev/vdb'),
    ok + '\n' + second.replace('/mnt/b', '/mnt/b/overmount'),
  ])
    expect(() => assertReadonlyGuestMounts(bad, mounts)).toThrow(
      expect.objectContaining(failure),
    );
});
