import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  open,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  accountVolumeManifest,
  accountVolumeManifestName,
  prepareAccountLaunch,
} from './prepare-account-launch.mjs';

const MiB = 1024 ** 2;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function zeroDigest(lengthMiB) {
  const hash = createHash('sha256');
  const block = Buffer.alloc(MiB);
  for (let i = 0; i < lengthMiB; i += 1) hash.update(block);
  return hash.digest('hex');
}

let tmp;
let probeSha256;
let workSha256;
beforeAll(async () => {
  tmp = await mkdtemp(join(await realpath(tmpdir()), 'account-volumes-test-'));
  probeSha256 = zeroDigest(16);
  workSha256 = zeroDigest(512);
});
afterAll(async () => {
  if (tmp) await rm(tmp, { recursive: true });
});

async function image(path, lengthMiB) {
  const fd = await open(path, 'wx', 0o600);
  try {
    await fd.truncate(lengthMiB * MiB);
    await fd.chmod(0o444);
  } finally {
    await fd.close();
  }
}

async function fixture(change = {}) {
  const root = await mkdtemp(join(tmp, 'release-'));
  const probeDir = join(root, '.mount-probe', probeSha256);
  const probePath = join(probeDir, 'volume.ext4');
  const workPath = join(root, 'empty-work.ext4');
  const manifestPath = join(root, accountVolumeManifestName);
  await mkdir(probeDir, { recursive: true, mode: 0o700 });
  const manifest =
    JSON.stringify({
      ...accountVolumeManifest(512, probeSha256, workSha256),
      ...change,
    }) + '\n';
  await Promise.all([
    image(probePath, 16),
    image(workPath, 512),
    writeFile(manifestPath, manifest, { mode: 0o444 }),
  ]);
  await chmod(manifestPath, 0o444);
  return { root, workPath, probePath, sha: sha256(manifest) };
}

describe('prepare persisted account volume release for sealing', () => {
  it('makes the fragment use paths in the operator’s store', async () => {
    const f = await fixture();
    expect(await prepareAccountLaunch(f.root, f.sha)).toEqual({
      artifactRoot: f.root,
      probeSha256,
      workTemplate: { path: f.workPath, sha256: workSha256 },
    });
  });

  it('rejects a different receipt digest and an unknown platform', async () => {
    const f = await fixture({ platform: 'linux/amd64' });
    await expect(prepareAccountLaunch(f.root, '0'.repeat(64))).rejects.toThrow(
      'digest or identity mismatch',
    );
    await expect(prepareAccountLaunch(f.root, f.sha)).rejects.toThrow(
      'Invalid account volume release manifest',
    );
  });

  it('recognizes 10 GiB work volumes and still requires the exact image length', async () => {
    const f = await fixture({ workMiB: 10 * 1024 });
    await expect(prepareAccountLaunch(f.root, f.sha)).rejects.toThrow(
      'Invalid account volume artifact file',
    );
  });

  it('rejects a work-volume manifest over 10 GiB', async () => {
    const f = await fixture({ workMiB: 10 * 1024 + 1 });
    await expect(prepareAccountLaunch(f.root, f.sha)).rejects.toThrow(
      'Invalid account volume release manifest',
    );
  });

  it('rejects changed probe bytes even when their length and mode are unchanged', async () => {
    const f = await fixture();
    await chmod(f.probePath, 0o644);
    const fd = await open(f.probePath, 'r+');
    try {
      await fd.write(Buffer.from('x'), 0, 1, 8096);
    } finally {
      await fd.close();
    }
    await chmod(f.probePath, 0o444);
    await expect(prepareAccountLaunch(f.root, f.sha)).rejects.toThrow(
      'digest or identity mismatch',
    );
  });

  it('rejects a writable work image and a hardlinked work image', async () => {
    const f = await fixture();
    await chmod(f.workPath, 0o644);
    await expect(prepareAccountLaunch(f.root, f.sha)).rejects.toThrow(
      'Invalid account volume artifact file',
    );
    await chmod(f.workPath, 0o444);
    await link(f.workPath, join(f.root, 'alias.ext4'));
    await expect(prepareAccountLaunch(f.root, f.sha)).rejects.toThrow(
      'Invalid account volume artifact file',
    );
  });

  it('rejects symlinked artifact roots', async () => {
    const f = await fixture();
    const alias = f.root + '-alias';
    await symlink(f.root, alias, 'dir');
    await expect(prepareAccountLaunch(alias, f.sha)).rejects.toThrow(
      'Unsafe account volume directory',
    );
  });
});
