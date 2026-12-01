import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const hash = /^[0-9a-f]{64}$/;
const MiB = 1024 ** 2;
export const accountVolumeManifestName = 'account-volumes.json';
export const minimumAccountWorkVolumeMiB = 512;
export const maximumAccountWorkVolumeMiB = 10 * 1024;

export function accountVolumeManifest(workMiB, probeSha256, workSha256) {
  return {
    version: 1,
    platform: 'linux/arm64',
    workMiB,
    probeSha256,
    workSha256,
  };
}

export function checkAccountArtifactRoot(root) {
  if (
    !isAbsolute(root) ||
    resolve(root) !== root ||
    root === '/' ||
    /[:,\s]/.test(root) ||
    root.includes('\0')
  )
    throw Error('Invalid account volume artifact root');
}

async function checkedDirectory(path) {
  const stat = await lstat(path);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid() ||
    (stat.mode & 0o022) !== 0 ||
    (await realpath(path)) !== path
  )
    throw Error('Unsafe account volume directory');
}

function sameVersion(a, b) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.uid === b.uid &&
    a.nlink === b.nlink &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

async function verifiedFile(path, sha256, expectedLength) {
  const fd = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await fd.stat({ bigint: true });
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      before.uid !== BigInt(process.getuid()) ||
      (before.mode & 0o7777n) !== 0o444n ||
      (expectedLength === undefined
        ? before.size === 0n || before.size > 4096n
        : before.size !== BigInt(expectedLength))
    )
      throw Error('Invalid account volume artifact file');
    const checksum = createHash('sha256');
    let bytes;
    if (expectedLength === undefined) {
      bytes = await fd.readFile();
      checksum.update(bytes);
    } else {
      for await (const chunk of fd.createReadStream({ autoClose: false }))
        checksum.update(chunk);
    }
    if (
      checksum.digest('hex') !== sha256 ||
      !sameVersion(before, await fd.stat({ bigint: true })) ||
      !sameVersion(before, await lstat(path, { bigint: true })) ||
      (await realpath(path)) !== path
    )
      throw Error('Account volume artifact digest or identity mismatch');
    return bytes;
  } finally {
    await fd.close();
  }
}

/** Rebase the portable release receipt onto the Worker operator's local store.
 * The expected manifest digest must come from the trusted release receipt. */
export async function prepareAccountLaunch(artifactRoot, expectedSha256) {
  checkAccountArtifactRoot(artifactRoot);
  if (typeof expectedSha256 !== 'string' || !hash.test(expectedSha256))
    throw Error('Expected a pinned account volume manifest SHA-256');
  await checkedDirectory(artifactRoot);
  const bytes = await verifiedFile(
    join(artifactRoot, accountVolumeManifestName),
    expectedSha256,
  );
  const manifest = JSON.parse(bytes.toString('utf8'));
  if (
    manifest?.version !== 1 ||
    manifest.platform !== 'linux/arm64' ||
    Object.keys(manifest).length !== 5 ||
    !Number.isSafeInteger(manifest.workMiB) ||
    manifest.workMiB < minimumAccountWorkVolumeMiB ||
    manifest.workMiB > maximumAccountWorkVolumeMiB ||
    typeof manifest.probeSha256 !== 'string' ||
    !hash.test(manifest.probeSha256) ||
    typeof manifest.workSha256 !== 'string' ||
    !hash.test(manifest.workSha256)
  )
    throw Error('Invalid account volume release manifest');
  const { probeSha256, workSha256, workMiB } = manifest;
  const probes = join(artifactRoot, '.mount-probe');
  const probe = join(probes, probeSha256);
  await checkedDirectory(probes);
  await checkedDirectory(probe);
  const workPath = join(artifactRoot, 'empty-work.ext4');
  await verifiedFile(join(probe, 'volume.ext4'), probeSha256, 16 * MiB);
  await verifiedFile(workPath, workSha256, workMiB * MiB);
  return {
    artifactRoot,
    probeSha256,
    workTemplate: { path: workPath, sha256: workSha256 },
  };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  if (process.argv.length !== 4)
    throw Error(
      'Usage: node prepare-account-launch.mjs ABSOLUTE_ARTIFACT_ROOT MANIFEST_SHA256',
    );
  const fragment = await prepareAccountLaunch(process.argv[2], process.argv[3]);
  process.stdout.write(JSON.stringify(fragment) + '\n');
}
