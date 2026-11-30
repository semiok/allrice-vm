import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { realpath } from 'node:fs/promises';
import { afterEach, expect, it } from 'vitest';
import { MicrosandboxPersonVm } from './microsandbox.ts';
import { PersonVmService } from './person-vm.ts';
import { context, harness } from './test-support.ts';
import {
  assertLaunchImagePlatform,
  assertNoUnsealedNativeMounts,
  assertReadonlyArtifactInspection,
  assertReadonlyGuestMounts,
  checkedPersonVmLaunchProfile,
  createReadonlyVolumeResolver,
  readonlyArtifactMounts,
  readonlyArtifactReference,
  READONLY_GUEST_MOUNT_PROBE,
  type PersonVmLaunchProfile,
  type ReadOnlyVolume,
} from './readonly-artifact.ts';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

const signal = new AbortController().signal;
const configJson = JSON.stringify({ os: 'linux', architecture: 'arm64' });
const digest = (bytes: string) =>
  'sha256:' + createHash('sha256').update(bytes).digest('hex');
const manifestJson = JSON.stringify({
  schemaVersion: 2,
  config: { digest: digest(configJson) },
});
const imageDigest = digest(manifestJson);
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
  const probe = Buffer.from('sealed static-probe disk fixture');
  const probeSha256 = createHash('sha256').update(probe).digest('hex');
  const probeDirectory = join(dir, '.mount-probe', probeSha256);
  await mkdir(probeDirectory, { recursive: true });
  const probePath = join(probeDirectory, 'volume.ext4');
  await writeFile(probePath, probe, { mode: 0o444 });
  const resolve = createReadonlyVolumeResolver(dir, probeSha256);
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
    probePath,
    probeSha256,
  };
}

it('verifies unseeded OCI platform from the original digest-bound bytes', () => {
  expect(() =>
    assertLaunchImagePlatform(profile, { manifestJson, configJson }),
  ).not.toThrow();
  expect(() => assertLaunchImagePlatform(profile, undefined)).toThrow(
    expect.objectContaining(failure),
  );
  const wrongConfig = JSON.stringify({ os: 'linux', architecture: 'amd64' });
  const wrongManifest = JSON.stringify({
    schemaVersion: 2,
    config: { digest: digest(wrongConfig) },
  });
  expect(() =>
    assertLaunchImagePlatform(profile, {
      manifestJson,
      configJson: wrongConfig,
    }),
  ).toThrow(expect.objectContaining(failure));
  expect(() =>
    assertLaunchImagePlatform(
      { ...profile, imageDigest: digest(wrongManifest) },
      { manifestJson: wrongManifest, configJson: wrongConfig },
    ),
  ).toThrow(expect.objectContaining(failure));
});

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
  const originalControl = await readFile(f.probePath);
  await chmod(f.probePath, 0o644);
  await writeFile(f.probePath, 'different probe disk bytes');
  await chmod(f.probePath, 0o444);
  await expect(f.resolve(f.selected, signal)).rejects.toMatchObject(failure);
  await chmod(f.probePath, 0o644);
  await writeFile(f.probePath, originalControl);
  await chmod(f.probePath, 0o444);
  await chmod(f.pathA, 0o644);
  await writeFile(f.pathA, 'wrong');
  await chmod(f.pathA, 0o444);
  await expect(f.resolve(f.selected, signal)).rejects.toMatchObject(failure);
  await rm(f.pathA);
  await symlink(f.pathB, f.pathA);
  await expect(f.resolve(f.selected, signal)).rejects.toMatchObject(failure);
});

