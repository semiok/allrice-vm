import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ACCOUNT_WORK_DISK_NAME,
  READONLY_ARTIFACT_REFERENCE,
  readPersonVmWorkDiskFile,
} from '@allrice/person-vm';

export const stoppedDiskDigest = (value: Buffer) =>
  'sha256:' + createHash('sha256').update(value).digest('hex');

export async function readStoppedVmSeal(mount: string) {
  const path = join(mount, 'microsandbox', READONLY_ARTIFACT_REFERENCE);
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (
      (await realpath(path)) !== path ||
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.size > 1024 * 1024
    )
      throw Error('OPS_RESTORE_VM_SEAL_UNCONFIRMED');
    return await file.readFile();
  } finally {
    await file.close();
  }
}

export async function hashStoppedWorkDisk(mount: string, signal: AbortSignal) {
  const file = join(mount, ACCOUNT_WORK_DISK_NAME);
  await readPersonVmWorkDiskFile(mount, signal);
  const hash = createHash('sha256');
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    for await (const chunk of handle.createReadStream({
      signal,
      autoClose: false,
    }))
      hash.update(chunk);
  } finally {
    await handle.close();
  }
  return 'sha256:' + hash.digest('hex');
}

export async function readStoppedNativeName(mount: string, vmId: string) {
  const path = join(mount, 'microsandbox/db/msb.db');
  if ((await realpath(path)) !== path || !(await lstat(path)).isFile())
    throw Error('OPS_RESTORE_NATIVE_CATALOG_UNCONFIRMED');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(
    pathToFileURL(path).href + '?mode=ro&vfs=unix-excl',
    {
      readOnly: true,
      allowExtension: false,
    },
  );
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    const names = db
      .prepare('SELECT name FROM sandbox')
      .all()
      .map((row) => row.name);
    const base = 'allrice-' + vmId;
    if (
      !names.length ||
      names.some((name) => name !== base && name !== base + '-web')
    )
      throw Error('OPS_RESTORE_NATIVE_CATALOG_UNCONFIRMED');
    return names.includes(base + '-web') ? base + '-web' : base;
  } finally {
    db.close();
  }
}
