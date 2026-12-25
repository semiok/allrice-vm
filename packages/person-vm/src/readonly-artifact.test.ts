import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { PersonVmAccountAttestationFailed, PersonVmError } from './contract.ts';
import {
  assertReadonlyArtifactInspection,
  COMMAND_MEMORY_CONTROL_FILES,
  checkedReadonlyDshDirectory,
  checkedReadonlyDshRuntimeDisk,
  createReadonlyDshDiskVerifier,
  createReadonlyVolumeResolver,
  createRetainedGuestArtifactVerifier,
  rebindRestoredReadonlyReference,
  ACCOUNT_WORK_DISK_NAME,
  hashCommandMemoryControlFiles,
  industryVolumeGuestMount,
  readonlyArtifactReference,
  selectedReadonlyRuntimeDisk,
  verifyReadonlyCommandMemoryDirectory,
  verifyReadonlyDshDirectory,
  retainedNodeImageUpgrade,
  type ReadonlyDshDirectory,
  type ReadonlyDshRuntimeDisk,
  type PersonVmLaunchProfile,
} from './readonly-artifact.ts';

const image =
  'docker.io/library/node@sha256:ac64809a8efb131e69ba488389d48cabac18d0256faf8348d39636db85cda903';
const bins =
  'anthropic-ai-sdk cordis crc32 dsh dsoffice is-docker is-inside-container js-yaml node-which pi-ai playwright playwright-core semver which-command xlsx yaml'.split(
    ' ',
  );
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const roots: string[] = [];
async function remove(path: string) {
  if ((await lstat(path)).isDirectory()) {
    await chmod(path, 0o700);
    for (const name of await readdir(path)) await remove(join(path, name));
  }
  await rm(path, { force: true, recursive: true });
}
afterEach(async () => {
  for (const path of roots.splice(0)) await remove(path);
});