function sealedConfig(
  launch: Awaited<ReturnType<ReturnType<typeof createReadonlyVolumeResolver>>>,
) {
  const mounts = readonlyArtifactMounts(
    undefined,
    undefined,
    undefined,
    launch,
  );
  return {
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
}

it('checks both saved and live native mounts as exact sets, with guest proof', async () => {
  const f = await library();
  const launch = await f.resolve(f.selected, signal);
  const mounts = readonlyArtifactMounts(
    undefined,
    undefined,
    undefined,
    launch,
  );
  const config = sealedConfig(launch);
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
  expect(() => assertNoUnsealedNativeMounts(snapshot)).toThrow(
    expect.objectContaining(failure),
  );
  expect(() =>
    assertNoUnsealedNativeMounts({
      config: { mounts: [] },
      active_config: null,
    }),
  ).not.toThrow();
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
    mode[key].mounts.find((mount) => mount.guest === '/mnt/a')!.options.noexec =
      false;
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
  const probe = `99 95 254:48 / ${probeTarget} ro - ext4 /dev/vdd ro`;
  const report = (lines: string[], records = devices, visibleA = '100') =>
    [
      probe,
      ...lines,
      '---allrice-block-devices---',
      'vdd 254:48 1 ' + probeTag,
      ...records,
      '---allrice-visible-mounts---',
      '99 ' + probeTarget,
      visibleA + ' /mnt/a',
      '101 /mnt/b',
      '',
    ].join('\n');
  expect(() =>
    assertReadonlyGuestMounts(report([first, second]), mounts),
  ).not.toThrow();
  for (const bad of [
    report([first]),
    report(
      [first, second, '198 95 0:55 / /mnt rw - tmpfs tmpfs rw'],
      devices,
      '198',
    ),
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
        '102 95 254:64 / /mnt/extra ro,nosuid,nodev,noexec - ext4 /dev/vde ro',
      ],
      [...devices, device('vde', 64, 'extra')],
    ),
  ])
    expect(() => assertReadonlyGuestMounts(bad, mounts)).toThrow(
      expect.objectContaining(failure),
    );
});

it('rejects real startup orchestration before readiness and stops and detaches just the failed VM', async () => {
  const f = await library();
  const launch = await f.resolve(f.selected, signal);
  const home = join(f.dir, 'owned-vm');
  await mkdir(home);
  const socket = await mkdtemp('/tmp/v');
  dirs.push(socket);
  const rc = context();
  const h = harness();
  const attach = h.disk.attach;
  const inspectMount = h.disk.inspectMount!;
  h.disk.attach = async (...args) => {
    await attach(...args);
    return home;
  };
  h.disk.inspectMount = async (...args) => {
    const view = await inspectMount(...args);
    return view.state === 'attached' ? { ...view, mount: home } : view;
  };
  let name: string | undefined;
  let state = 'Absent';
  const seen: string[] = [];
  const config = sealedConfig(launch);
  const native = new MicrosandboxPersonVm({
    binary: '/fixture/msb',
    libkrunfw: '/fixture/libkrunfw',
    agentd: '/fixture/agentd',
    image: profile.imageRef,
    memoryMiB: 4096,
    socketRoot: socket,
    rootDiskGiB: 8,
    launch: {
      artifactRoot: f.dir,
      probeSha256: f.probeSha256,
      organizationId: rc.organizationId,
      profile: f.selected,
      imageProof: { manifestJson, configJson },
    },
    runner: async ({ args }) => {
      seen.push(args[0]!);
      switch (args[0]) {
        case '--version':
          return 'msb 0.7.16';
        case 'pull':
          return '';
        case 'list':
          return JSON.stringify(name ? [{ name, status: state }] : []);
        case 'create':
          name = args[args.indexOf('--name') + 1];
          state = 'Running';
          return '';
        case 'inspect':
          return JSON.stringify({
            name,
            config,
            active_config: config,
            status: state,
            pending_changes: [],
          });
        case 'exec':
          expect(args).toContain('--detach');
          expect(args[args.indexOf('--workdir') + 1]).toBe(
            '/opt/allrice/readonly-volume-probe',
          );
          expect(args.slice(args.indexOf('--') + 1)).toEqual([
            READONLY_GUEST_MOUNT_PROBE,
            '/opt/allrice/readonly-volume-probe',
            '/mnt/a',
            '/mnt/b',
          ]);
          return 'job-owned-vm';
        case 'wait':
          return JSON.stringify({ code: 0, timed_out: false, success: true });
        case 'logs':
          return JSON.stringify({
            id: 'job-owned-vm',
            s: 'stdout',
            e: null,
            d: 'missing Guest proof',
          });
        case 'stop':
          expect(args[1]).toBe(name);
          state = 'Stopped';
          return '';
        default:
          throw Error('Unexpected fixture command ' + args[0]);
      }
    },
  });
  const service = new PersonVmService({ ...h.options, native });
  await expect(
    service.prewarm(rc, { trigger: 'page' }, signal),
  ).rejects.toMatchObject(failure);
  expect(seen).toEqual(
    expect.arrayContaining(['create', 'exec', 'wait', 'logs', 'stop']),
  );
  expect(h.log).toContain('disk:detach');
  expect(h.log).not.toContain('runtime:start');
  expect(state).toBe('Stopped');
  await expect(f.resolve(f.selected, signal)).resolves.toEqual(launch);
});
