// Build the writable account template and the read-only A7 mount control
// image in the trusted Linux/arm64 release builder.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  accountVolumeManifest,
  accountVolumeManifestName,
  checkAccountArtifactRoot,
  maximumAccountWorkVolumeMiB,
  minimumAccountWorkVolumeMiB,
} from './prepare-account-launch.mjs';

const MiB = 1024 ** 2;
const source = fileURLToPath(
  new URL(
    '../../packages/person-vm/native/readonly-mount-probe.c',
    import.meta.url,
  ),
);

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function buildAccountVolumes(output, workMiB) {
  if (
    process.platform !== 'linux' ||
    process.arch !== 'arm64' ||
    !Number.isSafeInteger(workMiB) ||
    workMiB < minimumAccountWorkVolumeMiB ||
    workMiB > maximumAccountWorkVolumeMiB
  )
    throw Error(
      `Account volume artifacts require Linux/arm64 and ${minimumAccountWorkVolumeMiB}–${maximumAccountWorkVolumeMiB} MiB`,
    );
  const root = resolve(output);
  checkAccountArtifactRoot(root);
  if (realpathSync(dirname(root)) !== dirname(root))
    throw Error(
      'Account volume publication needs a canonical parent directory',
    );
  const scratch = mkdtempSync(join(dirname(root), '.account-volumes-'));
  try {
    const conf = join(scratch, 'mke2fs.conf');
    writeFileSync(
      conf,
      '[defaults]\nbase_features = sparse_super,large_file,filetype,ext_attr,dir_index\n[fs_types]\next4 = {\nfeatures = has_journal,extent,flex_bg,uninit_bg,dir_nlink,extra_isize\n}\n',
      { mode: 0o600 },
    );
    const env = { PATH: process.env.PATH, LC_ALL: 'C', MKE2FS_CONFIG: conf };
    const run = (executable, args) =>
      execFileSync(executable, args, {
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'inherit'],
      });
    const probeContents = join(scratch, 'probe');
    mkdirSync(probeContents, { mode: 0o700 });
    const probe = join(probeContents, 'mount-proof');
    run('cc', [
      '-O2',
      '-static',
      '-Wall',
      '-Wextra',
      '-Werror',
      '-o',
      probe,
      source,
    ]);
    chmodSync(probe, 0o555);
    const stage = join(scratch, 'publish');
    mkdirSync(stage, { mode: 0o700 });
    const probeImage = join(scratch, 'probe.ext4');
    const work = join(stage, 'empty-work.ext4');
    for (const [path, size, label, perms, contents] of [
      [probeImage, 16 * MiB, 'allrice-probe', '0555', probeContents],
      [work, workMiB * MiB, 'allrice-account', '0755'],
    ]) {
      run('mke2fs', [
        '-q',
        '-F',
        '-t',
        'ext4',
        '-b',
        '4096',
        '-m',
        '0',
        '-L',
        label,
        '-E',
        'root_owner=0:0,lazy_itable_init=0',
        ...(contents ? ['-d', contents] : []),
        path,
        String(size / 4096),
      ]);
      // The guest release builder's e2fsprogs predates mke2fs root_perms.
      // debugfs commands can fail without a nonzero exit, so read it back.
      run('debugfs', ['-w', '-R', `set_inode_field / mode 004${perms}`, path]);
      const inode = run('debugfs', ['-R', 'stat /', path]);
      if (
        !inode
          .split('\n')
          .some(
            (line) =>
              line.startsWith('Inode: 2 ') &&
              line.includes('Type: directory') &&
              line.includes('Mode:  ' + perms),
          ) ||
        !/^User:\s+0\s+Group:\s+0\b/m.test(inode)
      )
        throw Error('Account volume root inode verification failed');
      run('e2fsck', ['-f', '-n', path]);
      chmodSync(path, 0o444);
    }
    const [probeSha256, workSha256] = await Promise.all([
      sha256(probeImage),
      sha256(work),
    ]);
    const probeDirectory = join(stage, '.mount-probe', probeSha256);
    mkdirSync(probeDirectory, { recursive: true, mode: 0o700 });
    renameSync(probeImage, join(probeDirectory, 'volume.ext4'));
    const manifest =
      JSON.stringify(accountVolumeManifest(workMiB, probeSha256, workSha256)) +
      '\n';
    const manifestPath = join(stage, accountVolumeManifestName);
    writeFileSync(manifestPath, manifest, { mode: 0o444 });
    chmodSync(manifestPath, 0o444);
    // Reserve the name exclusively and replace only our own empty directory.
    // Both images and their manifest become visible in one rename.
    mkdirSync(root, { mode: 0o700 });
    try {
      renameSync(stage, root);
    } catch (error) {
      rmdirSync(root);
      throw error;
    }
    return {
      artifactRoot: root,
      probeSha256,
      workTemplate: { path: join(root, 'empty-work.ext4'), sha256: workSha256 },
      manifestSha256: createHash('sha256').update(manifest).digest('hex'),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  if (process.argv.length !== 4)
    throw Error(
      'Usage: node build-account-volumes.mjs NEW_ARTIFACT_DIRECTORY WORK_DISK_MIB',
    );
  const result = await buildAccountVolumes(
    process.argv[2],
    Number(process.argv[3]),
  );
  process.stdout.write(JSON.stringify(result) + '\n');
}
