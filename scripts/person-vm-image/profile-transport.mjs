import { spawn } from 'node:child_process';
import { constants, watch } from 'node:fs';
import { lstat, mkdir, open, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  checkGuestProfileProof,
  checkProfileArchiveIdentity,
  checkProfileArchiveReceipt,
  profileArchiveBlockBytes,
  ProfileArchiveFailure,
} from './profile-archive.mjs';

export class ProfileCopyFailure extends Error {
  constructor(transport) {
    super('Employee Web archive pull failed: ' + transport.category);
    this.transport = transport;
  }
}

function copyCategory(stderr) {
  if (/\b(?:file too large|file size limit exceeded)\b/i.test(stderr))
    return 'length';
  if (/\b(?:permission denied|access denied)\b/i.test(stderr))
    return 'permission';
  if (/\b(?:not found|no such file|not running)\b/i.test(stderr))
    return 'unavailable';
  if (
    /\b(?:connection reset(?: by peer)?|connection refused|broken pipe|(?:operation |connection |i\/o )timed out|timed out before relay sent|filesystem (?:read stream closed before terminal response|stream closed before bulk acceptance|stream client closed)|(?:reader|channel) closed before response|unexpected end of stream)\b/i.test(
      stderr,
    )
  )
    return 'transient';
  return 'exit';
}

// msb 0.7.16 writes an atomic temporary sibling. Keep its inode open if
// observed so an unlink on failure does not turn actual progress into zero.
function observeCopy(destination) {
  const directory = dirname(destination);
  let file;
  let pending;
  function changed(_event, name) {
    if (
      pending ||
      file ||
      typeof name !== 'string' ||
      basename(name) !== name ||
      !name.startsWith('.msb-copy-')
    )
      return;
    pending = open(
      join(directory, name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
      .then((handle) => {
        file = handle;
      })
      .catch(() => {})
      .finally(() => {
        pending = undefined;
      });
  }
  let watcher;
  // The copy and its limit are independent of best-effort progress reporting.
  try {
    watcher = watch(directory, { persistent: false }, changed);
    watcher.on('error', () => watcher.close());
  } catch {
    // A surviving temporary file can still be measured after the child exits.
  }
  return async () => {
    watcher?.close();
    await pending;
    try {
      const stat = file
        ? await file.stat()
        : await remainingCopyFile(directory);
      return stat?.isFile() ? stat.size : undefined;
    } catch {
      return undefined;
    } finally {
      await file?.close().catch(() => {});
    }
  };
}

async function remainingCopyFile(directory) {
  const name = (await readdir(directory)).find((entry) =>
    entry.startsWith('.msb-copy-'),
  );
  return name ? lstat(join(directory, name)) : undefined;
}

// Bash in its default mode uses KiB blocks for RLIMIT_FSIZE on both hosts.
// Apply the hard and soft limits before exec so they cover the CLI's temp file.
export async function copyProfileArchive({
  executable,
  args,
  env,
  signal,
  destination,
  expectedBytes,
}) {
  signal.throwIfAborted();
  if (
    !Number.isSafeInteger(expectedBytes) ||
    expectedBytes <= 0 ||
    expectedBytes % profileArchiveBlockBytes !== 0
  )
    throw Error('Invalid Employee Web archive copy limit');

  // A substituted directory must not make cp start a recursive copy.
  await writeFile(destination, '', { flag: 'wx', mode: 0o600, signal });
  const finishObservation = observeCopy(destination);
  let observed;
  let exit;
  const stderr = Buffer.alloc(8192);
  let size = 0;
  let spawnError;
  try {
    signal.throwIfAborted();
    const child = spawn(
      '/bin/bash',
      [
        '-c',
        'set +o posix && ulimit -f "$1" && shift && exec "$@"',
        'employee-profile-pull',
        String(expectedBytes / profileArchiveBlockBytes),
        executable,
        ...args,
      ],
      { env, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    const abort = () => child.kill('SIGKILL');
    signal.addEventListener('abort', abort, { once: true });
    child.stderr.on('data', (data) => {
      size += data.copy(stderr, size, 0, stderr.length - size);
    });
    child.once('error', (error) => {
      spawnError = error;
    });
    exit = await new Promise((resolve) => {
      child.once('close', (exitCode, exitSignal) => {
        signal.removeEventListener('abort', abort);
        resolve({ exitCode, exitSignal });
      });
      if (signal.aborted) abort();
    });
  } finally {
    observed = await finishObservation();
  }
  let category;
  let bytes = observed;
  if (exit.exitSignal === 'SIGXFSZ') category = 'length';
  else if (signal.aborted)
    category = signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled';
  else if (spawnError) category = 'spawn';
  else if (exit.exitCode !== 0)
    category = copyCategory(stderr.subarray(0, size).toString('utf8'));
  else {
    const stat = await lstat(destination);
    bytes = stat.isFile() ? stat.size : undefined;
    if (bytes !== expectedBytes) category = 'length';
  }
  if (category)
    throw new ProfileCopyFailure({
      category,
      ...exit,
      // Native cp can unlink the partial before it can be observed. Never
      // manufacture a zero for transfer progress that the CLI did not expose.
      bytes: bytes ?? null,
      acceptedArchiveBytes: 0,
      osCode: /^[A-Z][A-Z0-9_]{0,31}$/.test(spawnError?.code ?? '')
        ? spawnError.code
        : undefined,
    });
}

export async function pullProfileArchive({
  scratch,
  receipt,
  phase,
  copy,
  currentSnapshot,
}) {
  checkGuestProfileProof(checkProfileArchiveReceipt(receipt));
  async function pull(attempt) {
    const directory = join(scratch, 'pull-' + attempt);
    const partial = join(directory, 'profile-' + attempt + '.part');
    await phase(
      'pull',
      async (signal) => {
        await mkdir(directory, { mode: 0o700 });
        await copy(partial, signal);
      },
      { attempt, archiveBytes: receipt.bytes },
    );
    return partial;
  }
  try {
    return await pull(1);
  } catch (firstFailure) {
    if (
      !(firstFailure instanceof ProfileCopyFailure) ||
      !['timeout', 'transient'].includes(firstFailure.transport.category)
    )
      throw firstFailure;
    try {
      await phase('retry-proof', async (signal) => {
        await delay(250, undefined, { signal });
        const current = checkProfileArchiveIdentity(
          checkGuestProfileProof(await currentSnapshot(signal), receipt.bootId),
        );
        if (
          current.bytes !== receipt.bytes ||
          current.sha256 !== receipt.sha256
        )
          throw new ProfileArchiveFailure('archive changed');
      });
      return await pull(2);
    } catch (error) {
      throw new AggregateError(
        [firstFailure, error],
        'Profile pull retry unsuccessful',
      );
    }
  }
}
