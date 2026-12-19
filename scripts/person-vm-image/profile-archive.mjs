import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, statfs, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const magic = Buffer.from('allrice-profile-1\n');
const headerBytes = magic.length + 4;
const maxManifestBytes = 2 * 1024 ** 2;
const maxScriptBytes = 16 * 1024 ** 2;
// RC.4's combined browser source map is larger than a JavaScript member.
const maxSourceMapBytes = 20 * 1024 ** 2;
const maxPayloadBytes = 128 * 1024 ** 2;
const maxFiles = 512;
export const profileArchiveBlockBytes = 1024;
const paddedSize = (bytes) =>
  Math.ceil(bytes / profileArchiveBlockBytes) * profileArchiveBlockBytes;
const maxArchiveBytes = paddedSize(
  headerBytes + maxManifestBytes + maxPayloadBytes,
);
const sha256 = /^[a-f0-9]{64}(?![\s\S])/;
const bundlePath = /^plugins\/[a-f0-9]{64}\.(?:js|map)(?![\s\S])/;
const bootIdPattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}(?![\s\S])/;
const archiveErrors = new Set([
  'archive checksum',
  'archive members',
  'archive size',
  'archive size changed',
  'command',
  'file size or type',
  'guest boot',
  'header',
  'inventory size',
  'member checksum',
  'member count',
  'member size',
  'payload size',
  'plugins directory',
  'profile member',
  'receipt',
  'truncated member',
  'padding',
  'guest archive mount',
  'missing member',
  'inventory syntax',
  'archive I/O',
]);

export class ProfileArchiveFailure extends Error {
  constructor(reason) {
    super('Invalid Employee Web profile archive: ' + reason);
    this.reason = reason;
  }
}

function invalid(reason) {
  return new ProfileArchiveFailure(reason);
}

function memberSizeLimit(path) {
  return path.endsWith('.map') ? maxSourceMapBytes : maxScriptBytes;
}

function inventory(manifest) {
  let parsed;
  try {
    parsed = JSON.parse(manifest.toString('utf8'));
  } catch {
    throw invalid('inventory syntax');
  }
  const { files } = parsed ?? {};
  if (!Array.isArray(files) || files.length === 0 || files.length > maxFiles)
    throw invalid('member count');
  const paths = new Set();
  let bytes = 0;
  for (const row of files) {
    if (
      typeof row?.path !== 'string' ||
      !bundlePath.test(row.path) ||
      paths.has(row.path) ||
      !Number.isSafeInteger(row.bytes) ||
      row.bytes <= 0 ||
      row.bytes > memberSizeLimit(row.path) ||
      typeof row.sha256 !== 'string' ||
      !sha256.test(row.sha256)
    )
      throw invalid('profile member');
    paths.add(row.path);
    bytes += row.bytes;
    if (bytes > maxPayloadBytes) throw invalid('payload size');
  }
  return { files, bytes };
}

async function withInput(path, maxBytes, use) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes)
      throw invalid('file size or type');
    return await use(file, stat.size);
  } finally {
    await file.close();
  }
}

async function readExact(file, position, size, signal) {
  const data = Buffer.allocUnsafe(size);
  for (let offset = 0; offset < size;) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(
      data,
      offset,
      size - offset,
      position + offset,
    );
    if (bytesRead === 0) throw invalid('truncated member');
    offset += bytesRead;
  }
  signal?.throwIfAborted();
  return data;
}

function checkMember(data, row) {
  if (createHash('sha256').update(data).digest('hex') !== row.sha256)
    throw invalid('member checksum');
}

export function checkProfileArchiveIdentity(receipt) {
  if (
    !Number.isSafeInteger(receipt?.bytes) ||
    receipt.bytes <= headerBytes ||
    receipt.bytes > maxArchiveBytes ||
    receipt.bytes % profileArchiveBlockBytes !== 0 ||
    typeof receipt.sha256 !== 'string' ||
    !sha256.test(receipt.sha256)
  )
    throw invalid('receipt');
  return receipt;
}

export function checkProfileArchiveReceipt(receipt) {
  checkProfileArchiveIdentity(receipt);
  if (
    !Number.isSafeInteger(receipt.members) ||
    receipt.members < 2 ||
    receipt.members > maxFiles + 1
  )
    throw invalid('receipt');
  return receipt;
}

export function checkGuestProfileProof(proof, expectedBootId) {
  if (proof?.error !== undefined)
    throw invalid(archiveErrors.has(proof.error) ? proof.error : 'receipt');
  if (
    typeof proof?.bootId !== 'string' ||
    !bootIdPattern.test(proof.bootId) ||
    (expectedBootId !== undefined && proof.bootId !== expectedBootId)
  )
    throw invalid('guest boot');
  return proof;
}

export function parseGuestProfileProof(output, expectedBootId) {
  let proof;
  try {
    proof = JSON.parse(output);
  } catch {
    throw invalid('receipt');
  }
  return checkGuestProfileProof(proof, expectedBootId);
}

