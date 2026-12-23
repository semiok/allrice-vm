import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  mkdir,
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
  recordRecoveredDEntryBrowserStops,
  recoverDEntryBrowserStartCancellation,
  type createDEntryBrowserRun,
} from '@allrice/database';

const run = promisify(execFile);
const stopProofBatchSize = 64;
let lastStopProof: string | undefined;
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

function readProofDirectory(root: string) {
  return readdir(root).catch((error: unknown) => {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return [];
    throw error;
  });
}

/** A lost DB receipt can be recovered from a proven exited process group on
 * the same node. A PID namespace change or absent launch proof stays charged. */
export async function recoverSidebarBrowserStops(
  isOwned: (id: string) => boolean,
) {
  if (!sidebarBrowserEnabled()) return;
  const root = proofDirectory();
  const files = await readProofDirectory(root);
  files.sort();
  const next = files.findIndex(
    (file) => !lastStopProof || file > lastStopProof,
  );
  const start = next < 0 ? 0 : next;
  const selected = files.slice(start, start + stopProofBatchSize);
  lastStopProof = selected.at(-1);
  const paths = new Map<string, string>();
  const proofs: Parameters<typeof recordRecoveredDEntryBrowserStops>[0] = [];
  for (const file of selected) {
    const id = UuidSchema.safeParse(
      file.endsWith('.json') ? file.slice(0, -5) : '',
    );
    if (!id.success) continue;
    const path = join(root, file);
    const text = await readFile(path, 'utf8').catch(() => null);
    if (!text || text.length > 2048) continue;
    let proof: Proof;
    try {
      proof = proofSchema.parse(JSON.parse(text));
    } catch {
      continue;
    }
    const { group, namespace, stopped, workspaceId } = proof;
    if (workspaceId !== id.data || isOwned(workspaceId)) continue;
    if (
      !stopped &&
      (group === null ||
        namespace !== (await browserNamespace()) ||
        browserProcessPresent(-group))
    )
      continue;
    proofs.push({
      workspaceId,
      workerId: proof.workerId,
      operationId: proof.operationId,
      organizationId: proof.organizationId,
      tenantWorkspaceId: proof.tenantWorkspaceId,
      rootRunId: proof.rootRunId,
      leaseDigest: proof.leaseDigest,
    });
    paths.set(workspaceId, path);
  }
  const accepted = await recordRecoveredDEntryBrowserStops(proofs);
  await Promise.all(
    accepted.map((id) => unlink(paths.get(id)!).catch(() => {})),
  );
}
