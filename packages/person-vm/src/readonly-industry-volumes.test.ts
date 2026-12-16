import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  link,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { realpath } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { MicrosandboxPersonVm } from './microsandbox.ts';
import { PersonVmAccountAttestationFailed, PersonVmError } from './contract.ts';
import { LINUX_EMPLOYEE_GUEST } from './linux-employee-layout.ts';
import { PersonVmService } from './person-vm.ts';
import { PostgresPersonVmStore } from './store.ts';
import { context, currentReceipt, harness } from './test-support.ts';
import {
  assertLaunchImagePlatform,
  assertNoUnsealedNativeMounts,
  assertReadonlyArtifactInspection,
  assertReadonlyGuestMounts,
  assertResolvedReadonlyVolumes,
  ACCOUNT_WORK_DISK_NAME,
  checkedPersonVmLaunchProfile,
  createReadonlyVolumeResolver,
  guestHasA2PrivateMount,
  industryVolumeGuestMount,
  issuePersonVmWorkDisk,
  readonlyArtifactMounts,
  readonlyArtifactReference,
  READONLY_GUEST_MOUNT_PROBE,
  withIssuedPersonVmWorkDisk,
  type PersonVmLaunchProfile,
  type PersonVmWorkDiskCustody,
  type PersonVmWorkDiskOwner,
  type ReadonlyDshDirectory,
  type ReadOnlyVolume,
} from './readonly-artifact.ts';

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof fs>();
  return { ...actual, open: vi.fn(actual.open) };
});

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
  await expect(f.resolve(f.selected, signal)).rejects.toBeInstanceOf(
    PersonVmAccountAttestationFailed,
  );
  await chmod(f.probePath, 0o644);
  await writeFile(f.probePath, originalControl);
  await chmod(f.probePath, 0o444);
  await chmod(f.pathA, 0o644);
  await writeFile(f.pathA, 'wrong');
  await chmod(f.pathA, 0o444);
  await expect(f.resolve(f.selected, signal)).rejects.toBeInstanceOf(
    PersonVmAccountAttestationFailed,
  );
  await rm(f.pathA);
  await symlink(f.pathB, f.pathA);
  await expect(f.resolve(f.selected, signal)).rejects.toSatisfy(
    (error: unknown) =>
      error instanceof PersonVmError &&
      !(error instanceof PersonVmAccountAttestationFailed),
  );
});