async function fixture(archive = 'small synthetic archive') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ar-ro-')));
  roots.push(root);
  const artifactSha256 = sha(archive),
    release = join(root, artifactSha256),
    hostDirectory = join(release, 'public');
  await mkdir(join(hostDirectory, 'node_modules/.bin'), {
    recursive: true,
    mode: 0o700,
  });
  await writeFile(
    join(hostDirectory, 'node_modules/code.js'),
    'synthetic public code\n',
    { mode: 0o444 },
  );
  for (const name of bins)
    await symlink('../code.js', join(hostDirectory, 'node_modules/.bin', name));
  for (const dir of ['node_modules/.bin', 'node_modules', '.'])
    await chmod(join(hostDirectory, dir), 0o555);
  const location = {
    hostDirectory,
    guestDirectory: `/opt/allrice/dsh/${artifactSha256}`,
    artifactSha256,
    manifestSha256: sha('original locked member manifest'),
    descriptorPath: join(release, 'descriptor.json'),
  };
  // Synthetic trusted release receipt; actual publisher interoperability is tested in pack's real Python test.
  const treeSha256 = sha('publisher verified synthetic tree');
  const descriptor = {
    kind: 'allrice-dsh-readonly-directory-v2',
    ...location,
    baseImage: image,
    archiveBytes: 512,
    manifestBytes: 100,
    dshVersion: '0.3.0-rc.4',
    nodeVersion: '24.22.3',
    publisherSha256: sha('synthetic publisher'),
    gateSha256: sha('synthetic gate'),
    treeSha256,
  };
  const raw = JSON.stringify(descriptor);
  const c = { ...location, treeSha256, sealedManifestSha256: sha(raw) };
  await writeFile(c.descriptorPath, raw, { mode: 0o444 });
  await writeFile(
    join(release, 'manifest.json'),
    'original audit-only member manifest',
    { mode: 0o444 },
  );
  await chmod(release, 0o555);
  async function changeSeal(
    changes: Record<string, unknown>,
    trustedPin = false,
  ) {
    const raw = JSON.stringify({ ...descriptor, ...changes });
    await chmod(c.descriptorPath, 0o644);
    await writeFile(c.descriptorPath, raw);
    await chmod(c.descriptorPath, 0o444);
    if (trustedPin) c.sealedManifestSha256 = sha(raw);
  }
  return { root, c, changeSeal };
}
const signal = () => new AbortController().signal;
it('reads the old Guest seal only with the old DSH and Node image', async () => {
  const { c, changeSeal } = await fixture();
  const legacyImage =
    'docker.io/library/node@sha256:af0bb4bf5b7318e3269417a7684a9e116c3c22eaf05382578b0d0d33de597ad2';
  await changeSeal(
    {
      baseImage: legacyImage,
      dshVersion: '0.2.1-rc.2',
      nodeVersion: '22.23.2',
    },
    true,
  );
  await expect(
    verifyReadonlyDshDirectory(c, legacyImage, signal(), '0.2.1-rc.2'),
  ).resolves.toMatchObject({ dshVersion: '0.2.1-rc.2' });
  await expect(
    verifyReadonlyDshDirectory(c, legacyImage, signal()),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
});

it('admits a future Node image only through explicitly registered seal and upgrade fixtures', async () => {
  const current = await fixture();
  const next = await fixture();
  const future = {
    image: 'docker.io/library/node@sha256:' + 'f'.repeat(64),
    dshVersion: '0.3.0',
    nodeVersion: '25.0.0',
  };
  const releases = [
    { image, dshVersion: '0.3.0-rc.4', nodeVersion: '24.22.3' },
    future,
  ].map(({ nodeVersion, ...release }) => ({
    ...release,
    rejectsNode: (seal: { nodeVersion?: unknown }) =>
      seal.nodeVersion !== nodeVersion,
  }));
  const edges = [
    {
      previous: image,
      next: future.image,
      before: '24.22.3',
      after: future.nodeVersion,
    },
  ];
  await next.changeSeal(
    {
      baseImage: future.image,
      nodeVersion: future.nodeVersion,
      dshVersion: future.dshVersion,
    },
    true,
  );
  await expect(
    verifyReadonlyDshDirectory(
      current.c,
      image,
      signal(),
      releases[0]!.dshVersion,
      releases,
    ),
  ).resolves.toMatchObject({ dshVersion: '0.3.0-rc.4' });
  await expect(
    verifyReadonlyDshDirectory(
      next.c,
      future.image,
      signal(),
      future.dshVersion,
    ),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  await expect(
    verifyReadonlyDshDirectory(
      next.c,
      future.image,
      signal(),
      future.dshVersion,
      releases,
    ),
  ).resolves.toMatchObject({ dshVersion: future.dshVersion });
  await next.changeSeal(
    {
      baseImage: future.image,
      nodeVersion: '24.22.3',
      dshVersion: future.dshVersion,
    },
    true,
  );
  await expect(
    verifyReadonlyDshDirectory(
      next.c,
      future.image,
      signal(),
      future.dshVersion,
      releases,
    ),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  expect(retainedNodeImageUpgrade(image, future.image)).toBeUndefined();
  expect(retainedNodeImageUpgrade(image, future.image, edges)).toEqual({
    before: '24.22.3',
    after: future.nodeVersion,
  });
  expect(retainedNodeImageUpgrade(future.image, image, edges)).toBeUndefined();
});

it('verifies the launch-sealed Guest and rejects a different artifact with the same DSH version', async () => {
  const running = await fixture();
  const home = join(running.root, 'existing-vm');
  await mkdir(home);
  const binding = {
    vmId: randomUUID(),
    personId: randomUUID(),
    organizationId: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 1,
  };
  await readonlyArtifactReference(
    home,
    binding,
    running.c,
    true,
    signal(),
    running.c.sealedManifestSha256,
  );
  const reference = JSON.parse(
    await readFile(join(home, 'allrice-readonly-dsh.json'), 'utf8'),
  );
  await expect(
    createRetainedGuestArtifactVerifier({ directory: running.c, image })(
      reference,
      binding,
      signal(),
    ),
  ).resolves.toMatchObject({
    dshVersion: '0.3.0-rc.4',
    descriptorSha256: running.c.sealedManifestSha256,
  });
  const next = await fixture('different published Guest bytes');
  await expect(
    createRetainedGuestArtifactVerifier({ directory: next.c, image })(
      reference,
      binding,
      signal(),
    ),
  ).rejects.toBeInstanceOf(PersonVmAccountAttestationFailed);
});

it('verifies the original account launch against the candidate probe, tenant profile and work disk', async () => {
  const running = await fixture();
  const home = join(running.root, 'account-vm');
  const artifactRoot = join(running.root, 'launch-volumes');
  await mkdir(home);
  const publish = async (id: string, payload: string) => {
    const digest = sha(payload);
    const path = join(artifactRoot, id, digest);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, 'volume.ext4'), payload, { mode: 0o444 });
    return digest;
  };
  const probeSha256 = await publish('.mount-probe', 'approved launch probe');
  const otherProbe = await publish('.mount-probe', 'changed launch probe');
  const volumeDigest = await publish(
    'industry',
    'approved organization volume',
  );
  const binding = {
    vmId: randomUUID(),
    personId: randomUUID(),
    organizationId: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 1,
  };
  const profile: PersonVmLaunchProfile = {
    imageRef: image,
    imageDigest: image.slice(image.lastIndexOf('@') + 1),
    platform: 'linux/arm64',
    memoryMiB: 4096,
    readOnlyVolumes: [
      {
        artifactId: 'industry',
        digest: volumeDigest,
        kind: 'disk',
        format: 'raw',
        fsType: 'ext4',
        mode: 'ro',
        guestMount: '/mnt/industry',
      },
    ],
  };
  const work = {
    hostPath: join(home, 'work-4.1.ext4'),
    device: '13',
    inode: '99',
    accountImage: { device: '12', inode: '123' },
    accountImageReceipt: {
      volumeUuid: randomUUID(),
      inode: '123',
      legacyDevice: '12',
    },
  };
  const resolver = createReadonlyVolumeResolver(artifactRoot, probeSha256);
  await readonlyArtifactReference(
    home,
    binding,
    running.c,
    true,
    signal(),
    running.c.sealedManifestSha256,
    undefined,
    undefined,
    undefined,
    { ...(await resolver(profile, signal())), workDisk: work },
  );
  const reference = JSON.parse(
    await readFile(join(home, 'allrice-readonly-dsh.json'), 'utf8'),
  );
  function verify(probe: string, launchProfile = profile) {
    return createRetainedGuestArtifactVerifier({
      directory: running.c,
      image,
      launch: {
        artifactRoot,
        probeSha256: probe,
        resolveProfile(organizationId) {
          expect(organizationId).toBe(binding.organizationId);
          return launchProfile;
        },
      },
    });
  }
  const storage = {
    reference: {
      hostPath: work.hostPath,
      inode: work.inode,
      accountImage: {
        volumeUuid: work.accountImageReceipt.volumeUuid,
        inode: '123',
      },
    },
    legacyDevice: work.accountImageReceipt.legacyDevice,
  };
  await expect(
    verify(probeSha256)(reference, binding, signal(), storage),
  ).resolves.toMatchObject({ dshVersion: '0.3.0-rc.4' });
  for (const candidate of [
    verify(otherProbe),
    verify(probeSha256, { ...profile, readOnlyVolumes: [] }),
    verify(probeSha256, { ...profile, memoryMiB: 8192 }),
  ]) {
    await expect(
      candidate(reference, binding, signal(), storage),
    ).rejects.toBeInstanceOf(PersonVmAccountAttestationFailed);
  }
  await expect(
    verify(probeSha256)(reference, binding, signal(), {
      ...storage,
      reference: { ...storage.reference, inode: '100' },
    }),
  ).rejects.toBeInstanceOf(PersonVmAccountAttestationFailed);
});

it.each([4096, 8192])('retires industry at %i MiB', async (memoryMiB) => {
  const running = await fixture();
  const home = join(running.root, 'retiring-account');
  const artifactRoot = join(running.root, 'volumes');
  const industryRoot = join(running.root, 'removed-industry-media');
  await mkdir(home);
  const publish = async (
    root: string,
    artifactId: string,
    contents: string,
  ) => {
    const digest = sha(contents);
    const directory = join(root, artifactId, digest);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'volume.ext4'), contents, {
      mode: 0o444,
    });
    return digest;
  };
  const probeSha256 = await publish(
    artifactRoot,
    '.mount-probe',
    'approved probe',
  );
  const industry = {
    artifactId: 'materials-test-volume',
    role: 'data',
    kind: 'disk',
    format: 'raw',
    fsType: 'ext4',
    mode: 'ro',
    digest: await publish(
      industryRoot,
      'materials-test-volume',
      'fixture industry bytes',
    ),
    guestMount: industryVolumeGuestMount('data', 'materials-test-volume'),
  } as const;
  const profile: PersonVmLaunchProfile = {
    imageRef: image,
    imageDigest: image.slice(image.lastIndexOf('@') + 1),
    platform: 'linux/arm64',
    memoryMiB,
    readOnlyVolumes: [industry],
  };
  const binding = {
    vmId: randomUUID(),
    personId: randomUUID(),
    organizationId: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 1,
  };
  const receipt = { volumeUuid: randomUUID(), inode: '42' };
  const work = {
    hostPath: join(home, ACCOUNT_WORK_DISK_NAME),
    inode: '12',
    device: '5',
    accountImage: { device: '5', inode: receipt.inode },
    accountImageReceipt: receipt,
  };
  await readonlyArtifactReference(
    home,
    binding,
    running.c,
    true,
    signal(),
    running.c.sealedManifestSha256,
    undefined,
    undefined,
    undefined,
    {
      ...(await createReadonlyVolumeResolver(
        artifactRoot,
        probeSha256,
        industryRoot,
      )(profile, signal())),
      workDisk: work,
    },
  );
  const original = JSON.parse(
    await readFile(join(home, 'allrice-readonly-dsh.json'), 'utf8'),
  );
  await rm(industryRoot, { recursive: true });
  const base = { ...profile, readOnlyVolumes: [] };
  const verifierFor = (profile: PersonVmLaunchProfile) =>
    createRetainedGuestArtifactVerifier({
      image,
      directory: running.c,
      launch: { artifactRoot, probeSha256, resolveProfile: () => profile },
    });
  const verifier = verifierFor(base);
  const candidate = verifierFor({ ...base, memoryMiB: 4096 });
  const storage = {
    reference: {
      hostPath: work.hostPath,
      inode: work.inode,
      accountImage: receipt,
    },
  };
  await expect(
    verifier(original, binding, signal(), storage),
  ).rejects.toBeInstanceOf(PersonVmAccountAttestationFailed);
  await expect(
    verifier.verifyRetiringIndustry(original, binding, signal(), storage, [
      industry,
    ]),
  ).resolves.toBeDefined();
  const replacement = await candidate.prepareReplacement(
    original,
    binding,
    signal(),
    storage,
    'industry-disable',
  );
  expect(replacement).toMatchObject({
    version: 3,
    launch: { memoryMiB: 4096, readOnlyVolumes: [] },
  });
  await expect(
    candidate(replacement, binding, signal(), storage),
  ).resolves.toBeDefined();
  original.launch.readOnlyVolumes[0].hostPath = '/tampered/volume.ext4';
  await expect(
    verifier.verifyRetiringIndustry(original, binding, signal(), storage, [
      industry,
    ]),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
});

