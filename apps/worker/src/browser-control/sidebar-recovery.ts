import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import type { Dir } from 'node:fs';
import {
  lstat,
  mkdir,
  opendir,
  readFile,
  readdir,
  readlink,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { sidebarBrowserEnabled, UuidSchema } from '@allrice/contracts';
import {
  readMissingSidebarBrowserStopWorkspaces,
  recordRecoveredDEntryBrowserStops,
  recoverDEntryBrowserStartCancellation,
  type createDEntryBrowserRun,
} from '@allrice/database';

const run = promisify(execFile);
const stopProofBatchSize = 64;
const stopProofRetentionMs = 7 * 24 * 60 * 60 * 1000;
let stopProofScan: { root: string; directory: Dir } | undefined;
let lastStartProof: string | undefined;
const leaseProofSchema = z.strictObject({
  workspaceId: UuidSchema,
  workerId: UuidSchema,
  operationId: UuidSchema,
  organizationId: UuidSchema,
  tenantWorkspaceId: UuidSchema,
  rootRunId: UuidSchema,
  leaseDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
const proofSchema = leaseProofSchema.extend({
  namespace: z.string().min(1).max(160),
  ownerPid: z.int().min(2),
  group: z.int().min(2).nullable(),
  stopped: z.boolean(),
});
type Proof = z.infer<typeof proofSchema>;
type OpeningBrowserRun = Awaited<ReturnType<typeof createDEntryBrowserRun>>;

const proofDirectory = (directory = 'sidebar-browser-stops') =>
  resolve(process.env.ALLRICE_EXECUTION_ROOT ?? '.local/executions', directory);
let namespace: Promise<string> | undefined;
function browserNamespace() {
  return (namespace ??= (async () => {
    if (process.platform === 'linux')
      return (
        (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim() +
        ':' +
        (await readlink('/proc/self/ns/pid'))
      );
    if (process.platform === 'darwin')
      return (
        await run('/usr/sbin/sysctl', ['-n', 'kern.boottime'], {
          timeout: 1000,
        })
      ).stdout.trim();
    throw Error('BROWSER_PROCESS_PROOF_UNAVAILABLE');
  })());
}

export function browserProcessPresent(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ESRCH'
    );
  }
}

export async function sidebarBrowserProcessGroup(pid: number) {
  const { stdout } = await run('/bin/ps', ['-o', 'pgid=', '-p', String(pid)], {
    timeout: 1000,
  });
  const group = Number(stdout.trim());
  // Only the detached Chromium group can prove its own physical exit.
  if (!Number.isSafeInteger(group) || group !== pid || group <= 1)
    throw Error('BROWSER_PROCESS_PROOF_UNAVAILABLE');
  return group;
}

function browserLeaseProof(op: OpeningBrowserRun, leaseToken: string) {
  const { attempt, task } = op.snapshot.binding;
  return {
    workspaceId: op.workspaceId,
    workerId: op.workerId,
    operationId: attempt.operationId,
    organizationId: task.scope.organizationId,
    tenantWorkspaceId: task.scope.workspaceId,
    rootRunId: task.rootRunId,
    leaseDigest: createHash('sha256').update(leaseToken).digest('hex'),
  };
}

export async function createSidebarBrowserProof(
  op: OpeningBrowserRun,
  leaseToken: string,
) {
  const root = proofDirectory();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const path = join(root, `${op.workspaceId}.json`);
  let value: Proof = {
    ...browserLeaseProof(op, leaseToken),
    namespace: await browserNamespace(),
    ownerPid: process.pid,
    group: null,
    stopped: false,
  };
  await writeFile(path, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  async function update(change: Partial<Proof>) {
    value = { ...value, ...change };
    const temporary = join(root, `${op.workspaceId}.${randomUUID()}.tmp`);
    await writeFile(temporary, JSON.stringify(value), {
      mode: 0o600,
      flag: 'wx',
    });
    await rename(temporary, path);
  }
  return {
    bind: (group: number) => update({ group }),
    stop: () => update({ stopped: true }),
    release: () => unlink(path),
  };
}

/** Keep the exact lease identity if the database cannot accept cleanup yet. */
export async function journalDEntryBrowserStartCancellation(
  op: OpeningBrowserRun,
  leaseToken: string,
) {
  const root = proofDirectory('browser-start-cancellations');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const path = join(root, `${op.workspaceId}.json`);
  const temporary = join(root, `${op.workspaceId}.${randomUUID()}.tmp`);
  try {
    await writeFile(
      temporary,
      JSON.stringify(browserLeaseProof(op, leaseToken)),
      {
        mode: 0o600,
        flag: 'wx',
      },
    );
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

/** One exact attempt per sweep. A blocked attempt keeps its proof and the
 * cursor advances so other attempts can still settle. */
export async function recoverDEntryBrowserStartCancellations(
  db?: Parameters<typeof recoverDEntryBrowserStartCancellation>[1],
) {
  const root = proofDirectory('browser-start-cancellations');
  const files = (await readProofDirectory(root))
    .filter((file) => file.endsWith('.json'))
    .sort();
  const file =
    files.find((name) => !lastStartProof || name > lastStartProof) ?? files[0];
  if (!file) return;
  lastStartProof = file;
  const path = join(root, file);
  const text = await readFile(path, 'utf8').catch(() => null);
  if (!text || text.length > 2048) return;
  const proof = leaseProofSchema.parse(JSON.parse(text));
  if (file !== `${proof.workspaceId}.json`) return;
  await recoverDEntryBrowserStartCancellation(proof, db);
  await unlink(path).catch(() => {});
}

function isMissing(error: unknown) {
  return (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function readProofDirectory(root: string) {
  return readdir(root).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
}

async function closeStopProofScan() {
  const scan = stopProofScan;
  stopProofScan = undefined;
  await scan?.directory.close();
}

async function readStopProofBatch(root: string) {
  if (stopProofScan && stopProofScan.root !== root) await closeStopProofScan();
  if (!stopProofScan) {
    try {
      stopProofScan = {
        root,
        directory: await opendir(root, { bufferSize: stopProofBatchSize }),
      };
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  }
  const files: string[] = [];
  try {
    for (let count = 0; count < stopProofBatchSize; count++) {
      const entry = await stopProofScan.directory.read();
      if (!entry) {
        await closeStopProofScan();
        break;
      }
      if (entry.isFile()) files.push(entry.name);
    }
    return files;
  } catch (error) {
    await closeStopProofScan();
    throw error;
  }
}

/** A lost DB receipt can be recovered from a proven exited process group on
 * the same node. A PID namespace change or absent launch proof stays charged. */
export async function recoverSidebarBrowserStops(
  isOwned: (id: string) => boolean,
) {
  if (!sidebarBrowserEnabled()) {
    await closeStopProofScan();
    return;
  }
  const root = proofDirectory();
  const selected = await readStopProofBatch(root);
  const now = Date.now();
  const candidates: {
    id: string;
    path: string;
    stat: Awaited<ReturnType<typeof lstat>>;
    temporary: boolean;
    expired: boolean;
  }[] = [];
  const proofs: Parameters<typeof recordRecoveredDEntryBrowserStops>[0] = [];
  for (const file of selected) {
    const parts = file.split('.');
    const temporary =
      parts.length === 3 &&
      parts[2] === 'tmp' &&
      UuidSchema.safeParse(parts[1]).success;
    if (!temporary && (parts.length !== 2 || parts[1] !== 'json')) continue;
    const id = UuidSchema.safeParse(parts[0]);
    if (!id.success || isOwned(id.data)) continue;
    const path = join(root, file);
    const stat = await lstat(path).catch(() => null);
    if (!stat?.isFile()) continue;
    const old = now - stat.mtimeMs >= stopProofRetentionMs;
    const entry = { id: id.data, path, stat, temporary, expired: false };
    candidates.push(entry);
    if (temporary) {
      entry.expired = old;
      continue;
    }
    if (stat.size > 2048) {
      entry.expired = old;
      continue;
    }
    const text = await readFile(path, 'utf8').catch(() => null);
    if (text === null) continue;
    let proof: Proof | undefined;
    try {
      if (text && text.length <= 2048)
        proof = proofSchema.parse(JSON.parse(text));
    } catch {
      // A corrupted file cannot prove a physical exit.
    }
    if (!proof || proof.workspaceId !== id.data) {
      entry.expired = old;
      continue;
    }
    if (!proof.stopped) {
      const sameNamespace = proof.namespace === (await browserNamespace());
      if (!sameNamespace || proof.group === null) {
        // An unusable aged proof can leave the journal without settling a lease.
        entry.expired =
          old && (!sameNamespace || !browserProcessPresent(proof.ownerPid));
        continue;
      }
      if (browserProcessPresent(-proof.group)) continue;
    }
    proofs.push({
      workspaceId: proof.workspaceId,
      workerId: proof.workerId,
      operationId: proof.operationId,
      organizationId: proof.organizationId,
      tenantWorkspaceId: proof.tenantWorkspaceId,
      rootRunId: proof.rootRunId,
      leaseDigest: proof.leaseDigest,
    });
  }
  const [accepted, missing] = await Promise.all([
    recordRecoveredDEntryBrowserStops(proofs),
    readMissingSidebarBrowserStopWorkspaces(
      candidates.filter(({ temporary }) => !temporary).map(({ id }) => id),
    ),
  ]);
  const removable = new Set([...accepted, ...missing]);
  await Promise.all(
    candidates.map(async (entry) => {
      if (!entry.expired && (entry.temporary || !removable.has(entry.id)))
        return;
      const current = await lstat(entry.path).catch(() => null);
      if (
        current?.isFile() &&
        current.dev === entry.stat.dev &&
        current.ino === entry.stat.ino &&
        current.mtimeMs === entry.stat.mtimeMs &&
        current.size === entry.stat.size &&
        !isOwned(entry.id)
      )
        await unlink(entry.path).catch(() => {});
    }),
  );
}