export async function readGuestProfileBootId(expectedBootId) {
  const bootId = (
    await readFile('/proc/sys/kernel/random/boot_id', 'utf8')
  ).trim();
  return checkGuestProfileProof({ bootId }, expectedBootId).bootId;
}

export function guestProfileArchivePath(bootId) {
  checkGuestProfileProof({ bootId });
  return '/dev/shm/allrice-profile-' + bootId + '.bundle';
}

// The collector inventory is the only member index. The archive stores its
// exact bytes, then each payload in that order. There are no separate paths,
// links, headers, or compression to interpret during extraction. Zero
// padding aligns the exact byte size with the host's file limit.
export async function packProfileArchive(directory, archive) {
  if (!(await lstat(join(directory, 'plugins'))).isDirectory())
    throw invalid('plugins directory');
  const manifest = await withInput(
    join(directory, 'profile-code.json'),
    maxManifestBytes,
    (file, size) => readExact(file, 0, size),
  );
  const { files, bytes } = inventory(manifest);
  const header = Buffer.alloc(headerBytes);
  magic.copy(header);
  header.writeUInt32BE(manifest.length, magic.length);
  const output = await open(archive, 'wx', 0o600);
  const hash = createHash('sha256');
  const size = headerBytes + manifest.length + bytes;
  const total = paddedSize(size);
  async function append(data) {
    hash.update(data);
    await output.writeFile(data);
  }
  try {
    await append(header);
    await append(manifest);
    for (const row of files) {
      const payload = await withInput(
        join(directory, row.path),
        memberSizeLimit(row.path),
        (file, size) => {
          if (size !== row.bytes) throw invalid('member size');
          return readExact(file, 0, size);
        },
      );
      checkMember(payload, row);
      await append(payload);
    }
    await append(Buffer.alloc(total - size));
  } finally {
    await output.close();
  }
  return {
    bytes: total,
    members: files.length + 1,
    sha256: hash.digest('hex'),
  };
}

export function identifyProfileArchive(archive) {
  return withInput(archive, maxArchiveBytes, async (file, size) => {
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of file.createReadStream({
      autoClose: false,
      start: 0,
      end: size - 1,
    })) {
      hash.update(chunk);
      bytes += chunk.length;
    }
    if (bytes !== size || (await file.stat()).size !== size)
      throw invalid('archive size changed');
    return { bytes, sha256: hash.digest('hex') };
  });
}

// The caller owns the unpublished build directory. Commit its profile index
// only after the archive and every member match the Guest's receipt.
export async function unpackProfileArchive(
  archive,
  directory,
  receipt,
  signal,
) {
  checkProfileArchiveReceipt(receipt);
  if (!(await lstat(join(directory, 'plugins'))).isDirectory())
    throw invalid('plugins directory');
  await withInput(archive, maxArchiveBytes, async (file, size) => {
    if (size !== receipt.bytes) throw invalid('archive size');
    const hash = createHash('sha256');
    let position = 0;
    async function read(length) {
      const data = await readExact(file, position, length, signal);
      hash.update(data);
      position += length;
      return data;
    }
    const header = await read(headerBytes);
    if (!header.subarray(0, magic.length).equals(magic))
      throw invalid('header');
    const manifestBytes = header.readUInt32BE(magic.length);
    if (manifestBytes === 0 || manifestBytes > maxManifestBytes)
      throw invalid('inventory size');
    const manifest = await read(manifestBytes);
    const { files, bytes } = inventory(manifest);
    if (
      paddedSize(position + bytes) !== size ||
      receipt.members !== files.length + 1
    )
      throw invalid('archive members');
    for (const row of files) {
      const payload = await read(row.bytes);
      checkMember(payload, row);
      await writeFile(join(directory, row.path), payload, {
        flag: 'wx',
        mode: 0o600,
        signal,
      });
    }
    if ((await read(size - position)).some((byte) => byte !== 0))
      throw invalid('padding');
    if (
      hash.digest('hex') !== receipt.sha256 ||
      (await file.stat()).size !== size
    )
      throw invalid('archive checksum');
    await writeFile(join(directory, 'profile-code.json'), manifest, {
      flag: 'wx',
      mode: 0o600,
      signal,
    });
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [action, expectedBootId, directory] = process.argv.slice(2);
  try {
    if (!['pack', 'identify'].includes(action) || !expectedBootId)
      throw invalid('command');
    const bootId = await readGuestProfileBootId(expectedBootId);
    // The kernel's private tmpfs is recreated on every boot. A same-name
    // sandbox started by the CLI cannot serve an earlier boot's archive.
    if ((await statfs('/dev/shm')).type !== 0x01021994)
      throw invalid('guest archive mount');
    const archive = guestProfileArchivePath(bootId);
    const proof =
      action === 'pack'
        ? await packProfileArchive(directory, archive)
        : await identifyProfileArchive(archive);
    console.log(JSON.stringify({ ...proof, bootId }));
  } catch (error) {
    const reason =
      error instanceof ProfileArchiveFailure
        ? error.reason
        : error?.code === 'ENOENT'
          ? 'missing member'
          : 'archive I/O';
    console.log(JSON.stringify({ error: reason }));
  }
}