function inspection(c: ReadonlyDshDirectory) {
  const config = {
    mounts: [
      {
        type: 'Bind',
        host: c.hostDirectory,
        guest: c.guestDirectory,
        options: { readonly: true, noexec: false, nosuid: false, nodev: false },
        stat_virtualization: 'strict',
        host_permissions: 'private',
        follow_root_symlinks: false,
        quota_mib: null,
      },
    ],
  };
  return {
    name: 'allrice-test',
    status: 'Running',
    config,
    active_config: structuredClone(config),
    pending_changes: [] as unknown[],
  };
}

async function controlFixture(root: string) {
  const files = new Map(
    COMMAND_MEMORY_CONTROL_FILES.map((name) => [name, Buffer.from(name)]),
  );
  const sha256 = hashCommandMemoryControlFiles(files);
  const controls = {
    sha256,
    hostDirectory: join(root, sha256),
    guestDirectory: `/opt/allrice/command-memory/${sha256}`,
  };
  await mkdir(controls.hostDirectory, { mode: 0o700 });
  for (const name of COMMAND_MEMORY_CONTROL_FILES) {
    const path = join(controls.hostDirectory, name);
    await writeFile(path, files.get(name)!);
    await chmod(path, name === 'launch-dsh.sh' ? 0o555 : 0o444);
  }
  return controls;
}

