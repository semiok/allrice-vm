// Offline release tool. Input is a reviewed manifest next to the source files.
// Only listed bytes are copied to a private staging tree, never the input directory.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  constants,
  copyFileSync,
  createReadStream,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

async function digest(file) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

export async function stageScienceData(manifest, staging) {
  const tree = resolve(staging);
  const { files } = JSON.parse(readFileSync(manifest, 'utf8'));
  if (!Array.isArray(files) || !files.length)
    throw Error('Missing data assets');
  const source = dirname(realpathSync(manifest));
  const entries = [];
  const directories = new Set([tree]);
  mkdirSync(tree, { mode: 0o700 });
  for (const { path, sha256, origin, version, license } of files) {
    // Relative POSIX paths also go to debugfs. Exclude its command syntax.
    if (
      typeof path !== 'string' ||
      !path
        .split('/')
        .every((name) => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/u.test(name)) ||
      ![origin, version, license].every(
        (v) => typeof v === 'string' && v.trim(),
      )
    )
      throw Error('Invalid data asset path or provenance');
    const input = join(source, path);
    const stat = lstatSync(input);
    if (!stat.isFile() || stat.nlink !== 1 || realpathSync(input) !== input)
      throw Error('Expected a regular source file: ' + path);
    const target = join(tree, path);
    for (let dir = dirname(target); dir !== tree; dir = dirname(dir))
      directories.add(dir);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    copyFileSync(input, target, constants.COPYFILE_EXCL);
    chmodSync(target, 0o444);
    if ((await digest(target)) !== sha256)
      throw Error('Data hash mismatch: ' + path);
    entries.push({
      path,
      bytes: lstatSync(target).size,
      sha256,
      origin,
      version,
      license,
    });
  }
  for (const dir of directories) chmodSync(dir, 0o555);
  entries.sort((a, b) => (a.path < b.path ? -1 : 1));
  const treeSha256 = createHash('sha256')
    .update(
      JSON.stringify(
        entries.map(({ path, bytes, sha256 }) => [path, bytes, sha256]),
      ),
    )
    .digest('hex');
  return { files: entries, treeSha256 };
}

export async function buildScienceDataVolume(manifest, output, sizeMiB) {
  if (
    process.platform !== 'linux' ||
    process.arch !== 'arm64' ||
    process.getuid() !== 0
  )
    throw Error('Run in a disposable Linux/arm64 builder as root');
  if (!Number.isSafeInteger(sizeMiB) || sizeMiB <= 0)
    throw Error('Expected integer image size in MiB');
  const root = resolve(output);
  if (realpathSync(dirname(root)) !== dirname(root))
    throw Error('Expected a canonical output parent');
  const scratch = mkdtempSync(join(dirname(root), '.science-'));
  try {
    const tree = join(scratch, 'tree');
    const sources = await stageScienceData(manifest, tree);
    const publish = join(scratch, 'publish');
    mkdirSync(publish, { mode: 0o700 });
    const image = join(publish, 'volume.ext4');
    const conf = join(scratch, 'mke2fs.conf');
    writeFileSync(
      conf,
      '[defaults]\nbase_features = sparse_super,large_file,filetype,ext_attr,dir_index\n[fs_types]\next4 = {\nfeatures = extent,flex_bg,uninit_bg,dir_nlink,extra_isize\n}\n',
    );
    const run = (tool, ...args) =>
      execFileSync(tool, args, {
        cwd: scratch,
        env: { PATH: process.env.PATH, LC_ALL: 'C', MKE2FS_CONFIG: conf },
        encoding: 'utf8',
      });
    run(
      'mke2fs',
      '-q',
      '-t',
      'ext4',
      '-F',
      '-b',
      '4096',
      '-m',
      '0',
      '-E',
      'root_owner=0:0,lazy_itable_init=0',
      '-d',
      tree,
      image,
      sizeMiB + 'M',
    );
    run('debugfs', '-w', '-R', 'set_inode_field / mode 0040555', image);
    chmodSync(image, 0o444);
    run('e2fsck', '-f', '-n', image);
    // debugfs can exit successfully after a failed command. Read back inodes
    // and hash the actual extracted bytes with no writes to the image.
    const directories = new Set(['/']);
    function checkMode(path, type, mode) {
      const inode = run('debugfs', '-R', 'stat ' + path, image);
      if (
        !inode.includes('Type: ' + type) ||
        /\bMode:\s+(\d+)\b/u.exec(inode)?.[1] !== mode ||
        !/^User:\s+0\s+Group:\s+0\b/m.test(inode)
      )
        throw Error('Unexpected ext4 inode: ' + path);
    }
    for (const { path, sha256 } of sources.files) {
      for (let dir = dirname('/' + path); dir !== '/'; dir = dirname(dir))
        directories.add(dir);
      checkMode('/' + path, 'regular', '0444');
      const extracted = join(scratch, 'verify');
      run('debugfs', '-R', 'dump /' + path + ' verify', image);
      if ((await digest(extracted)) !== sha256)
        throw Error('Image content mismatch: ' + path);
      rmSync(extracted);
    }
    for (const dir of directories) checkMode(dir, 'directory', '0555');
    const bytes = lstatSync(image).size;
    if (bytes !== sizeMiB * 1024 ** 2) throw Error('Unexpected image size');
    const receipt = { ...sources, bytes, sha256: await digest(image) };
    writeFileSync(
      join(publish, 'volume.json'),
      JSON.stringify(receipt, null, 2) + '\n',
      { mode: 0o444 },
    );
    chmodSync(join(publish, 'volume.json'), 0o444);
    mkdirSync(root, { mode: 0o700 });
    try {
      renameSync(publish, root);
    } catch (error) {
      rmdirSync(root);
      throw error;
    }
    return receipt;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [manifest, output, size] = process.argv.slice(2);
  if (process.argv.length !== 5 || !manifest || !output || !size)
    throw Error(
      'Usage: build-science-data-volume.mjs assets.json output sizeMiB',
    );
  await buildScienceDataVolume(manifest, output, Number(size));
}