it('shares concurrent physical readonly hashes and rejects a changed sealed file after prewarm', async () => {
  const f = await library();
  const samples: { phase: string; cache?: string; bytes?: number }[] = [];
  const observe = (sample: (typeof samples)[number]) => samples.push(sample);
  const [first, second] = await Promise.all([
    f.resolve(f.selected, signal, undefined, observe),
    f.resolve(f.selected, signal, undefined, observe),
  ]);
  expect(first).toEqual(second);
  const probeBytes = (await readFile(f.probePath)).length;
  expect(
    samples
      .filter(({ cache }) => cache === 'read')
      .map(({ bytes }) => bytes)
      .sort((a, b) => a! - b!),
  ).toEqual([1, 1, probeBytes]);
  expect(samples.some(({ cache }) => cache === 'shared')).toBe(true);
  samples.length = 0;
  await expect(
    f.resolve(f.selected, signal, undefined, observe),
  ).resolves.toEqual(first);
  expect(samples.map(({ cache, bytes }) => [cache, bytes])).toEqual([
    ['hit', 0],
    ['hit', 0],
    ['hit', 0],
  ]);
  await chmod(f.pathA, 0o644);
  await writeFile(f.pathA, 'x');
  await chmod(f.pathA, 0o444);
  await expect(f.resolve(f.selected, signal)).rejects.toBeInstanceOf(
    PersonVmAccountAttestationFailed,
  );
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it('rejects a changed volume while its sibling is still hashing', async () => {
  const f = await library();
  await f.resolve(profile, signal);
  const openFile = (await vi.importActual<typeof fs>('node:fs/promises')).open;
  const pausedOpen = vi.mocked(fs.open);
  const readA = gate();
  const readB = gate();
  pausedOpen.mockImplementation(async (file, flags, mode) => {
    if (file === f.pathA) await readA.promise;
    return openFile(file, flags, mode);
  });
  const launch = f.resolve(f.selected, signal, undefined, (sample) => {
    if (sample.phase === 'readonlyVolumeHash' && sample.cache === 'read')
      readB.resolve();
  });
  void launch.catch(() => {});
  try {
    // Only B can emit a completed physical read while A is held.
    await readB.promise;
    await chmod(f.pathB, 0o644);
    await writeFile(f.pathB, 'different disk');
    await chmod(f.pathB, 0o444);
    readA.resolve();
    await expect(launch).rejects.toMatchObject(failure);
  } finally {
    readA.resolve();
    await launch.catch(() => {});
    pausedOpen.mockReset();
  }
});

it('rejects a verified launch when a volume changes before dispatch', async () => {
  const f = await library();
  const launch = await f.resolve(f.selected, signal);
  await chmod(f.pathB, 0o644);
  await writeFile(f.pathB, 'changed after assembly');
  await chmod(f.pathB, 0o444);
  await expect(
    assertResolvedReadonlyVolumes(launch, signal),
  ).rejects.toMatchObject(failure);
});

it('does not propagate one readonly caller cancellation into a joined validation', async () => {
  const f = await library();
  const entered = gate();
  const release = gate();
  const joined = gate();
  const openFile = (await vi.importActual<typeof fs>('node:fs/promises')).open;
  const pausedOpen = vi.mocked(fs.open);
  pausedOpen.mockClear();
  pausedOpen.mockImplementationOnce(async (path, flags, mode) => {
    expect(path).toBe(f.probePath);
    entered.resolve();
    await release.promise;
    return openFile(path, flags, mode);
  });
  const stop = new AbortController();
  const live = new AbortController();
  const subscribe = live.signal.addEventListener.bind(live.signal);
  vi.spyOn(live.signal, 'addEventListener').mockImplementation((...args) => {
    subscribe(...args);
    joined.resolve();
  });
  let verify: Promise<unknown> | undefined;
  const cancelled = f.resolve(profile, stop.signal);
  void cancelled.catch(() => {});
  try {
    await entered.promise;
    verify = f.resolve(profile, live.signal);
    void verify.catch(() => {});
    await joined.promise;
    stop.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    release.resolve();
    await expect(verify).resolves.toMatchObject({
      mountProbe: { hostPath: f.probePath },
    });
    expect(pausedOpen.mock.calls.map(([path]) => path)).toEqual([
      f.probePath,
      f.probePath,
    ]);
  } finally {
    release.resolve();
    stop.abort();
    await Promise.allSettled([cancelled, verify]);
    pausedOpen.mockRestore();
  }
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
    resources: {
      memory_mib: launch.memoryMiB,
      max_memory_mib: launch.memoryMiB,
    },
    mounts: mounts.map(({ type, host, guest, options }) => ({
      type,
      host,
      guest,
      options: { ...options },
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

it.each([8192, 16384])(
  'seals %d MiB and enforces matching industry role in both configuration and live mounts',
  async (memoryMiB) => {
    const f = await library();
    const binding = accountVm();
    const volumes = (['env', 'data'] as const).map((role, i) => {
      const id = i === 0 ? 'a' : 'b';
      return { ...block(id, industryVolumeGuestMount(role, id)), role };
    });
    const selected = { ...profile, memoryMiB, readOnlyVolumes: volumes };
    const launch = await f.resolve(selected, signal);
    for (const guestMount of [
      '/opt/allrice/dsh/a',
      '/opt/refdata/a',
      '/opt/science/a/child',
      '/opt/science/wrong',
    ])
      await expect(
        f.resolve(
          { ...selected, readOnlyVolumes: [{ ...volumes[0]!, guestMount }] },
          signal,
        ),
      ).rejects.toMatchObject(failure);
    // Role-less legacy volumes cannot squat on canonical industry mount roots.
    for (const guestMount of [
      '/opt/science',
      '/opt/science/a',
      '/opt/refdata',
      '/opt/refdata/b',
    ])
      await expect(
        f.resolve(
          {
            ...profile,
            memoryMiB: 4096,
            readOnlyVolumes: [block('a', guestMount)],
          },
          signal,
        ),
      ).rejects.toMatchObject(failure);
    await expect(
      f.resolve({ ...selected, memoryMiB: 16385 }, signal),
    ).rejects.toMatchObject(failure);

    const home = join(f.dir, 'vm');
    await mkdir(home);
    const seal = (create: boolean, v = launch) =>
      readonlyArtifactReference(
        home,
        binding,
        undefined,
        create,
        signal,
        undefined,
        undefined,
        undefined,
        undefined,
        v,
      );
    await seal(true);
    expect(
      JSON.parse(
        await readFile(join(home, 'allrice-readonly-dsh.json'), 'utf8'),
      ),
    ).toMatchObject({ version: 4, launch: { ...launch, memoryMiB } });
    await seal(false);
    await expect(
      seal(false, { ...launch, memoryMiB: 4096 }),
    ).rejects.toMatchObject(failure);

    // A legacy v3 seal stays readable for the same role-less <=4 GiB profile,
    // and rejects an in-place upgrade to an industry v4 profile (fail-closed).
    const legacyHome = join(f.dir, 'vm-legacy');
    await mkdir(legacyHome);
    const legacyLaunch = await f.resolve(f.selected, signal);
    await readonlyArtifactReference(
      legacyHome,
      binding,
      undefined,
      true,
      signal,
      undefined,
      undefined,
      undefined,
      undefined,
      legacyLaunch,
    );
    expect(
      JSON.parse(
        await readFile(join(legacyHome, 'allrice-readonly-dsh.json'), 'utf8'),
      ),
    ).toMatchObject({ version: 3 });
    await expect(
      readonlyArtifactReference(
        legacyHome,
        binding,
        undefined,
        false,
        signal,
        undefined,
        undefined,
        undefined,
        undefined,
        legacyLaunch,
      ),
    ).resolves.toBeUndefined();
    await expect(
      readonlyArtifactReference(
        legacyHome,
        binding,
        undefined,
        false,
        signal,
        undefined,
        undefined,
        undefined,
        undefined,
        launch,
      ),
    ).rejects.toBeInstanceOf(PersonVmAccountAttestationFailed);

    const config = sealedConfig(launch);
    const check = (saved: typeof config, active = config) =>
      assertReadonlyArtifactInspection(
        {
          name: 'industry',
          status: 'Running',
          pending_changes: [],
          config: saved,
          active_config: active,
        },
        'industry',
        undefined,
        true,
        undefined,
        undefined,
        launch,
      );
    expect(() => check(config)).not.toThrow();
    for (const guest of ['/opt/science/a', '/opt/refdata/b']) {
      const bad = structuredClone(config);
      const mount = bad.mounts.find((entry) => entry.guest === guest)!;
      expect(mount.options).toEqual({
        readonly: true,
        noexec: guest.includes('refdata'),
        nosuid: true,
        nodev: true,
      });
      mount.options.noexec = !mount.options.noexec;
      expect(() => check(config, bad)).toThrow(
        expect.objectContaining(failure),
      );
      expect(() => check(bad)).toThrow(expect.objectContaining(failure));
    }
    expect(() =>
      check(config, {
        ...config,
        resources: { ...config.resources, max_memory_mib: 4096 },
      }),
    ).toThrow(expect.objectContaining(failure));
    const targets = [
      '/opt/allrice/readonly-volume-probe',
      '/opt/science/a',
      '/opt/refdata/b',
    ];
    const report = [
      `99 95 254:16 / ${targets[0]} ro - ext4 /dev/vdb ro`,
      `100 95 254:32 / ${targets[1]} ro,nosuid,nodev - ext4 /dev/vdc ro`,
      `101 95 254:48 / ${targets[2]} ro,nosuid,nodev,noexec - ext4 /dev/vdd ro`,
      '---allrice-block-devices---',
      ...targets.map(
        (path, i) =>
          `vd${'bcd'[i]} 254:${16 * (i + 1)} 1 ${path.slice(1).replaceAll('/', '_').slice(0, 11)}_${digest(path).slice(7, 15)}`,
      ),
      '---allrice-visible-mounts---',
      ...targets.map((path, i) => `${99 + i} ${path}`),
      '',
    ].join('\n');
    const mounts = readonlyArtifactMounts(
      undefined,
      undefined,
      undefined,
      launch,
    );
    expect(() => assertReadonlyGuestMounts(report, mounts)).not.toThrow();
    for (const bad of [
      report.replace(
        '/opt/science/a ro,nosuid,nodev',
        '/opt/science/a ro,nosuid,nodev,noexec',
      ),
      report.replace('nodev,noexec', 'nodev'),
      report.replace(
        '/opt/science/a ro,nosuid,nodev',
        '/opt/science/a ro,nodev',
      ),
      report.replace(
        '/opt/science/a ro,nosuid,nodev',
        '/opt/science/a ro,nosuid',
      ),
    ])
      expect(() => assertReadonlyGuestMounts(bad, mounts)).toThrow(
        expect.objectContaining(failure),
      );
  },
);

it.each([false, true])(
  'checks exact saved and live mounts and kernel evidence with a managed work disk: %s',
  checkMountProofs,
);

async function checkMountProofs(withWork: boolean) {
  const f = await library();
  const binding = accountVm();
  const hostPath = join(f.dir, ACCOUNT_WORK_DISK_NAME);
  await writeFile(hostPath, 'owned work fixture', { mode: 0o600 });
  const receipt =
    withWork &&
    (await issuePersonVmWorkDisk(
      diskOwner(binding, f.dir),
      binding,
      f.dir,
      signal,
    ));
  const launch = await f.resolve(
    f.selected,
    signal,
    receipt ? { binding, receipt } : undefined,
  );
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
    const negatives = [missing, extra, source, writable, mode, image];
    if (withWork) {
      const oldDisk = arm();
      oldDisk[key].mounts.find(({ guest }) => guest === '/work')!.host =
        '/sealed/archive/old-work.ext4';
      const readonlyWork = arm();
      readonlyWork[key].mounts.find(
        ({ guest }) => guest === '/work',
      )!.options.readonly = true;
      const duplicateWork = arm();
      duplicateWork[key].mounts.push(
        duplicateWork[key].mounts.find(({ guest }) => guest === '/work')!,
      );
      negatives.push(oldDisk, readonlyWork, duplicateWork);
    }
    for (const bad of negatives)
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
  const workTag =
    'work_' + createHash('sha256').update('/work').digest('hex').slice(0, 8);
  const work = '103 95 254:80 / /work rw,nosuid,nodev - ext4 /dev/vdf rw';
  const privateBind =
    '104 95 254:80 /.allrice-host-private /var/lib/allrice/host-private rw,nosuid,nodev - ext4 /dev/vdf rw';
  const workDevice = `vdf 254:80 0 ${workTag}`;
  const report = (
    lines: string[],
    records = devices,
    visibleA = '100',
    mountedWork = work,
    reportedWork = workDevice,
  ) =>
    [
      probe,
      ...(withWork ? ['30 22 254:0 / / rw - ext4 /dev/vda rw'] : []),
      ...(withWork ? [mountedWork] : []),
      ...lines,
      '---allrice-block-devices---',
      'vdd 254:48 1 ' + probeTag,
      ...records,
      ...(withWork ? ['vda 254:0 0 vda'] : []),
      ...(withWork ? [reportedWork] : []),
      '---allrice-visible-mounts---',
      '99 ' + probeTarget,
      visibleA + ' /mnt/a',
      '101 /mnt/b',
      ...(withWork ? ['103 /work', '30 /'] : []),
      ...(lines.includes(privateBind)
        ? ['104 /var/lib/allrice/host-private']
        : []),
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
    report([first, second], [...devices, device('vde', 64, 'unmounted')]),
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
  if (withWork) {
    expect(() =>
      assertReadonlyGuestMounts(report([first, second, privateBind]), mounts),
    ).not.toThrow();
    expect(guestHasA2PrivateMount(report([first, second]))).toBe(false);
    expect(guestHasA2PrivateMount(report([first, second, privateBind]))).toBe(
      true,
    );
    for (const bad of [
      report([first, second, work.replace('/work', '/mnt/alias')]),
      report([first, second, work.replace('/work', '/work/nested')]),
      report([
        first,
        second,
        privateBind.replace('/.allrice-host-private', '/employees/another'),
      ]),
      report([first, second, privateBind.replace('254:80', '254:32')]),
      report([
        first,
        second,
        privateBind,
        privateBind.replace('104 95', '105 104'),
      ]),
      report(
        [first, second, '31 30 254:64 / / rw - ext4 /dev/vde rw'],
        [...devices, 'vde 254:64 0 unexpected'],
      ),
      report([
        first,
        second,
        privateBind,
        '105 95 0:99 / /var/lib/allrice rw - tmpfs tmpfs rw',
      ]),
      report([
        first,
        second,
        privateBind,
        '105 104 0:99 / /var/lib/allrice/host-private/shadow rw - tmpfs tmpfs rw',
      ]),
      report(
        [first, second],
        devices,
        '100',
        work.replace('/dev/vdf', '/dev/vdx'),
      ),
      report(
        [first, second],
        devices,
        '100',
        work.replace('rw,nosuid', 'ro,nosuid'),
      ),
      report(
        [first, second],
        devices,
        '100',
        work.replace('nodev', 'relatime'),
      ),
      report(
        [first, second],
        devices,
        '100',
        work,
        workDevice.replace(workTag, 'previous-disk'),
      ),
      report(
        [first, second],
        devices,
        '100',
        work,
        workDevice.replace('80 0 ', '80 1 '),
      ),
    ])
      expect(() => assertReadonlyGuestMounts(bad, mounts)).toThrow(
        expect.objectContaining(failure),
      );
  } else {
    expect(() =>
      assertReadonlyGuestMounts(report([first, second, privateBind]), mounts),
    ).toThrow(expect.objectContaining(failure));
  }
}

function accountVm() {
  return {
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 1,
  };
}

function diskOwner(
  binding: ReturnType<typeof accountVm>,
  mount: string,
): PersonVmWorkDiskOwner {
  return {
    disk: {
      inspect: async (vmId) => ({
        state: 'ready',
        disk: { vmId, tier: 'warm' },
      }),
      inspectMount: async (disk) =>
        disk.vmId === binding.vmId
          ? { state: 'attached', mount, image: { device: '1', inode: '2' } }
          : { state: 'unknown' },
    },
    async withCurrent(claimed, active, operation) {
      active.throwIfAborted();
      if (!isDeepStrictEqual(claimed, binding))
        throw new PersonVmError('LEASE_LOST');
      return operation(active, async () => active.throwIfAborted());
    },
  };
}

it('requires an issued receipt for the current account/instance/lease and the original backing inode', async () => {
  const f = await library();
  const binding = accountVm();
  const path = join(f.dir, ACCOUNT_WORK_DISK_NAME);
  await writeFile(path, 'new generation', { mode: 0o600 });
  const owner = diskOwner(binding, f.dir);
  const receipt = await issuePersonVmWorkDisk(owner, binding, f.dir, signal);
  const resolve = (claimed = binding, proof = receipt) =>
    f.resolve(f.selected, signal, { receipt: proof, binding: claimed });
  await expect(resolve()).resolves.toMatchObject({
    workDisk: { hostPath: path },
  });
  for (const other of [
    { ...binding, personId: randomUUID() },
    { ...binding, organizationId: randomUUID() },
    { ...binding, vmId: randomUUID() },
    { ...binding, instanceId: randomUUID() },
    { ...binding, leaseEpoch: binding.leaseEpoch + 1 },
  ]) {
    await expect(resolve(other)).rejects.toMatchObject(failure);
    await expect(
      issuePersonVmWorkDisk(owner, other, f.dir, signal),
    ).rejects.toMatchObject({ code: 'LEASE_LOST' });
  }
  await expect(resolve(binding, { ...receipt })).rejects.toMatchObject(failure);

  const alias = join(f.dir, 'archived');
  await mkdir(alias);
  await writeFile(join(alias, ACCOUNT_WORK_DISK_NAME), 'archived work', {
    mode: 0o600,
  });
  await expect(
    issuePersonVmWorkDisk(owner, binding, alias, signal),
  ).rejects.toMatchObject(failure);
  const linkPath = join(f.dir, 'alias.ext4');
  await link(path, linkPath);
  await expect(resolve()).rejects.toMatchObject(failure);
  await rm(linkPath);
  await rename(path, join(f.dir, 'archive.ext4'));
  await writeFile(path, 'new generation', { mode: 0o600 });
  await expect(resolve()).rejects.toMatchObject(failure);
});

it('keeps the retained mount seal valid when the same attached filesystem is renumbered', async () => {
  const f = await library();
  const binding = accountVm();
  await writeFile(join(f.dir, ACCOUNT_WORK_DISK_NAME), 'account backing', {
    mode: 0o600,
  });
  const receipt = await issuePersonVmWorkDisk(
    diskOwner(binding, f.dir),
    binding,
    f.dir,
    signal,
  );
  const launch = await f.resolve(f.selected, signal, { binding, receipt });
  const workDisk = launch.workDisk!;
  const reference = (create: boolean, selected: typeof launch) =>
    readonlyArtifactReference(
      f.dir,
      binding,
      undefined,
      create,
      signal,
      undefined,
      undefined,
      undefined,
      undefined,
      selected,
    );
  await reference(true, launch);
  const stable = {
    ...launch,
    workDisk: {
      ...workDisk,
      accountImage: { ...workDisk.accountImage, device: '16777229' },
      accountImageReceipt: {
        volumeUuid: '7196ec79-3602-4c8a-bc2f-b63125c97dc4',
        inode: workDisk.accountImage.inode,
        legacyDevice: workDisk.accountImage.device,
      },
    },
  };
  await expect(reference(false, stable)).resolves.toBeUndefined();
  await expect(
    reference(false, {
      ...stable,
      workDisk: {
        ...stable.workDisk,
        accountImageReceipt: {
          ...stable.workDisk.accountImageReceipt,
          legacyDevice: '16777235',
        },
      },
    }),
  ).rejects.toMatchObject(failure);
  const stableHome = join(f.dir, 'stable-home');
  await mkdir(stableHome, { mode: 0o700 });
  await readonlyArtifactReference(
    stableHome,
    binding,
    undefined,
    true,
    signal,
    undefined,
    undefined,
    undefined,
    undefined,
    stable,
  );
  const stableReference = JSON.parse(
    await readFile(join(stableHome, 'allrice-readonly-dsh.json'), 'utf8'),
  );
  expect(stableReference.launch.workDisk.accountImage).toEqual({
    volumeUuid: stable.workDisk.accountImageReceipt.volumeUuid,
    inode: workDisk.accountImage.inode,
  });
  await expect(
    readonlyArtifactReference(
      stableHome,
      binding,
      undefined,
      false,
      signal,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        ...stable,
        workDisk: {
          ...stable.workDisk,
          accountImageReceipt: {
            ...stable.workDisk.accountImageReceipt,
            volumeUuid: randomUUID(),
          },
        },
      },
    ),
  ).rejects.toMatchObject(failure);
  await expect(
    reference(false, {
      ...launch,
      workDisk: { ...workDisk, device: '999999' },
    }),
  ).resolves.toBeUndefined();
  await expect(
    reference(false, { ...launch, workDisk: { ...workDisk, inode: '999999' } }),
  ).rejects.toMatchObject(failure);
  await expect(
    reference(false, {
      ...launch,
      workDisk: {
        ...workDisk,
        accountImage: { ...workDisk.accountImage, inode: '999999' },
      },
    }),
  ).rejects.toMatchObject(failure);
});

it.each([
  'legacy',
  'with work disk',
  'work disk replaced during pull',
  'account attestation uses the disk custody fence',
  'industry 8 GiB',
  'industry 16 GiB',
] as const)(
  'guards native startup and cleans up failed readiness: %s',
  checkFailedStartupCleanup,
);

it('requires the sealed writable work disk before attesting an account Guest', async () => {
  const f = await library();
  const binding = accountVm();
  const socket = await mkdtemp('/tmp/v');
  dirs.push(socket);
  const native = new MicrosandboxPersonVm({
    binary: '/fixture/msb',
    libkrunfw: '/fixture/libkrunfw',
    agentd: '/fixture/agentd',
    image: profile.imageRef,
    memoryMiB: profile.memoryMiB,
    socketRoot: socket,
    rootDiskGiB: 8,
    launch: {
      artifactRoot: f.dir,
      probeSha256: f.probeSha256,
      organizationId: binding.organizationId,
      profile: f.selected,
      imageProof: { manifestJson, configJson },
    },
  });
  await expect(
    native.attestAccountGuest(
      {
        binding,
        signal,
        async assertCurrent() {
          throw Error('account attestation must stop before querying the VM');
        },
      },
      f.selected,
      { attachedMount: f.dir, stage: 'host-start' },
    ),
  ).rejects.toMatchObject(failure);
});

async function checkFailedStartupCleanup(
  scenario:
    | 'legacy'
    | 'with work disk'
    | 'work disk replaced during pull'
    | 'account attestation uses the disk custody fence'
    | 'industry 8 GiB'
    | 'industry 16 GiB',
) {
  const withWork = scenario !== 'legacy';
  const replaceWork = scenario === 'work disk replaced during pull';
  const checkAccount =
    scenario === 'account attestation uses the disk custody fence';
  const lostCustody = new PersonVmError('LEASE_LOST');
  let rejectCustodyAfterLaunch = false;
  let probeAcknowledged = false;
  const cleanupCalls: { args: string[]; diskHeld: boolean }[] = [];
  const f = await library();
  const expandedMemory =
    scenario === 'industry 8 GiB'
      ? 8192
      : scenario === 'industry 16 GiB'
        ? 16384
        : undefined;
  const picked = expandedMemory
    ? {
        ...f.selected,
        memoryMiB: expandedMemory,
        readOnlyVolumes: f.selected.readOnlyVolumes.map((volume) => {
          const role =
            volume.artifactId === 'a' ? ('env' as const) : ('data' as const);
          return {
            ...volume,
            guestMount: industryVolumeGuestMount(role, volume.artifactId),
            role,
          };
        }),
      }
    : f.selected;
  const launch = await f.resolve(picked, signal);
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
    return view.state === 'attached'
      ? { ...view, mount: home, image: { device: '1', inode: '2' } }
      : view;
  };
  let name: string | undefined;
  let state = 'Absent';
  const seen: string[] = [];
  const config = sealedConfig(launch);
  const work = join(home, ACCOUNT_WORK_DISK_NAME);
  let diskHeld = false;
  let capacityChecked = false;
  if (withWork) await writeFile(work, 'account backing', { mode: 0o600 });
  const native = new MicrosandboxPersonVm({
    binary: '/fixture/msb',
    libkrunfw: '/fixture/libkrunfw',
    agentd: '/fixture/agentd',
    image: profile.imageRef,
    memoryMiB: 4096,
    socketRoot: socket,
    rootDiskGiB: 8,
    ...(expandedMemory && {
      restartMemory: {
        memoryMiB: 4096,
        async reserve(request) {
          expect(request.binding.organizationId).toBe(rc.organizationId);
          expect(request.memoryMiB).toBe(expandedMemory);
          const check = async () => {
            capacityChecked = true;
          };
          return { signal, assertCurrent: check, commitRunning: check };
        },
      },
    }),
    launch: {
      artifactRoot: f.dir,
      probeSha256: f.probeSha256,
      organizationId: rc.organizationId,
      profile: f.selected,
      ...(expandedMemory && {
        resolveProfile: (id) =>
          id === rc.organizationId ? picked : f.selected,
      }),
      imageProof: { manifestJson, configJson },
      ...(withWork && {
        workDisk: {
          disk: {
            inspect: (id, active) => h.disk.inspect(id, active),
            inspectMount: (disk, active) => h.disk.inspectMount!(disk, active),
          },
          async withCurrent(_binding, active, operation) {
            active.throwIfAborted();
            expect(diskHeld).toBe(false);
            diskHeld = true;
            try {
              return await operation(active, async () => {
                active.throwIfAborted();
                expect(diskHeld).toBe(true);
                if (rejectCustodyAfterLaunch && probeAcknowledged)
                  throw lostCustody;
              });
            } finally {
              diskHeld = false;
            }
          },
        } satisfies PersonVmWorkDiskOwner,
      }),
    },
    runner: async ({ args }) => {
      seen.push(args[0]!);
      switch (args[0]) {
        case '--version':
          return 'msb 0.7.16';
        case 'pull':
          if (replaceWork) {
            await rename(work, join(home, 'original.ext4'));
            await writeFile(work, 'foreign disk', { mode: 0o600 });
          }
          return '';
        case 'list':
          return JSON.stringify(name ? [{ name, status: state }] : []);
        case 'create':
          if (expandedMemory) {
            expect(capacityChecked).toBe(true);
            for (const flag of ['--memory', '--max-memory'])
              expect(args[args.indexOf(flag) + 1]).toBe(`${expandedMemory}M`);
            expect(args).toContain(
              f.pathA +
                ':/opt/science/a:format=raw,fstype=ext4,ro,nodev,nosuid',
            );
            expect(args).toContain(
              f.pathB +
                ':/opt/refdata/b:format=raw,fstype=ext4,ro,nodev,nosuid,noexec',
            );
          }
          if (withWork) {
            expect(diskHeld).toBe(true);
            expect(args).toContain(
              work + ':/work:format=raw,fstype=ext4,rw,nodev,nosuid',
            );
            config.mounts.push({
              guest: '/work',
              host: work,
              type: 'DiskImage',
              format: 'Raw',
              fstype: 'ext4',
              options: {
                readonly: false,
                noexec: false,
                nodev: true,
                nosuid: true,
              },
            });
          }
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
          if (checkAccount) expect(diskHeld).toBe(true);
          expect(args).toContain('--detach');
          expect(args[args.indexOf('--workdir') + 1]).toBe(
            '/opt/allrice/readonly-volume-probe',
          );
          expect(args.slice(args.indexOf('--') + 1)).toEqual([
            READONLY_GUEST_MOUNT_PROBE,
            '/opt/allrice/readonly-volume-probe',
            ...(withWork ? ['/work'] : []),
            ...launch.readOnlyVolumes.map(({ guestMount }) => guestMount),
            ...(withWork ? ['/'] : []),
          ]);
          probeAcknowledged = true;
          return 'job-owned-vm';
        case 'kill':
          cleanupCalls.push({ args: [...args], diskHeld });
          return '';
        case 'wait':
          if (rejectCustodyAfterLaunch)
            cleanupCalls.push({ args: [...args], diskHeld });
          else if (checkAccount) {
            expect(diskHeld).toBe(true);
            expect(args[args.indexOf('--job') + 1]).toBe('job-owned-vm');
          }
          return JSON.stringify({ code: 0, timed_out: false, success: true });
        case 'logs':
          if (checkAccount) expect(diskHeld).toBe(true);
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
  if (checkAccount) {
    const binding = { ...accountVm(), organizationId: rc.organizationId };
    const disk = { vmId: binding.vmId, tier: 'warm' as const };
    await h.disk.create(disk, signal);
    await h.disk.attach(disk, signal);
    await native.prepare(binding, home, signal);
    await expect(
      native.create(binding, currentReceipt(binding), signal),
    ).rejects.toMatchObject(failure);
    expect(state).toBe('Running');
    seen.length = 0;
    vi.spyOn(native, 'requireAccountLaunchProfile').mockReturnValue(f.selected);
    const renew = vi.fn(async () => {
      // Production withCurrent holds FOR SHARE while this lease guard would
      // UPDATE the same VM row on a separate connection.
      expect(diskHeld).toBe(false);
    });
    await expect(
      native.attestAccountGuest(
        { binding, signal, assertCurrent: renew },
        f.selected,
        { attachedMount: home, stage: 'before-layout' },
      ),
    ).rejects.toMatchObject(failure);
    // The fixture fails on its deliberately missing Guest proof, after the
    // detached probe has executed and joined under the custody transaction.
    expect(seen.slice(-3)).toEqual(['exec', 'wait', 'logs']);
    expect(renew).toHaveBeenCalled();

    seen.length = 0;
    probeAcknowledged = false;
    rejectCustodyAfterLaunch = true;
    await expect(
      native.attestAccountGuest(
        { binding, signal, assertCurrent: renew },
        f.selected,
        { attachedMount: home, stage: 'before-layout' },
      ),
    ).rejects.toBe(lostCustody);
    expect(seen.slice(-3)).toEqual(['exec', 'kill', 'wait']);
    expect(cleanupCalls).toEqual([
      { args: ['kill', name, '--job', 'job-owned-vm'], diskHeld: true },
      {
        args: ['wait', name, '--job', 'job-owned-vm', '--format', 'json'],
        diskHeld: true,
      },
    ]);
    expect(seen).not.toContain('logs');

    seen.length = 0;
    rejectCustodyAfterLaunch = false;
    const lostOwner = new PersonVmError('LEASE_LOST');
    await expect(
      native.attestAccountGuest(
        {
          binding,
          signal,
          async assertCurrent() {
            // The later host-start guard is read-only and must still reject
            // a competing owner discovered after disk custody begins.
            if (diskHeld) throw lostOwner;
          },
        },
        f.selected,
        { attachedMount: home, stage: 'host-start' },
      ),
    ).rejects.toBe(lostOwner);
    expect(seen).not.toContain('exec');
    return;
  }
  const service = new PersonVmService({ ...h.options, native });
  await expect(
    service.prewarm(rc, { trigger: 'page' }, signal),
  ).rejects.toMatchObject(failure);
  if (replaceWork) expect(seen).not.toContain('create');
  else
    expect(seen).toEqual(
      expect.arrayContaining(['create', 'exec', 'wait', 'logs', 'stop']),
    );
  expect(h.log).toContain('disk:detach');
  expect(h.log).not.toContain('runtime:start');
  expect(state).toBe(replaceWork ? 'Absent' : 'Stopped');
  await expect(f.resolve(picked, signal)).resolves.toEqual(launch);
}

it('binds workDisk custody credentials to the active WeakMap transaction and expires them on exit', async () => {
  const f = await library();
  const binding = accountVm();
  await writeFile(join(f.dir, ACCOUNT_WORK_DISK_NAME), 'custody backing', {
    mode: 0o600,
  });
  let withCurrentCalls = 0;
  let inspectAttachedCalls = 0;
  const owner: PersonVmWorkDiskOwner = {
    disk: {
      inspect: vi.fn(async () => {
        throw new Error(
          'inspect must not run when inspectAttachedMount exists',
        );
      }),
      inspectMount: vi.fn(async () => {
        throw new Error(
          'inspectMount must not run when inspectAttachedMount exists',
        );
      }),
      inspectAttachedMount: vi.fn(async (vmId) => {
        inspectAttachedCalls += 1;
        return {
          state: 'attached' as const,
          mount: f.dir,
          disk: { vmId, tier: 'warm' as const },
          image: { device: '10', inode: '20' },
        };
      }),
    },
    async withCurrent(claimed, active, operation) {
      withCurrentCalls += 1;
      active.throwIfAborted();
      if (!isDeepStrictEqual(claimed, binding))
        throw new PersonVmError('LEASE_LOST');
      return operation(active, async () => active.throwIfAborted());
    },
  };

  let leaked!: PersonVmWorkDiskCustody;
  let capturedActive!: AbortSignal;
  const otherOwner: PersonVmWorkDiskOwner = { ...owner };
  const inside = await withIssuedPersonVmWorkDisk(
    owner,
    binding,
    f.dir,
    signal,
    async (custody, active) => {
      leaked = custody;
      capturedActive = active;
      // Forged spread cannot pass WeakMap lookup even inside the active transaction.
      await expect(
        f.resolve(f.selected, active, {
          custody: { ...custody },
          binding,
          owner,
          mount: f.dir,
        }),
      ).rejects.toMatchObject(failure);
      // Mismatched binding, owner, or mount cannot reuse this custody credential.
      await expect(
        f.resolve(f.selected, active, {
          custody,
          binding: { ...binding, leaseEpoch: binding.leaseEpoch + 1 },
          owner,
          mount: f.dir,
        }),
      ).rejects.toMatchObject(failure);
      await expect(
        f.resolve(f.selected, active, {
          custody,
          binding,
          owner: otherOwner,
          mount: f.dir,
        }),
      ).rejects.toMatchObject(failure);
      await expect(
        f.resolve(f.selected, active, {
          custody,
          binding,
          owner,
          mount: join(f.dir, 'other-mount'),
        }),
      ).rejects.toMatchObject(failure);
      return f.resolve(f.selected, active, {
        custody,
        binding,
        owner,
        mount: f.dir,
      });
    },
  );
  expect(inside.workDisk?.hostPath).toBe(join(f.dir, ACCOUNT_WORK_DISK_NAME));
  expect(withCurrentCalls).toBe(1);
  expect(inspectAttachedCalls).toBe(1);
  // Scoped signal aborts unconditionally on normal transaction commit too.
  expect(capturedActive.aborted).toBe(true);

  // As soon as the transaction exits, the captured custody handle is invalid.
  await expect(
    f.resolve(f.selected, signal, {
      custody: leaked,
      binding,
      owner,
      mount: f.dir,
    }),
  ).rejects.toMatchObject(failure);
  expect(withCurrentCalls).toBe(1);

  // P1-2: A verifyWorkDiskCustody call suspended on assertCurrent() MUST reject
  // if the enclosing withIssuedPersonVmWorkDisk transaction exits normally before
  // assertCurrent() resolves (even when the outer signal is not aborted).
  let releaseAssert!: () => void;
  let assertEnteredResolve!: () => void;
  const assertEntered = new Promise<void>((resolve) => {
    assertEnteredResolve = resolve;
  });
  let assertGateArmed = false;
  const suspendedOwner: PersonVmWorkDiskOwner = {
    disk: owner.disk,
    async withCurrent(claimed, active, operation) {
      active.throwIfAborted();
      if (!isDeepStrictEqual(claimed, binding))
        throw new PersonVmError('LEASE_LOST');
      return operation(active, async () => {
        if (!assertGateArmed) return;
        assertEnteredResolve();
        await new Promise<void>((resolve) => {
          releaseAssert = resolve;
        });
      });
    },
  };
  let lateResolve!: Promise<unknown>;
  await withIssuedPersonVmWorkDisk(
    suspendedOwner,
    binding,
    f.dir,
    signal,
    async (custody) => {
      assertGateArmed = true;
      lateResolve = f.resolve(f.selected, signal, {
        custody,
        binding,
        owner: suspendedOwner,
        mount: f.dir,
      });
      await assertEntered;
      // Transaction exits normally while lateResolve is still suspended on assertCurrent().
    },
  );
  releaseAssert();
  await expect(lateResolve).rejects.toMatchObject(failure);
});

it('deduplicates workDisk tx in attest, falls back on missing/plain-dir A2 with PersonVmAccountAttestationFailed, keeps L2223 tamper gate, and declares webChecked on create', async () => {
  const baseImage =
    'docker.io/library/node@sha256:af0bb4bf5b7318e3269417a7684a9e116c3c22eaf05382578b0d0d33de597ad2';
  const baseImageDigest = baseImage.slice(baseImage.indexOf('@') + 1);
  const f = await library();
  const baseProfile = checkedPersonVmLaunchProfile({
    imageRef: baseImage,
    imageDigest: baseImageDigest,
    platform: 'linux/arm64',
    memoryMiB: 2048,
    readOnlyVolumes: [],
  });
  const cacheManifestSha = 'a'.repeat(64);
  // Prepare a sealed readonlyDshDirectory with a bundled bwrap binary so
  // attestAccountGuest and launchPreparedAccountGuest run without mocking.
  const artifactSha256 = createHash('sha256')
    .update('pr1-dsh-artifact')
    .digest('hex');
  const releaseDir = join(f.dir, 'dsh-release', artifactSha256);
  const hostDirectory = join(releaseDir, 'public');
  const guestDirectory = `/opt/allrice/dsh/${artifactSha256}`;
  await mkdir(join(hostDirectory, 'sandbox-bin'), {
    recursive: true,
    mode: 0o700,
  });
  const bwrapBytes = Buffer.from('#!/bin/sh\nexit 0\n');
  const bwrapSha256 = createHash('sha256').update(bwrapBytes).digest('hex');
  await writeFile(join(hostDirectory, 'sandbox-bin/bwrap'), bwrapBytes, {
    mode: 0o555,
  });
  await chmod(join(hostDirectory, 'sandbox-bin'), 0o555);
  const descriptor = {
    kind: 'allrice-dsh-readonly-directory-v2',
    baseImage,
    hostDirectory,
    guestDirectory,
    artifactSha256,
    manifestSha256: '1'.repeat(64),
    treeSha256: '2'.repeat(64),
    dshVersion: '0.2.1-rc.2',
    nodeVersion: '22.23.2',
    publisherSha256: '3'.repeat(64),
    gateSha256: '4'.repeat(64),
    sandboxBackend: {
      kind: 'bubblewrap',
      path: 'sandbox-bin/bwrap',
      mode: 0o555,
      architecture: 'arm64',
      packageVersion: '0.8.0-2+deb12u1',
      packageSha256:
        'd044ba1d7961d835669035fcd1e11121f1dc960a1a2e1c6489a93ea44e083557',
      sha256: bwrapSha256,
    },
  };
  const descriptorBytes = Buffer.from(JSON.stringify(descriptor));
  const descriptorPath = join(releaseDir, 'descriptor.json');
  await writeFile(descriptorPath, descriptorBytes, { mode: 0o444 });
  const readonlyDshDirectory: ReadonlyDshDirectory = {
    descriptorPath,
    hostDirectory,
    guestDirectory,
    artifactSha256,
    manifestSha256: '1'.repeat(64),
    sealedManifestSha256: createHash('sha256')
      .update(descriptorBytes)
      .digest('hex'),
    treeSha256: '2'.repeat(64),
  };

  const binding = accountVm();
  const home = join(f.dir, 'account-mount');
  await mkdir(home, { mode: 0o700 });
  const workPath = join(home, ACCOUNT_WORK_DISK_NAME);
  await writeFile(workPath, 'account backing', { mode: 0o600 });
  const socket = await mkdtemp('/tmp/v');
  dirs.push(socket);
  try {
    let withCurrentCalls = 0;
    let inspectAttachedCalls = 0;
    let diskHeld = false;
    const workDiskOwner: PersonVmWorkDiskOwner = {
      disk: {
        inspect: vi.fn(async () => {
          throw new Error(
            'inspect must not run when inspectAttachedMount exists',
          );
        }),
        inspectMount: vi.fn(async () => {
          throw new Error(
            'inspectMount must not run when inspectAttachedMount exists',
          );
        }),
        inspectAttachedMount: vi.fn(async (vmId) => {
          inspectAttachedCalls += 1;
          return {
            state: 'attached' as const,
            mount: home,
            disk: { vmId, tier: 'warm' as const },
            image: { device: '7', inode: '11' },
          };
        }),
      },
      async withCurrent(claimed, active, operation) {
        withCurrentCalls += 1;
        expect(diskHeld).toBe(false);
        diskHeld = true;
        try {
          active.throwIfAborted();
          if (!isDeepStrictEqual(claimed, binding))
            throw new PersonVmError('LEASE_LOST');
          return await operation(active, async () => {
            active.throwIfAborted();
            expect(diskHeld).toBe(true);
          });
        } finally {
          diskHeld = false;
        }
      },
    };

    const tag = (guest: string) => {
      const slug = guest.replaceAll('/', '_').replace(/^_+/, '').slice(0, 11);
      const suffix = createHash('sha256')
        .update(guest)
        .digest('hex')
        .slice(0, 8);
      return slug ? slug + '_' + suffix : suffix;
    };
    const probeTarget = '/opt/allrice/readonly-volume-probe';
    const probeTag = tag(probeTarget);
    const workTag = tag('/work');
    const dshTag = tag(guestDirectory);

    let a2Mode: 'mounted' | 'missing-dir' | 'plain-dir' | 'tampered-mount' =
      'missing-dir';
    const probeInvocations: string[][] = [];
    let vmName = '';
    let vmState = 'Absent';
    let publishedPorts: { host: number; guest: number }[] = [];
    let jobCounter = 0;
    const jobExits = new Map<string, { code: number; stdout: string }>();

    const buildMountReport = (
      targets: readonly string[],
    ): { code: number; stdout: string } => {
      const wantsPrivate = targets.includes(LINUX_EMPLOYEE_GUEST.private);
      if (wantsPrivate && a2Mode === 'missing-dir') {
        // Mirrors readonly-mount-probe.c:54-58 exit 1 when private path does not exist.
        return { code: 1, stdout: '' };
      }
      const mountLines = [
        `98 95 0:44 / ${guestDirectory} ro - virtiofs ${dshTag} ro`,
        `99 95 254:48 / ${probeTarget} ro - ext4 /dev/vdd ro`,
        '30 22 254:0 / / rw - ext4 /dev/vda rw',
        '103 95 254:80 / /work rw,nosuid,nodev - ext4 /dev/vdf rw',
      ];
      if (a2Mode === 'mounted') {
        mountLines.push(
          `104 95 254:80 ${LINUX_EMPLOYEE_GUEST.privateBacking.slice('/work'.length)} ${LINUX_EMPLOYEE_GUEST.private} rw,nosuid,nodev - ext4 /dev/vdf rw`,
        );
      } else if (a2Mode === 'tampered-mount') {
        mountLines.push(
          `104 95 254:80 /employees/wrong ${LINUX_EMPLOYEE_GUEST.private} rw,nosuid,nodev - ext4 /dev/vdf rw`,
        );
      }
      const visibleLines = targets.map((target) => {
        if (target === guestDirectory) return `98 ${target}`;
        if (target === probeTarget) return `99 ${target}`;
        if (target === '/work') return `103 ${target}`;
        if (target === '/') return `30 ${target}`;
        if (target === LINUX_EMPLOYEE_GUEST.private) {
          return a2Mode === 'plain-dir' ? `30 ${target}` : `104 ${target}`;
        }
        throw new Error(`unexpected probe target ${target}`);
      });
      return {
        code: 0,
        stdout: [
          ...mountLines,
          '---allrice-block-devices---',
          `vdd 254:48 1 ${probeTag}`,
          'vda 254:0 0 vda',
          `vdf 254:80 0 ${workTag}`,
          '---allrice-visible-mounts---',
          ...visibleLines,
          '',
        ].join('\n'),
      };
    };

    const inspectPayload = () => {
      const config = {
        image: { Oci: { reference: baseImage } },
        manifest_digest: baseImageDigest,
        resources: { memory_mib: 2048, max_memory_mib: 2048 },
        mounts: [
          {
            type: 'Bind',
            host: hostDirectory,
            guest: guestDirectory,
            options: {
              readonly: true,
              noexec: false,
              nosuid: false,
              nodev: false,
            },
            stat_virtualization: 'strict',
            host_permissions: 'private',
            follow_root_symlinks: false,
            quota_mib: null,
          },
          {
            type: 'DiskImage',
            host: f.probePath,
            guest: probeTarget,
            format: 'Raw',
            fstype: 'ext4',
            options: {
              readonly: true,
              noexec: false,
              nosuid: false,
              nodev: false,
            },
          },
          {
            type: 'DiskImage',
            host: workPath,
            guest: '/work',
            format: 'Raw',
            fstype: 'ext4',
            options: {
              readonly: false,
              noexec: false,
              nosuid: true,
              nodev: true,
            },
          },
        ],
        network: {
          ports: publishedPorts.map(({ host, guest }) => ({
            host_bind: '127.0.0.1',
            host_port: host,
            guest_port: guest,
            protocol: 'tcp',
          })),
          policy: {
            default_ingress: 'deny',
            rules: [
              {
                action: 'allow',
                direction: 'egress',
                destination: { host: true },
                protocols: ['tcp'],
                ports: [{ start: 38990, end: 38990 }],
              },
              ...publishedPorts.map(({ guest }) => ({
                action: 'allow',
                direction: 'ingress',
                destination: { cidr: '127.0.0.1/32' },
                protocols: ['tcp'],
                ports: [{ start: guest, end: guest }],
              })),
            ],
          },
        },
      };
      return JSON.stringify({
        name: vmName,
        status: vmState,
        config,
        active_config: vmState === 'Running' ? config : null,
        pending_changes: [],
      });
    };

    const native = new MicrosandboxPersonVm({
      binary: '/fixture/msb',
      libkrunfw: '/fixture/libkrunfw',
      agentd: '/fixture/agentd',
      image: baseImage,
      memoryMiB: 2048,
      socketRoot: socket,
      rootDiskGiB: 8,
      readonlyDshDirectory,
      publicImageCache: {
        directory: join(f.dir, 'cache', cacheManifestSha),
        manifestSha256: cacheManifestSha,
      },
      refreshBoundPublicCache: async () => true,
      launch: {
        artifactRoot: f.dir,
        probeSha256: f.probeSha256,
        organizationId: binding.organizationId,
        profile: baseProfile,
        workDisk: workDiskOwner,
      },
      runner: async ({ args }) => {
        switch (args[0]) {
          case '--version':
            return 'microsandbox 0.7.16';
          case 'pull':
            return '';
          case 'list':
            return JSON.stringify(
              vmName ? [{ name: vmName, status: vmState }] : [],
            );
          case 'create': {
            vmName = args[args.indexOf('--name') + 1]!;
            vmState = 'Running';
            publishedPorts = [];
            for (let i = 0; i < args.length; i += 1) {
              if (args[i] === '-p') {
                const [, hostPort, guestPort] = args[i + 1]!.split(':');
                publishedPorts.push({
                  host: Number(hostPort),
                  guest: Number(guestPort),
                });
              }
            }
            return '';
          }
          case 'inspect':
            return inspectPayload();
          case 'ping':
            return 'pong';
          case 'exec': {
            const sep = args.indexOf('--');
            const cmd = args.slice(sep + 1);
            const id = `job-${++jobCounter}`;
            if (cmd[0] === READONLY_GUEST_MOUNT_PROBE) {
              expect(diskHeld).toBe(true);
              const targets = cmd.slice(1);
              probeInvocations.push(targets);
              jobExits.set(id, buildMountReport(targets));
            } else {
              jobExits.set(id, { code: 0, stdout: 'dispatched' });
            }
            return id;
          }
          case 'wait': {
            const id = args[args.indexOf('--job') + 1]!;
            const result = jobExits.get(id) ?? { code: 0, stdout: '' };
            return JSON.stringify({
              code: result.code,
              timed_out: false,
              success: result.code === 0,
            });
          }
          case 'logs': {
            const id = args[args.indexOf('--job') + 1]!;
            const result = jobExits.get(id) ?? { code: 0, stdout: '' };
            return JSON.stringify({
              id,
              s: 'stdout',
              e: null,
              d: result.stdout,
            });
          }
          default:
            throw new Error(`Unexpected msb command: ${args.join(' ')}`);
        }
      },
    });

    await native.prepare(binding, home, signal);
    const rosterFacts = {
      personId: binding.personId,
      organizationId: binding.organizationId,
      entries: [
        {
          workspaceId: randomUUID(),
          employeeInstanceId: randomUUID(),
          employeeRevision: 1,
          employeeVersionId: randomUUID(),
        },
      ],
    };
    const web = await native.prepareWebEndpoints(
      binding,
      {
        ...rosterFacts,
        digest: `sha256:${createHash('sha256').update(JSON.stringify(rosterFacts)).digest('hex')}`,
      },
      signal,
    );
    // 1. create() verifies web endpoints inside postCreateVerify and declares
    //    webChecked: true without guessing A2 private mount before Stage A.
    a2Mode = 'missing-dir';
    probeInvocations.length = 0;
    withCurrentCalls = 0;
    inspectAttachedCalls = 0;
    const createReceipt = await native.create(
      binding,
      currentReceipt(binding),
      signal,
      web,
    );
    expect(createReceipt).toEqual({ webChecked: true });
    // create() runs: artifact(create=true) [issue + verify = 2], msbCreate [1],
    // postCreateVerify [1 consolidated tx] = 4 total (down from 6), and never
    // includes LINUX_EMPLOYEE_GUEST.private on postCreateVerify.
    expect(withCurrentCalls).toBe(4);
    expect(inspectAttachedCalls).toBe(4);
    expect(probeInvocations).toHaveLength(1);
    expect(probeInvocations[0]).not.toContain(LINUX_EMPLOYEE_GUEST.private);

    // 2. Standalone assertWebEndpoints still independently verifies workDisk.
    withCurrentCalls = 0;
    inspectAttachedCalls = 0;
    await native.assertWebEndpoints(web, signal);
    expect(withCurrentCalls).toBe(2);
    expect(inspectAttachedCalls).toBe(2);

    // 3. attestAccountGuest('before-layout'): 1 withCurrent, 1 inspectAttachedMount,
    //    1 probe without A2 private path, and outer assertCurrent never runs inside diskHeld.
    const outerLeaseGuard = vi.fn(async () => {
      expect(diskHeld).toBe(false);
    });
    probeInvocations.length = 0;
    withCurrentCalls = 0;
    inspectAttachedCalls = 0;
    const beforeSeal = await native.attestAccountGuest(
      { binding, signal, assertCurrent: outerLeaseGuard },
      baseProfile,
      { attachedMount: home, stage: 'before-layout' },
    );
    expect(beforeSeal.bwrapSha256).toBe(bwrapSha256);
    expect(withCurrentCalls).toBe(1);
    expect(inspectAttachedCalls).toBe(1);
    expect(probeInvocations).toHaveLength(1);
    expect(probeInvocations[0]).not.toContain(LINUX_EMPLOYEE_GUEST.private);
    expect(outerLeaseGuard).toHaveBeenCalled();

    // 4. attestAccountGuest('host-start') with valid A2 private mount:
    //    1 withCurrent, 1 inspectAttachedMount, and ONLY 1 probe directly including A2 private.
    a2Mode = 'mounted';
    probeInvocations.length = 0;
    withCurrentCalls = 0;
    inspectAttachedCalls = 0;
    const hostSeal = await native.attestAccountGuest(
      { binding, signal, assertCurrent: async () => {} },
      baseProfile,
      { attachedMount: home, stage: 'host-start' },
    );
    expect(hostSeal.bwrapSha256).toBe(bwrapSha256);
    expect(withCurrentCalls).toBe(1);
    expect(inspectAttachedCalls).toBe(1);
    expect(probeInvocations).toHaveLength(1);
    expect(probeInvocations[0]).toContain(LINUX_EMPLOYEE_GUEST.private);

    // 5. Opus P1-2: missing A2 private path (mount-proof exits 1 on single-step)
    //    MUST fall back to two-step and throw PersonVmAccountAttestationFailed (not plain PROVIDER_FAILED).
    a2Mode = 'missing-dir';
    probeInvocations.length = 0;
    withCurrentCalls = 0;
    const missingErr = await native
      .attestAccountGuest(
        { binding, signal, assertCurrent: async () => {} },
        baseProfile,
        { attachedMount: home, stage: 'host-start' },
      )
      .catch((err: unknown) => err);
    expect(missingErr).toBeInstanceOf(PersonVmAccountAttestationFailed);
    expect(withCurrentCalls).toBe(1);
    expect(probeInvocations).toHaveLength(2);
    expect(probeInvocations[0]).toContain(LINUX_EMPLOYEE_GUEST.private);
    expect(probeInvocations[1]).not.toContain(LINUX_EMPLOYEE_GUEST.private);

    // 6. Opus P1-2 + fail-closed: plain directory at A2 path (not a mount point)
    //    exits 0 with mountinfo lacking A2, so it fails closed in 1 probe with
    //    PersonVmAccountAttestationFailed (no redundant fallback probe).
    a2Mode = 'plain-dir';
    probeInvocations.length = 0;
    const plainDirErr = await native
      .attestAccountGuest(
        { binding, signal, assertCurrent: async () => {} },
        baseProfile,
        { attachedMount: home, stage: 'host-start' },
      )
      .catch((err: unknown) => err);
    expect(plainDirErr).toBeInstanceOf(PersonVmAccountAttestationFailed);
    expect(probeInvocations).toHaveLength(1);

    // 6b. Fail-closed TOCTOU test: if probe #1 observes tampered mounts, attest
    //     MUST fail closed immediately in 1 probe and NEVER retry probe #2 even
    //     if probe #2 would observe clean mounts.
    let flipAfterFirstProbe = true;
    a2Mode = 'tampered-mount';
    probeInvocations.length = 0;
    const prevRun = (
      native as unknown as {
        run: (cmd: { args: readonly string[] }) => Promise<string>;
      }
    ).run;
    (
      native as unknown as {
        run: (cmd: { args: readonly string[] }) => Promise<string>;
      }
    ).run = async (cmd) => {
      const out = await prevRun(cmd);
      if (flipAfterFirstProbe && cmd.args[0] === 'logs') {
        flipAfterFirstProbe = false;
        a2Mode = 'mounted';
      }
      return out;
    };
    try {
      const toctouErr = await native
        .attestAccountGuest(
          { binding, signal, assertCurrent: async () => {} },
          baseProfile,
          { attachedMount: home, stage: 'host-start' },
        )
        .catch((err: unknown) => err);
      expect(toctouErr).toBeInstanceOf(PersonVmAccountAttestationFailed);
      expect(probeInvocations).toHaveLength(1);
    } finally {
      (
        native as unknown as {
          run: (cmd: { args: readonly string[] }) => Promise<string>;
        }
      ).run = prevRun;
    }

    // 7. Non-probe error (LEASE_LOST) during host-start must NOT trigger fallback.
    a2Mode = 'mounted';
    probeInvocations.length = 0;
    const leaseLost = new PersonVmError('LEASE_LOST');
    await expect(
      native.attestAccountGuest(
        {
          binding,
          signal,
          async assertCurrent() {
            if (diskHeld) throw leaseLost;
          },
        },
        baseProfile,
        { attachedMount: home, stage: 'host-start' },
      ),
    ).rejects.toBe(leaseLost);
    expect(probeInvocations).toHaveLength(0);

    // 8. Opus P0 / L2223: launchPreparedAccountGuest MUST run host-start attest
    //    after staging and intercept post-stage mount tampering BEFORE dispatch
    //    (failing closed in 1 probe, never retrying or dispatching).
    const dispatch = vi.fn(
      async (
        active: AbortSignal,
        run: (signal: AbortSignal) => Promise<string>,
      ) => run(active),
    );
    const plan = { launcher: '/work/launcher', env: {} };
    const command = { executable: '/usr/local/bin/node', args: ['-v'] };
    a2Mode = 'tampered-mount';
    probeInvocations.length = 0;
    const tamperErr = await native
      .launchPreparedAccountGuest(
        { binding, signal, assertCurrent: async () => {} },
        plan,
        command,
        baseProfile,
        home,
        dispatch,
      )
      .catch((err: unknown) => err);
    expect(tamperErr).toBeInstanceOf(PersonVmAccountAttestationFailed);
    expect(probeInvocations).toHaveLength(1);
    expect(dispatch).not.toHaveBeenCalled();

    // Happy path for L2223 launchPreparedAccountGuest: 1 withCurrent, 1 probe, dispatches cleanly.
    a2Mode = 'mounted';
    probeInvocations.length = 0;
    withCurrentCalls = 0;
    inspectAttachedCalls = 0;
    const launched = await native.launchPreparedAccountGuest(
      { binding, signal, assertCurrent: async () => {} },
      plan,
      command,
      baseProfile,
      home,
      dispatch,
    );
    expect(launched.jobId).toMatch(/^job-/);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(withCurrentCalls).toBe(1);
    expect(inspectAttachedCalls).toBe(1);
    expect(probeInvocations).toHaveLength(1);
    expect(probeInvocations[0]).toContain(LINUX_EMPLOYEE_GUEST.private);

    // 9. ping() also consolidates to 1 withCurrent and 1 inspectAttachedMount.
    withCurrentCalls = 0;
    inspectAttachedCalls = 0;
    await native.ping(binding, signal);
    expect(withCurrentCalls).toBe(1);
    expect(inspectAttachedCalls).toBe(1);
    expect(workDiskOwner.disk.inspect).not.toHaveBeenCalled();
    expect(workDiskOwner.disk.inspectMount).not.toHaveBeenCalled();

    // 10. Tampered published web ports during create(..., web) fail inside
    //     postCreateVerify and never return { webChecked: true }.
    vmName = '';
    vmState = 'Absent';
    const prevPortsRun = (
      native as unknown as {
        run: (cmd: { args: readonly string[] }) => Promise<string>;
      }
    ).run;
    (
      native as unknown as {
        run: (cmd: { args: readonly string[] }) => Promise<string>;
      }
    ).run = async (cmd) => {
      const out = await prevPortsRun(cmd);
      if (cmd.args[0] === 'create') {
        publishedPorts = publishedPorts.map((p) => ({
          ...p,
          guest: p.guest + 1,
        }));
      }
      return out;
    };
    try {
      await expect(
        native.create(binding, currentReceipt(binding), signal, web),
      ).rejects.toMatchObject(failure);
    } finally {
      (
        native as unknown as {
          run: (cmd: { args: readonly string[] }) => Promise<string>;
        }
      ).run = prevPortsRun;
    }
  } finally {
    await chmod(join(hostDirectory, 'sandbox-bin'), 0o700).catch(() => {});
  }
});

it('prewarms organization industry volumes before acquiring work-disk custody during attestAccountGuest and fails closed on tampered disk', async () => {
  const f = await library();
  const home = join(f.dir, 'owned-industry-attest');
  await mkdir(home, { mode: 0o700 });
  const socket = await mkdtemp('/tmp/v');
  dirs.push(socket);
  const work = join(home, ACCOUNT_WORK_DISK_NAME);
  await writeFile(work, 'account work backing', { mode: 0o600 });
  const binding = accountVm();

  // Minimal valid readonlyDshDirectory fixture with bubblewrap sandbox backend.
  const bwrapBytes = Buffer.from('synthetic-bwrap-industry-attest');
  const bwrapSha = createHash('sha256').update(bwrapBytes).digest('hex');
  const artifactSha256 = 'a'.repeat(64);
  const manifestSha256 = 'b'.repeat(64);
  const treeSha256 = 'c'.repeat(64);
  const dshRoot = join(f.dir, 'dsh-industry', artifactSha256);
  const hostDirectory = join(dshRoot, 'public');
  const descriptorPath = join(dshRoot, 'descriptor.json');
  const guestDirectory = `/opt/allrice/dsh/${artifactSha256}`;
  const baseImage =
    'docker.io/library/node@sha256:af0bb4bf5b7318e3269417a7684a9e116c3c22eaf05382578b0d0d33de597ad2';
  const baseConfigJson = JSON.stringify({ os: 'linux', architecture: 'arm64' });
  const baseManifestJson = JSON.stringify({
    schemaVersion: 2,
    config: {
      digest:
        'sha256:' + createHash('sha256').update(baseConfigJson).digest('hex'),
    },
  });
  await mkdir(join(hostDirectory, 'sandbox-bin'), {
    recursive: true,
    mode: 0o700,
  });
  await writeFile(join(hostDirectory, 'sandbox-bin', 'bwrap'), bwrapBytes, {
    mode: 0o555,
  });
  await chmod(join(hostDirectory, 'sandbox-bin'), 0o555);
  const descriptor = JSON.stringify({
    kind: 'allrice-dsh-readonly-directory-v2',
    baseImage,
    hostDirectory,
    guestDirectory,
    artifactSha256,
    manifestSha256,
    treeSha256,
    dshVersion: '0.2.1-rc.2',
    nodeVersion: '22.23.2',
    publisherSha256: '1'.repeat(64),
    gateSha256: '2'.repeat(64),
    sandboxBackend: {
      kind: 'bubblewrap',
      path: 'sandbox-bin/bwrap',
      mode: 0o555,
      architecture: 'arm64',
      packageVersion: '0.8.0-2+deb12u1',
      packageSha256:
        'd044ba1d7961d835669035fcd1e11121f1dc960a1a2e1c6489a93ea44e083557',
      sha256: bwrapSha,
    },
  });
  await writeFile(descriptorPath, descriptor, { mode: 0o444 });
  const sealedManifestSha256 = createHash('sha256')
    .update(descriptor)
    .digest('hex');
  const readonlyDshDirectory: ReadonlyDshDirectory = {
    descriptorPath,
    hostDirectory,
    guestDirectory,
    artifactSha256,
    manifestSha256,
    sealedManifestSha256,
    treeSha256,
  };

  // Use imgRef matching baseManifestJson for assertLaunchImagePlatform;
  // pre-warm rejects the tampered env volume before reaching PG work-disk lock.
  const imgDigest =
    'sha256:' + createHash('sha256').update(baseManifestJson).digest('hex');
  const imgRef = `docker.io/library/node@${imgDigest}`;
  const imgPlatformProfile: PersonVmLaunchProfile = {
    imageRef: imgRef,
    imageDigest: imgDigest,
    platform: 'linux/arm64',
    memoryMiB: 2048,
    readOnlyVolumes: [],
  };
  const imgIndustryProfile: PersonVmLaunchProfile = {
    ...imgPlatformProfile,
    memoryMiB: 8192,
    readOnlyVolumes: [
      { ...block('a', industryVolumeGuestMount('env', 'a')), role: 'env' },
      { ...block('b', industryVolumeGuestMount('data', 'b')), role: 'data' },
    ],
  };

  let withCurrentCalled = 0;
  const workDiskOwner: PersonVmWorkDiskOwner = {
    disk: {
      inspect: vi.fn(),
      inspectMount: vi.fn(),
      inspectAttachedMount: vi.fn(async () => ({
        state: 'attached' as const,
        mount: home,
        disk: { vmId: binding.vmId, tier: 'warm' as const },
        image: { device: '7', inode: '8' },
      })),
    },
    async withCurrent(_b, active, operation) {
      withCurrentCalled += 1;
      return operation(active, async () => active.throwIfAborted());
    },
  };

  const native = new MicrosandboxPersonVm({
    binary: '/fixture/msb',
    libkrunfw: '/fixture/libkrunfw',
    agentd: '/fixture/agentd',
    image: imgRef,
    memoryMiB: 2048,
    socketRoot: socket,
    rootDiskGiB: 8,
    readonlyDshDirectory,
    restartMemory: {
      memoryMiB: 2048,
      reserve: async () => ({
        signal,
        assertCurrent: async () => {},
        commitRunning: async () => {},
      }),
    },
    launch: {
      artifactRoot: f.dir,
      probeSha256: f.probeSha256,
      profile: imgPlatformProfile,
      resolveProfile: (orgId) =>
        orgId === binding.organizationId
          ? imgIndustryProfile
          : imgPlatformProfile,
      imageProof: {
        manifestJson: baseManifestJson,
        configJson: baseConfigJson,
      },
      workDisk: workDiskOwner,
    },
    runner: async ({ args }) => {
      if (args[0] === '--version') return 'msb 0.7.16';
      if (args[0] === 'list')
        return JSON.stringify([
          { name: `allrice-${binding.vmId}`, status: 'Running' },
        ]);
      throw Error('Unexpected command ' + args[0]);
    },
  });

  try {
    await native.prepare(binding, home, signal);
    // Tamper the industry env volume on disk AFTER prepare, BEFORE attestAccountGuest.
    await rm(f.pathA);
    await writeFile(f.pathA, 'tampered env bytes', { mode: 0o444 });
    // Pre-warming the org's selected industry profile MUST detect the tampered
    // volume and fail closed BEFORE acquiring the PG FOR SHARE work-disk lock!
    await expect(
      native.attestAccountGuest(
        { binding, signal, assertCurrent: async () => {} },
        imgIndustryProfile,
        { attachedMount: home, stage: 'before-layout' },
      ),
    ).rejects.toBeInstanceOf(PersonVmAccountAttestationFailed);
    expect(withCurrentCalled).toBe(0);
  } finally {
    await chmod(join(hostDirectory, 'sandbox-bin'), 0o700).catch(() => {});
  }
});

it.each([8192, 16384] as const)(
  'propagates %d MiB capacity fence across create->bootstrap->running, commits once, and aborts bootstrap on fence loss',
  async (memoryMiB) => {
    const f = await library();
    const home = join(f.dir, `owned-create-${memoryMiB}`);
    await mkdir(home, { mode: 0o700 });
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
      return view.state === 'attached'
        ? { ...view, mount: home, image: { device: '1', inode: '2' } }
        : view;
    };
    const picked: PersonVmLaunchProfile = {
      ...f.selected,
      memoryMiB,
      readOnlyVolumes: f.selected.readOnlyVolumes.map((volume) => {
        const role =
          volume.artifactId === 'a' ? ('env' as const) : ('data' as const);
        return {
          ...volume,
          guestMount: industryVolumeGuestMount(role, volume.artifactId),
          role,
        };
      }),
    };
    const launch = await f.resolve(picked, signal);
    const config = sealedConfig(launch);
    const targets = [
      '/opt/allrice/readonly-volume-probe',
      '/opt/refdata/b',
      '/opt/science/a',
    ];
    const validReport = [
      `99 95 254:16 / ${targets[0]} ro - ext4 /dev/vdb ro`,
      `100 95 254:32 / ${targets[1]} ro,nosuid,nodev,noexec - ext4 /dev/vdc ro`,
      `101 95 254:48 / ${targets[2]} ro,nosuid,nodev - ext4 /dev/vdd ro`,
      '---allrice-block-devices---',
      ...targets.map(
        (path, i) =>
          `vd${'bcd'[i]} 254:${16 * (i + 1)} 1 ${path.slice(1).replaceAll('/', '_').slice(0, 11)}_${digest(path).slice(7, 15)}`,
      ),
      '---allrice-visible-mounts---',
      ...targets.map((path, i) => `${99 + i} ${path}`),
      '',
    ].join('\n');

    let name: string | undefined;
    let state = 'Absent';
    const validPlan = {
      files: [
        {
          path: '/work/memory/init.cjs',
          contents: '// synthetic initializer',
          mode: 0o700,
        },
        {
          path: '/work/memory/launcher',
          contents: '#!/bin/sh\nexec "$@"\n',
          mode: 0o700,
        },
        { path: '/work/memory/config.json', contents: '{}', mode: 0o600 },
      ],
      initialize: {
        executable: 'node' as const,
        args: ['/work/memory/init.cjs', '/work/memory/config.json'],
      },
      launcher: '/work/memory/launcher',
      env: { BASH_ENV: '/work/memory/bash-env' },
    };
    h.runtime.memoryGuestPlan = async () => validPlan;
    h.runtime.retireAfterNativeStop = async () => {};
    h.runtime.start = async () => {};
    const commitRunning = vi.fn(async () => {});
    const assertCurrent = vi.fn(async () => {});
    let fenceAbort = new AbortController();
    const native = new MicrosandboxPersonVm({
      binary: '/fixture/msb',
      libkrunfw: '/fixture/libkrunfw',
      agentd: '/fixture/agentd',
      image: profile.imageRef,
      memoryMiB: 4096,
      socketRoot: socket,
      rootDiskGiB: 8,
      restartMemory: {
        memoryMiB: 4096,
        async reserve(request) {
          expect(request.binding.organizationId).toBe(rc.organizationId);
          expect(request.memoryMiB).toBe(memoryMiB);
          return {
            signal: fenceAbort.signal,
            assertCurrent,
            commitRunning,
          };
        },
      },
      launch: {
        artifactRoot: f.dir,
        probeSha256: f.probeSha256,
        organizationId: rc.organizationId,
        profile: f.selected,
        resolveProfile: (id) =>
          id === rc.organizationId ? picked : f.selected,
        imageProof: { manifestJson, configJson },
      },
      runner: async ({ args }) => {
        switch (args[0]) {
          case '--version':
            return 'msb 0.7.16';
          case 'pull':
          case 'cp':
          case 'kill':
            return '';
          case 'list':
            return JSON.stringify(name ? [{ name, status: state }] : []);
          case 'create':
            name = args[args.indexOf('--name') + 1];
            state = 'Running';
            return '';
          case 'start':
            state = 'Running';
            return '';
          case 'stop':
            state = 'Stopped';
            return '';
          case 'inspect':
            return JSON.stringify({
              name,
              config,
              active_config: state === 'Running' ? config : null,
              status: state,
              pending_changes: [],
            });
          case 'exec':
            return args.includes(READONLY_GUEST_MOUNT_PROBE)
              ? 'job-probe'
              : 'job-boot';
          case 'wait':
            return JSON.stringify({ code: 0, timed_out: false, success: true });
          case 'logs':
            return JSON.stringify({
              id: 'job-probe',
              s: 'stdout',
              e: null,
              d: validReport,
            });
          case 'ping':
            return 'pong';
          default:
            throw Error('Unexpected command ' + args[0]);
        }
      },
    });
    const service = new PersonVmService({ ...h.options, native });
    await service.create(rc, signal);
    await expect(service.start(rc, signal)).resolves.toMatchObject({
      phase: 'running',
      ready: true,
    });
    expect(commitRunning).toHaveBeenCalledTimes(1);
    expect(assertCurrent).toHaveBeenCalled();

    // Retained restart at the exact same industry seal also commits once.
    const runningBinding = await service.resolve(rc, signal);
    await native.stop(runningBinding, signal);
    await service.stop(rc, signal);
    commitRunning.mockClear();
    await expect(service.start(rc, signal)).resolves.toMatchObject({
      phase: 'running',
      ready: true,
    });
    expect(commitRunning).toHaveBeenCalledTimes(1);

    // Tier drift on a stopped v4-sealed VM fails closed before native start.
    const resumedBinding = await service.resolve(rc, signal);
    await native.stop(resumedBinding, signal);
    await service.stop(rc, signal);
    const driftedProfile: PersonVmLaunchProfile = {
      ...picked,
      memoryMiB: memoryMiB === 8192 ? 16384 : 8192,
    };
    let driftedStartCalled = false;
    const driftedNative = new MicrosandboxPersonVm({
      binary: '/fixture/msb',
      libkrunfw: '/fixture/libkrunfw',
      agentd: '/fixture/agentd',
      image: profile.imageRef,
      memoryMiB: 4096,
      socketRoot: socket,
      rootDiskGiB: 8,
      restartMemory: {
        memoryMiB: 4096,
        async reserve() {
          throw Error('must not reserve on mismatched v4 seal');
        },
      },
      launch: {
        artifactRoot: f.dir,
        probeSha256: f.probeSha256,
        organizationId: rc.organizationId,
        profile: f.selected,
        resolveProfile: (id) =>
          id === rc.organizationId ? driftedProfile : f.selected,
        imageProof: { manifestJson, configJson },
      },
      runner: async ({ args }) => {
        if (args[0] === '--version') return 'msb 0.7.16';
        if (args[0] === 'list')
          return JSON.stringify([{ name, status: 'Stopped' }]);
        if (args[0] === 'stop') return '';
        if (args[0] === 'inspect')
          return JSON.stringify({
            name,
            config,
            active_config: null,
            status: 'Stopped',
            pending_changes: [],
          });
        if (args[0] === 'start') driftedStartCalled = true;
        throw Error('drifted start must fail closed before ' + args[0]);
      },
    });
    const driftedService = new PersonVmService({
      ...h.options,
      native: driftedNative,
    });
    await expect(driftedService.start(rc, signal)).rejects.toMatchObject(
      failure,
    );
    expect(driftedStartCalled).toBe(false);

    // Second fresh account: abort capacity.signal during bootstrap -> stops VM,
    // never calls commitRunning, never publishes running.
    const rc2 = context();
    const home2 = join(f.dir, `owned-abort-${memoryMiB}`);
    await mkdir(home2, { mode: 0o700 });
    const h2 = harness();
    const attach2 = h2.disk.attach;
    const inspectMount2 = h2.disk.inspectMount!;
    h2.disk.attach = async (...args) => {
      await attach2(...args);
      return home2;
    };
    h2.disk.inspectMount = async (...args) => {
      const view = await inspectMount2(...args);
      return view.state === 'attached'
        ? { ...view, mount: home2, image: { device: '3', inode: '4' } }
        : view;
    };
    fenceAbort = new AbortController();
    const commitRunning2 = vi.fn(async () => {});
    const abortReason = new PersonVmError('LEASE_LOST');
    h2.runtime.memoryGuestPlan = async () => validPlan;
    h2.runtime.retireAfterNativeStop = async () => {};
    h2.runtime.start = async (_b, active) => {
      fenceAbort.abort(abortReason);
      active.throwIfAborted();
    };
    let name2: string | undefined;
    let state2 = 'Absent';
    const native2 = new MicrosandboxPersonVm({
      binary: '/fixture/msb',
      libkrunfw: '/fixture/libkrunfw',
      agentd: '/fixture/agentd',
      image: profile.imageRef,
      memoryMiB: 4096,
      socketRoot: socket,
      rootDiskGiB: 8,
      restartMemory: {
        memoryMiB: 4096,
        async reserve() {
          return {
            signal: fenceAbort.signal,
            assertCurrent: async () => {},
            commitRunning: commitRunning2,
          };
        },
      },
      launch: {
        artifactRoot: f.dir,
        probeSha256: f.probeSha256,
        organizationId: rc2.organizationId,
        profile: f.selected,
        resolveProfile: (id) =>
          id === rc2.organizationId ? picked : f.selected,
        imageProof: { manifestJson, configJson },
      },
      runner: async ({ args }) => {
        switch (args[0]) {
          case '--version':
            return 'msb 0.7.16';
          case 'pull':
          case 'cp':
          case 'kill':
            return '';
          case 'list':
            return JSON.stringify(
              name2 ? [{ name: name2, status: state2 }] : [],
            );
          case 'create':
            name2 = args[args.indexOf('--name') + 1];
            state2 = 'Running';
            return '';
          case 'stop':
            state2 = 'Stopped';
            return '';
          case 'inspect':
            return JSON.stringify({
              name: name2,
              config,
              active_config: state2 === 'Running' ? config : null,
              status: state2,
              pending_changes: [],
            });
          case 'exec':
            return args.includes(READONLY_GUEST_MOUNT_PROBE)
              ? 'job-probe'
              : 'job-boot';
          case 'wait':
            return JSON.stringify({ code: 0, timed_out: false, success: true });
          case 'logs':
            return JSON.stringify({
              id: 'job-probe',
              s: 'stdout',
              e: null,
              d: validReport,
            });
          default:
            throw Error('Unexpected command ' + args[0]);
        }
      },
    });
    const service2 = new PersonVmService({ ...h2.options, native: native2 });
    await service2.create(rc2, signal);
    await expect(service2.start(rc2, signal)).rejects.toBe(abortReason);
    expect(commitRunning2).not.toHaveBeenCalled();
    expect(state2).toBe('Stopped');
    expect(await service2.read(rc2, signal)).toMatchObject({
      phase: 'stopped',
      ready: false,
    });
  },
);

it('restores an 8 GiB industry VM snapshot with matching memory and volume flags and rejects drifted active memory', async () => {
  const f = await library();
  const home = join(f.dir, 'owned-restore-8g');
  await mkdir(home, { mode: 0o700 });
  const socket = await mkdtemp('/tmp/v');
  dirs.push(socket);
  const binding = accountVm();
  const picked: PersonVmLaunchProfile = {
    ...f.selected,
    memoryMiB: 8192,
    readOnlyVolumes: f.selected.readOnlyVolumes.map((volume) => {
      const role =
        volume.artifactId === 'a' ? ('env' as const) : ('data' as const);
      return {
        ...volume,
        guestMount: industryVolumeGuestMount(role, volume.artifactId),
        role,
      };
    }),
  };
  const launch = await f.resolve(picked, signal);
  const config = sealedConfig(launch);
  const targets = [
    '/opt/allrice/readonly-volume-probe',
    '/opt/refdata/b',
    '/opt/science/a',
  ];
  const validReport = [
    `99 95 254:16 / ${targets[0]} ro - ext4 /dev/vdb ro`,
    `100 95 254:32 / ${targets[1]} ro,nosuid,nodev,noexec - ext4 /dev/vdc ro`,
    `101 95 254:48 / ${targets[2]} ro,nosuid,nodev - ext4 /dev/vdd ro`,
    '---allrice-block-devices---',
    ...targets.map(
      (path, i) =>
        `vd${'bcd'[i]} 254:${16 * (i + 1)} 1 ${path.slice(1).replaceAll('/', '_').slice(0, 11)}_${digest(path).slice(7, 15)}`,
    ),
    '---allrice-visible-mounts---',
    ...targets.map((path, i) => `${99 + i} ${path}`),
    '',
  ].join('\n');

  let restoredArgs: string[] = [];
  let activeMemoryDrift = false;
  const legacyName = `allrice-${binding.vmId}`;
  const webName = `${legacyName}-web`;
  let webState = 'Absent';
  let publishedPorts: { host: number; guest: number }[] = [];
  const commitRunning = vi.fn(async () => {});
  const native = new MicrosandboxPersonVm({
    binary: '/fixture/msb',
    libkrunfw: '/fixture/libkrunfw',
    agentd: '/fixture/agentd',
    image: profile.imageRef,
    memoryMiB: 4096,
    socketRoot: socket,
    rootDiskGiB: 8,
    employeePortSlots: 1,
    restartMemory: {
      memoryMiB: 4096,
      async reserve(request) {
        expect(request.memoryMiB).toBe(8192);
        return {
          signal,
          assertCurrent: async () => {},
          commitRunning,
        };
      },
    },
    launch: {
      artifactRoot: f.dir,
      probeSha256: f.probeSha256,
      organizationId: binding.organizationId,
      profile: f.selected,
      resolveProfile: (id) =>
        id === binding.organizationId ? picked : f.selected,
      imageProof: { manifestJson, configJson },
    },
    runner: async ({ args }) => {
      switch (args[0]) {
        case '--version':
          return 'msb 0.7.16';
        case 'list':
          return JSON.stringify([
            { name: legacyName, status: 'Stopped' },
            ...(webState !== 'Absent'
              ? [{ name: webName, status: webState }]
              : []),
          ]);
        case 'snap':
          return args[1] === 'ls' ? '[]' : '';
        case 'stop':
          webState = 'Stopped';
          return '';
        case 'remove':
          webState = 'Absent';
          return '';
        case 'restore': {
          restoredArgs = [...args];
          publishedPorts = [];
          for (let i = 0; i < args.length; i += 1) {
            if (args[i] === '-p') {
              const [, hostPort, guestPort] = args[i + 1]!.split(':');
              publishedPorts.push({
                host: Number(hostPort),
                guest: Number(guestPort),
              });
            }
          }
          webState = 'Running';
          return '';
        }
        case 'inspect': {
          const target = args[1];
          const isWeb = target === webName;
          const activeConfig = isWeb
            ? {
                ...config,
                resources: activeMemoryDrift
                  ? { memory_mib: 8192, max_memory_mib: 4096 }
                  : config.resources,
                network: {
                  ports: publishedPorts.map((p) => ({
                    host_bind: '127.0.0.1',
                    host_port: p.host,
                    guest_port: p.guest,
                    protocol: 'tcp',
                  })),
                  policy: {
                    default_ingress: 'deny',
                    rules: publishedPorts.map((p) => ({
                      action: 'allow',
                      direction: 'ingress',
                      destination: { cidr: '127.0.0.1/32' },
                      protocols: ['tcp'],
                      ports: [{ start: p.guest, end: p.guest }],
                    })),
                  },
                },
              }
            : null;
          return JSON.stringify({
            name: target,
            config: isWeb
              ? { ...config, network: activeConfig!.network }
              : config,
            active_config: activeConfig,
            status: isWeb ? webState : 'Stopped',
            pending_changes: [],
          });
        }
        case 'exec':
          return 'job-restore-probe';
        case 'wait':
          return JSON.stringify({ code: 0, timed_out: false, success: true });
        case 'logs':
          return JSON.stringify({
            id: 'job-restore-probe',
            s: 'stdout',
            e: null,
            d: validReport,
          });
        default:
          throw Error('Unexpected command ' + args[0]);
      }
    },
  });

  await native.prepare(binding, home, signal);
  await readonlyArtifactReference(
    join(socket, binding.vmId),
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
  const entry = {
    workspaceId: randomUUID(),
    employeeInstanceId: randomUUID(),
    employeeRevision: 1,
    employeeVersionId: randomUUID(),
  };
  const facts = {
    personId: binding.personId,
    organizationId: binding.organizationId,
    entries: [entry],
  };
  const roster = {
    ...facts,
    digest: `sha256:${createHash('sha256').update(JSON.stringify(facts)).digest('hex')}`,
  };
  await writeFile(
    join(home, 'microsandbox/allrice-native-web-endpoints.json'),
    JSON.stringify({
      version: 1,
      vmId: binding.vmId,
      personId: binding.personId,
      organizationId: binding.organizationId,
      digest: roster.digest,
      endpoints: [{ ...entry, hostPort: 18101, guestPort: 18101 }],
    }),
    { mode: 0o600 },
  );
  const webReceipt = await native.prepareWebEndpoints(binding, roster, signal, {
    retained: true,
  });
  expect(webReceipt.upgrade).toBe('pending');

  // 1. Drifted active max_memory_mib (4096 != 8192) is rejected fail-closed.
  activeMemoryDrift = true;
  await expect(
    native.startWithWebEndpoints(webReceipt, signal, {
      binding,
      bindingId: randomUUID(),
      gatewayPorts: [],
    }),
  ).rejects.toMatchObject(failure);
  expect(restoredArgs[restoredArgs.indexOf('--memory') + 1]).toBe('8192M');
  expect(restoredArgs).toContain(
    f.pathA + ':/opt/science/a:format=raw,fstype=ext4,ro,nodev,nosuid',
  );
  expect(restoredArgs).toContain(
    f.pathB + ':/opt/refdata/b:format=raw,fstype=ext4,ro,nodev,nosuid,noexec',
  );

  // 2. Exact 8192 MiB restored readback succeeds and returns the capacity fence.
  activeMemoryDrift = false;
  webState = 'Absent';
  const fence = await native.startWithWebEndpoints(webReceipt, signal, {
    binding,
    bindingId: randomUUID(),
    gatewayPorts: [],
  });
  expect(fence).toBeDefined();
  await fence!.commitRunning();
  expect(commitRunning).toHaveBeenCalledOnce();
});

it('rejects malformed runtime role, non-string artifactId, and invalid store capacity object fail-closed', () => {
  expect(() =>
    industryVolumeGuestMount('env', null as unknown as string),
  ).toThrow(expect.objectContaining(failure));
  expect(() =>
    checkedPersonVmLaunchProfile({
      ...profile,
      readOnlyVolumes: [
        {
          ...block('a', '/opt/science/a'),
          artifactId: null as unknown as string,
          role: 'env',
        },
      ],
    }),
  ).toThrow(expect.objectContaining(failure));
  expect(() =>
    readonlyArtifactMounts(undefined, undefined, undefined, {
      ...profile,
      mountProbe: { hostPath: '/probe', sha256: 'a'.repeat(64) },
      readOnlyVolumes: [
        {
          ...block('a', '/opt/science/a'),
          role: 'work' as unknown as 'env',
          hostPath: '/objects/a/volume.ext4',
        },
      ],
    }),
  ).toThrow(expect.objectContaining(failure));
  for (const invalidCapacity of [
    null,
    { budgetMiB: 8704 },
    { memoryMiB: () => 2048 },
  ]) {
    expect(
      () =>
        new PostgresPersonVmStore(
          () => {
            throw Error('unused');
          },
          undefined,
          invalidCapacity as unknown as {
            budgetMiB: number;
            memoryMiB(orgId: string): number;
          },
        ),
    ).toThrow(expect.objectContaining(failure));
  }
});
