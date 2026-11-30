import { Buffer } from 'node:buffer';
import { constants } from 'node:fs';
import { lstat, open, readlink, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';

const maximumBytes = 32 * 1024 * 1024;
export class NativeScheduleSnapshotTooLarge extends Error {}

const employeeIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;

function unchanged(a, b) {
  return (
    a.isFile() &&
    b.isFile() &&
    a.nlink === 1n &&
    b.nlink === 1n &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

/** rc.2 storage-json publishes scheduleDomain's single unit by atomic rename.
 * Open the committed file read-only. Opening the DSH backend itself would
 * create a directory even for an employee who's never had a scheduler. */
export async function readNativeScheduleSnapshot(root, employeeId, signal) {
  signal.throwIfAborted();
  if (!employeeIdPattern.test(employeeId))
    throw Error('NATIVE_SCHEDULE_SNAPSHOT_UNAVAILABLE');
  const home = join(
    await realpath(root),
    '.allrice',
    'employees',
    employeeId,
    'dsh',
    'storages',
  );
  const path = join(home, 'schedule.json');
  signal.throwIfAborted();
  let directory;
  try {
    directory = await realpath(home);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (directory !== home) throw Error('NATIVE_SCHEDULE_SNAPSHOT_UNAVAILABLE');
  let file;
  try {
    file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const before = await file.stat({ bigint: true });
    const descriptor = '/proc/self/fd/' + file.fd;
    if (
      !unchanged(before, await lstat(path, { bigint: true })) ||
      (process.platform === 'linux' && (await readlink(descriptor)) !== path)
    )
      throw Error('NATIVE_SCHEDULE_SNAPSHOT_UNAVAILABLE');
    if (before.size > BigInt(maximumBytes))
      throw new NativeScheduleSnapshotTooLarge();
    const data = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < data.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(
        data,
        offset,
        data.length - offset,
        offset,
      );
      if (!bytesRead) throw Error('NATIVE_SCHEDULE_SNAPSHOT_UNAVAILABLE');
      offset += bytesRead;
    }
    if (!unchanged(before, await file.stat({ bigint: true })))
      throw Error('NATIVE_SCHEDULE_SNAPSHOT_UNAVAILABLE');
    signal.throwIfAborted();
    const snapshot = JSON.parse(data.toString('utf8'));
    if (snapshot === null) throw Error('NATIVE_SCHEDULE_SNAPSHOT_UNAVAILABLE');
    return snapshot;
  } finally {
    await file.close();
  }
}