it('rejects a non-regular control artifact with no writer waiting on the pipe', async () => {
  const { root } = await fixture();
  const controls = await controlFixture(root);
  const guard = join(controls.hostDirectory, 'bash-env.sh');
  await rm(guard);
  execFileSync('/usr/bin/mkfifo', [guard]);
  await chmod(guard, 0o444);
  await expect(
    verifyReadonlyCommandMemoryDirectory(controls, signal()),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
});

it('requires the independently sealed control bytes and an exact active read-only mount beside DSH', async () => {
  const f = await fixture();
  const controls = await controlFixture(f.root);
  await expect(
    verifyReadonlyCommandMemoryDirectory(controls, signal()),
  ).resolves.toBeUndefined();
  const snapshot = inspection(f.c);
  for (const settings of [snapshot.config, snapshot.active_config])
    settings.mounts.push({
      ...settings.mounts[0]!,
      host: controls.hostDirectory,
      guest: controls.guestDirectory,
    });
  expect(() =>
    assertReadonlyArtifactInspection(
      snapshot,
      snapshot.name,
      f.c,
      true,
      controls,
    ),
  ).not.toThrow();
  expect(() =>
    assertReadonlyArtifactInspection(snapshot, snapshot.name, f.c, true),
  ).toThrow('PROVIDER_FAILED');
  snapshot.active_config.mounts[1]!.options = {
    ...snapshot.active_config.mounts[1]!.options,
    readonly: false,
  };
  expect(() =>
    assertReadonlyArtifactInspection(
      snapshot,
      snapshot.name,
      f.c,
      true,
      controls,
    ),
  ).toThrow('PROVIDER_FAILED');
  const guard = join(controls.hostDirectory, 'bash-env.sh');
  await chmod(guard, 0o600);
  await writeFile(guard, 'changed');
  await chmod(guard, 0o444);
  await expect(
    verifyReadonlyCommandMemoryDirectory(controls, signal()),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
});

it('trusted release pins sealed bytes and tree version; config is frozen and all16 links stay public', async () => {
  const { c } = await fixture(),
    config = checkedReadonlyDshDirectory(c);
  await expect(
    verifyReadonlyDshDirectory(config, image, signal()),
  ).resolves.toEqual({
    descriptorSha256: c.sealedManifestSha256,
    dshVersion: '0.3.0-rc.4',
  });
  expect(Object.isFrozen(config)).toBe(true);
  c.hostDirectory = '/different';
  expect(config.hostDirectory).not.toBe(c.hostDirectory);
  for (const name of bins)
    expect(
      await readlink(join(config.hostDirectory, 'node_modules/.bin', name)),
    ).toBe('../code.js');
});
it('runtime hashes only sealed manifest; trusted published payload and original member list are not rescanned', async () => {
  const f = await fixture();
  // Deliberate host-only fixture mutation establishes the scope: guest readonly is a separate native enforcement test.
  await chmod(join(f.c.hostDirectory, 'node_modules/code.js'), 0o000);
  await chmod(join(dirname(f.c.hostDirectory), 'manifest.json'), 0o000);
  await expect(
    verifyReadonlyDshDirectory(f.c, image, signal()),
  ).resolves.toEqual({
    descriptorSha256: f.c.sealedManifestSha256,
    dshVersion: '0.3.0-rc.4',
  });
});
it('separates a verified manifest mismatch from a failed read', async () => {
  const { c } = await fixture();
  await expect(
    verifyReadonlyDshDirectory(
      { ...c, sealedManifestSha256: sha('different manifest') },
      image,
      signal(),
    ),
  ).rejects.toBeInstanceOf(PersonVmAccountAttestationFailed);
  await chmod(dirname(c.descriptorPath), 0o700);
  await rm(c.descriptorPath);
  await expect(
    verifyReadonlyDshDirectory(c, image, signal()),
  ).rejects.toSatisfy(
    (error: unknown) =>
      error instanceof PersonVmError &&
      !(error instanceof PersonVmAccountAttestationFailed),
  );
});
it('accepts only the sealed, exclusively occupied read-only sandbox directory and pinned executable', async () => {
  const f = await fixture();
  const hostBin = join(f.c.hostDirectory, 'sandbox-bin');
  const bwrap = join(hostBin, 'bwrap');
  const bytes = 'synthetic verified runner';
  await chmod(f.c.hostDirectory, 0o700);
  await mkdir(hostBin, { mode: 0o700 });
  await writeFile(bwrap, bytes, { mode: 0o555 });
  await chmod(hostBin, 0o555);
  await chmod(f.c.hostDirectory, 0o555);
  const sandboxBackend = {
    kind: 'bubblewrap',
    path: 'sandbox-bin/bwrap',
    mode: 0o555,
    architecture: 'arm64',
    packageVersion: '0.8.0-2+deb12u1',
    packageSha256:
      'd044ba1d7961d835669035fcd1e11121f1dc960a1a2e1c6489a93ea44e083557',
    sha256: sha(bytes),
  };

  await f.changeSeal({ sandboxBackend }, true);
  await expect(
    verifyReadonlyDshDirectory(f.c, image, signal()),
  ).resolves.toEqual({
    descriptorSha256: f.c.sealedManifestSha256,
    sandboxSha256: sandboxBackend.sha256,
    dshVersion: '0.3.0-rc.4',
  });
  await f.changeSeal(
    { sandboxBackend: { ...sandboxBackend, path: 'node_modules/bwrap' } },
    true,
  );
  await expect(
    verifyReadonlyDshDirectory(f.c, image, signal()),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  await f.changeSeal({ sandboxBackend }, true);
  await chmod(bwrap, 0o444);
  await expect(
    verifyReadonlyDshDirectory(f.c, image, signal()),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  await chmod(bwrap, 0o755);
  await writeFile(bwrap, 'modified fixture bytes');
  await chmod(bwrap, 0o555);
  await expect(
    verifyReadonlyDshDirectory(f.c, image, signal()),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  await chmod(bwrap, 0o755);
  await writeFile(bwrap, bytes);
  await chmod(bwrap, 0o555);
  await chmod(hostBin, 0o755);
  await writeFile(join(hostBin, 'node'), 'unexpected executable', {
    mode: 0o555,
  });
  await chmod(hostBin, 0o555);
  await expect(
    verifyReadonlyDshDirectory(f.c, image, signal()),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
});
it('sealed-byte hash and tree hash have independent trusted expectations; version drift cannot self-authorize', async () => {
  for (const mutate of [
    async (f: Awaited<ReturnType<typeof fixture>>) => {
      await f.changeSeal({ nodeVersion: 'wrong' });
    },
    async (f: Awaited<ReturnType<typeof fixture>>) => {
      f.c.sealedManifestSha256 = 'a'.repeat(64);
    },
    async (f: Awaited<ReturnType<typeof fixture>>) => {
      f.c.treeSha256 = 'b'.repeat(64);
    },
    async (f: Awaited<ReturnType<typeof fixture>>) => {
      await f.changeSeal({ treeSha256: 'c'.repeat(64) }, true);
    },
    async (f: Awaited<ReturnType<typeof fixture>>) => {
      f.c.manifestSha256 = 'd'.repeat(64);
    },
    async (f: Awaited<ReturnType<typeof fixture>>) => {
      await f.changeSeal({ guestDirectory: '/other-version' }, true);
    },
    async (f: Awaited<ReturnType<typeof fixture>>) => {
      await f.changeSeal({ nodeVersion: 'wrong' }, true);
    },
  ]) {
    const f = await fixture();
    await mutate(f);
    await expect(
      verifyReadonlyDshDirectory(f.c, image, signal()),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  }
});
it('code root/direct parent modes, expected paths, missing manifest and aborted reads fail closed', async () => {
  for (const mutate of [
    async (f: Awaited<ReturnType<typeof fixture>>) => {
      await chmod(f.c.hostDirectory, 0o775);
    },
    async (f: Awaited<ReturnType<typeof fixture>>) => {
      await chmod(dirname(f.c.hostDirectory), 0o775);
    },
    async (f: Awaited<ReturnType<typeof fixture>>) => {
      await chmod(f.c.descriptorPath, 0o644);
    },
    async (f: Awaited<ReturnType<typeof fixture>>) => {
      await chmod(dirname(f.c.hostDirectory), 0o755);
      await rm(f.c.descriptorPath);
    },
  ]) {
    const f = await fixture();
    await mutate(f);
    await expect(
      verifyReadonlyDshDirectory(f.c, image, signal()),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  }
  const f = await fixture(),
    aliasParent = join(f.root, 'aliases');
  await mkdir(aliasParent);
  const alias = join(aliasParent, f.c.artifactSha256);
  await symlink(dirname(f.c.hostDirectory), alias);
  const linked = {
    ...f.c,
    hostDirectory: join(alias, 'public'),
    descriptorPath: join(alias, 'descriptor.json'),
  };
  expect(() => checkedReadonlyDshDirectory(linked)).not.toThrow();
  await expect(
    verifyReadonlyDshDirectory(linked, image, signal()),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  await expect(
    verifyReadonlyDshDirectory(f.c, 'other-image', signal()),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  const controller = new AbortController();
  controller.abort();
  await expect(
    verifyReadonlyDshDirectory(f.c, image, controller.signal),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
});
it('per-VM0600 derived receipt is create-only, exact, and does not confuse epoch with persisted code', async () => {
  const f = await fixture(),
    home = join(f.root, 'encrypted-msb-home');
  await mkdir(home, { mode: 0o700 });
  const descriptorSha256 = sha(await readFile(f.c.descriptorPath, 'utf8'));
  const binding = {
    vmId: randomUUID(),
    personId: randomUUID(),
    organizationId: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 1,
  };
  await expect(
    readonlyArtifactReference(
      home,
      binding,
      f.c,
      false,
      signal(),
      descriptorSha256,
    ),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  await readonlyArtifactReference(
    home,
    binding,
    f.c,
    true,
    signal(),
    descriptorSha256,
  );
  const path = join(home, 'allrice-readonly-dsh.json');
  expect((await lstat(path)).mode & 0o777).toBe(0o600);
  await readonlyArtifactReference(
    home,
    { ...binding, instanceId: randomUUID(), leaseEpoch: 2 },
    f.c,
    false,
    signal(),
    descriptorSha256,
  );
  await expect(
    readonlyArtifactReference(
      home,
      { ...binding, personId: randomUUID() },
      f.c,
      true,
      signal(),
      descriptorSha256,
    ),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  await expect(
    readonlyArtifactReference(
      home,
      binding,
      f.c,
      false,
      signal(),
      'a'.repeat(64),
    ),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  expect(JSON.parse(await readFile(path, 'utf8')).personId).toBe(
    binding.personId,
  );
  await writeFile(path, '{');
  await expect(
    readonlyArtifactReference(
      home,
      binding,
      f.c,
      false,
      signal(),
      descriptorSha256,
    ),
  ).rejects.toBeInstanceOf(PersonVmAccountAttestationFailed);
});
it('real public inspect desired/active readonly fields are all required; no legacy/extra/pending fallback', async () => {
  const { c } = await fixture();
  expect(() =>
    assertReadonlyArtifactInspection(inspection(c), 'allrice-test', c, true),
  ).not.toThrow();
  for (const modify of [
    (v: ReturnType<typeof inspection>) => {
      v.name = 'wrong-vm';
    },
    (v: ReturnType<typeof inspection>) => {
      v.status = 'Stopped';
    },
    (v: ReturnType<typeof inspection>) => {
      v.active_config.mounts = [];
    },
    (v: ReturnType<typeof inspection>) => {
      v.pending_changes.push({ field: 'unrelated' });
    },
    (v: ReturnType<typeof inspection>) => {
      v.config.mounts.push(structuredClone(v.config.mounts[0]!));
    },
    ...[
      'host',
      'guest',
      'type',
      'stat_virtualization',
      'host_permissions',
      'follow_root_symlinks',
      'quota_mib',
    ].map((field) => (v: ReturnType<typeof inspection>) => {
      Object.assign(v.config.mounts[0]!, { [field]: 'wrong' });
    }),
    ...['readonly', 'noexec', 'nosuid', 'nodev'].map(
      (field) => (v: ReturnType<typeof inspection>) => {
        Object.assign(v.active_config.mounts[0]!.options, {
          [field]: field !== 'readonly',
        });
      },
    ),
    (v: ReturnType<typeof inspection>) => {
      Object.assign(v.config.mounts[0]!, { readonly: true });
    },
    (v: ReturnType<typeof inspection>) => {
      Object.assign(v.config.mounts[0]!.options, { override_uid: 0 });
    },
  ]) {
    const v = inspection(c);
    modify(v);
    expect(() =>
      assertReadonlyArtifactInspection(v, 'allrice-test', c, true),
    ).toThrow('PROVIDER_FAILED');
  }
  const stopped = { ...inspection(c), status: 'Stopped', active_config: null };
  expect(() =>
    assertReadonlyArtifactInspection(stopped, 'allrice-test', c, false),
  ).not.toThrow();
  expect(() =>
    assertReadonlyArtifactInspection(
      { ...stopped, active_config: undefined },
      'allrice-test',
      c,
      false,
    ),
  ).toThrow('PROVIDER_FAILED');
});

async function diskFixture(root: string, c: ReadonlyDshDirectory) {
  const content = 'test-only disk image bytes';
  const diskSha256 = sha(content);
  const generation = join(root, diskSha256);
  const diskPath = join(generation, 'runtime.ext4');
  const candidatePath = join(generation, 'candidate.json');
  await mkdir(generation, { mode: 0o700 });
  await writeFile(diskPath, content, { mode: 0o444 });
  const loader = {
    interpreter: '/lib/ld-linux-aarch64.so.1',
    needed: ['libc.so.6'],
  };
  const receipt = {
    schemaVersion: 1,
    platform: 'linux/arm64',
    source: {
      baseImage: image,
      nodeVersion: '24.22.3',
      dshVersion: '0.3.0-rc.4',
      artifactSha256: c.artifactSha256,
      manifestSha256: c.manifestSha256,
      treeSha256: c.treeSha256,
      descriptorSha256: c.sealedManifestSha256,
      bubblewrapVersion: '0.8.0-2+deb12u1',
      bubblewrapDebSha256:
        'd044ba1d7961d835669035fcd1e11121f1dc960a1a2e1c6489a93ea44e083557',
      bubblewrapElfSha256: sha('sealed bwrap'),
      cli: 'node_modules/@deepseek-ai/dsh/lib/bin.js',
      lock: 'package-lock.json',
    },
    cliSha256: sha('sealed cli'),
    lockSha256: sha('sealed lock'),
    guestDirectory: c.guestDirectory,
    disk: {
      sha256: diskSha256,
      bytes: Buffer.byteLength(content),
      format: 'raw/ext4',
      e2fsprogs: '1.47.4',
    },
    abi: { 'sandbox-bin/bwrap': loader, 'usr/local/bin/node': loader },
  };
  const contents = JSON.stringify(receipt);
  await writeFile(candidatePath, contents, { mode: 0o444 });
  const disk = checkedReadonlyDshRuntimeDisk({
    diskPath,
    diskSha256,
    candidatePath,
    candidateSha256: sha(contents),
    provision: 'disk',
  });
  return { disk, content, receipt };
}

it('verifies a configured candidate runtime disk before keeping a directory-based VM on its original transport', async () => {
  const old = await fixture('original directory');
  const next = await fixture('candidate directory');
  const { disk } = await diskFixture(next.root, next.c);
  const scope = {
    vmId: randomUUID(),
    personId: randomUUID(),
    organizationId: randomUUID(),
  };
  const saved = {
    version: 2,
    vmId: scope.vmId,
    personId: scope.personId,
    ...old.c,
    descriptorSha256: old.c.sealedManifestSha256,
  };
  const candidate = createRetainedGuestArtifactVerifier({
    directory: next.c,
    disk,
    image,
  });
  const ref = await candidate.prepareReplacement(saved, scope, signal());
  expect(ref).toMatchObject({ artifactSha256: next.c.artifactSha256 });
  expect(ref).not.toHaveProperty('runtimeDiskSha256');
  await candidate(ref, scope, signal());
  await chmod(disk.diskPath, 0o600);
  await writeFile(disk.diskPath, 'forged candidate extent');
  await chmod(disk.diskPath, 0o444);
  await expect(
    candidate.prepareReplacement(saved, scope, signal()),
  ).rejects.toBeInstanceOf(PersonVmAccountAttestationFailed);
});

it('validates the exact disk receipt, OCI base and bytes, and detects changes after a cache hit', async () => {
  const f = await fixture();
  const { disk, content, receipt } = await diskFixture(f.root, f.c);
  const verify = createReadonlyDshDiskVerifier();
  const check = () => verify(disk, f.c, image, signal());
  await expect(check()).resolves.toEqual({
    descriptorSha256: f.c.sealedManifestSha256,
    dshVersion: '0.3.0-rc.4',
    sandboxSha256: receipt.source.bubblewrapElfSha256,
    cliSha256: receipt.cliSha256,
  });
  await expect(check()).resolves.toMatchObject({
    cliSha256: receipt.cliSha256,
  });
  await expect(
    verify(disk, f.c, image.replace('docker.io', 'example.test'), signal()),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  await expect(
    verify(
      { ...disk, candidateSha256: sha('unapproved') },
      f.c,
      image,
      signal(),
    ),
  ).rejects.toBeInstanceOf(PersonVmAccountAttestationFailed);
  await chmod(disk.diskPath, 0o600);
  await writeFile(disk.diskPath, content.replace('test', 'fake'));
  await chmod(disk.diskPath, 0o444);
  await expect(check()).rejects.toBeInstanceOf(
    PersonVmAccountAttestationFailed,
  );
  await rm(disk.diskPath);
  await expect(check()).rejects.toSatisfy(
    (error: unknown) =>
      error instanceof PersonVmError &&
      !(error instanceof PersonVmAccountAttestationFailed),
  );
});

it('pins the existing VM mode and command-memory mount across provisioning changes', async () => {
  const f = await fixture();
  const controls = await controlFixture(f.root);
  const { disk } = await diskFixture(f.root, f.c);
  const oldHome = join(f.root, 'old');
  const newHome = join(f.root, 'new');
  await mkdir(oldHome, { mode: 0o700 });
  await mkdir(newHome, { mode: 0o700 });
  const binding = {
    vmId: randomUUID(),
    personId: randomUUID(),
    organizationId: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 1,
  };
  const storeRef = (home: string, selected?: ReadonlyDshRuntimeDisk) =>
    readonlyArtifactReference(
      home,
      binding,
      f.c,
      true,
      signal(),
      f.c.sealedManifestSha256,
      controls,
      selected,
    );
  await storeRef(oldHome);
  await expect(
    selectedReadonlyRuntimeDisk(oldHome, disk, false, signal()),
  ).resolves.toBeUndefined();
  await expect(
    selectedReadonlyRuntimeDisk(newHome, disk, true, signal()),
  ).resolves.toBe(disk);
  await storeRef(newHome, disk);
  const reverted = { ...disk, provision: 'directory' as const };
  await expect(
    selectedReadonlyRuntimeDisk(newHome, reverted, false, signal()),
  ).resolves.toBe(reverted);
  await expect(storeRef(newHome, reverted)).resolves.toBeUndefined();
  await expect(storeRef(newHome)).rejects.toMatchObject({
    code: 'PROVIDER_FAILED',
  });
  await expect(
    readonlyArtifactReference(
      newHome,
      { ...binding, personId: randomUUID() },
      f.c,
      false,
      signal(),
      f.c.sealedManifestSha256,
      controls,
      disk,
    ),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });

  const snapshot = inspection(f.c);
  const mounts = [
    {
      type: 'DiskImage',
      format: 'Raw',
      fstype: 'ext4',
      host: disk.diskPath,
      guest: f.c.guestDirectory,
      options: { readonly: true, noexec: false, nosuid: false, nodev: false },
    },
    {
      ...snapshot.config.mounts[0],
      host: controls.hostDirectory,
      guest: controls.guestDirectory,
    },
  ];
  const result = {
    ...snapshot,
    config: { mounts },
    active_config: { mounts: structuredClone(mounts) },
  };
  const assert = () =>
    assertReadonlyArtifactInspection(
      result,
      result.name,
      f.c,
      true,
      controls,
      disk,
    );
  expect(assert).not.toThrow();
  result.active_config.mounts[0]!.options!.readonly = false;
  expect(assert).toThrow('PROVIDER_FAILED');
  result.active_config.mounts[0]!.options!.readonly = true;
  result.active_config.mounts.push(mounts[0]!);
  expect(assert).toThrow('PROVIDER_FAILED');
});

it.each([false, true])(
  'attests the relocated Account release and runtime transport (disk=%s)',
  async (useDisk) => {
    const before = await fixture('shared release content');
    const after = await fixture('shared release content');
    const scope = {
      vmId: randomUUID(),
      personId: randomUUID(),
      organizationId: randomUUID(),
    };
    const profile: PersonVmLaunchProfile = {
      imageRef: image,
      imageDigest: image.slice(image.lastIndexOf('@') + 1),
      platform: 'linux/arm64',
      memoryMiB: 2048,
      readOnlyVolumes: [],
    };
    const probe = 'relocatable mount probe';
    const probeSha256 = sha(probe);
    async function layout(site: typeof before) {
      const artifactRoot = join(site.root, 'volumes');
      const mountDirectory = join(artifactRoot, '.mount-probe', probeSha256);
      await mkdir(mountDirectory, { recursive: true });
      await writeFile(join(mountDirectory, 'volume.ext4'), probe, {
        mode: 0o444,
      });
      const disk = useDisk
        ? (await diskFixture(site.root, site.c)).disk
        : undefined;
      const descriptor = JSON.parse(
        await readFile(site.c.descriptorPath, 'utf8'),
      );
      delete descriptor.hostDirectory;
      delete descriptor.descriptorPath;
      const layout = {
        diskRoot: join(site.root, 'accounts'),
        descriptorPath: site.c.descriptorPath,
        dshDirectory: site.c.hostDirectory,
        controlsHost: join(site.root, 'controls'),
        artifactRoot,
        industryRoot: artifactRoot,
        artifactProof: {
          descriptorSha256: site.c.sealedManifestSha256,
          descriptorContent: sha(JSON.stringify(descriptor)),
          ...(disk && {
            candidateSha256: disk.candidateSha256,
            candidateContent: sha('same candidate ABI'),
          }),
        },
        runtimeDisk: disk,
      };
      const work = {
        hostPath: join(
          layout.diskRoot,
          'mounts',
          scope.vmId,
          ACCOUNT_WORK_DISK_NAME,
        ),
        inode: '42',
        accountImage: { volumeUuid: randomUUID(), inode: '84' },
      };
      const verify = createRetainedGuestArtifactVerifier({
        directory: site.c,
        image,
        disk,
        launch: { artifactRoot, probeSha256, resolveProfile: () => profile },
      });
      return { layout, work, verify, disk };
    }
    const source = await layout(before);
    const target = await layout(after);
    const original = {
      version: 3,
      ...scope,
      ...before.c,
      descriptorSha256: before.c.sealedManifestSha256,
      ...(source.disk && {
        runtimeDiskPath: source.disk.diskPath,
        runtimeDiskSha256: source.disk.diskSha256,
        runtimeCandidatePath: source.disk.candidatePath,
        runtimeCandidateSha256: source.disk.candidateSha256,
      }),
      launch: {
        ...profile,
        mountProbe: {
          hostPath: join(
            source.layout.artifactRoot,
            '.mount-probe',
            probeSha256,
            'volume.ext4',
          ),
          sha256: probeSha256,
        },
        workDisk: source.work,
      },
    };
    await expect(
      source.verify(original, scope, signal(), { reference: source.work }),
    ).resolves.toMatchObject({
      descriptorSha256: before.c.sealedManifestSha256,
    });
    const next = rebindRestoredReadonlyReference(original, {
      original: source.work,
      restored: target.work,
      layouts: { original: source.layout, restored: target.layout },
    });
    await expect(
      target.verify(next, scope, signal(), { reference: target.work }),
    ).resolves.toMatchObject({
      descriptorSha256: after.c.sealedManifestSha256,
    });
    expect(() =>
      rebindRestoredReadonlyReference(original, {
        original: source.work,
        restored: target.work,
        layouts: {
          original: source.layout,
          restored: {
            ...target.layout,
            artifactProof: {
              ...target.layout.artifactProof,
              descriptorContent: sha('different content'),
            },
          },
        },
      }),
    ).toThrow();
  },
);
