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
  type createDEntryBrowserRun,
} from '@allrice/database';

const run = promisify(execFile);
const stopProofBatchSize = 64;
let lastStopProof: string | undefined;
const proofSchema = z.strictObject({
  workspaceId: UuidSchema,
  workerId: UuidSchema,
  operationId: UuidSchema,
  organizationId: UuidSchema,
  tenantWorkspaceId: UuidSchema,
  rootRunId: UuidSchema,
  leaseDigest: z.string().regex(/^[a-f0-9]{64}$/),
  namespace: z.string().min(1).max(160),
  ownerPid: z.int().min(2),
  group: z.int().min(2).nullable(),
  stopped: z.boolean(),
});
type Proof = z.infer<typeof proofSchema>;

const proofDirectory = () =>
  resolve(
    process.env.ALLRICE_EXECUTION_ROOT ?? '.local/executions',
    'sidebar-browser-stops',
  );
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

export async function createSidebarBrowserProof(
  op: Awaited<ReturnType<typeof createDEntryBrowserRun>>,
  leaseToken: string,
) {
  const { attempt, task } = op.snapshot.binding;
  const root = proofDirectory();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const path = join(root, `${op.workspaceId}.json`);
  let value: Proof = {
    workspaceId: op.workspaceId,
    workerId: op.workerId,
    operationId: attempt.operationId,
    organizationId: task.scope.organizationId,
    tenantWorkspaceId: task.scope.workspaceId,
    rootRunId: task.rootRunId,
    leaseDigest: createHash('sha256').update(leaseToken).digest('hex'),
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
    async bind(pid: number) {
      const { stdout } = await run(
        '/bin/ps',
        ['-o', 'pgid=', '-p', String(pid)],
        { timeout: 1000 },
      );
      const group = Number(stdout.trim());
      // Playwright launches Chromium as a detached process. Do not turn an
      // unrelated group into a stop proof if a different launcher is used.
      if (!Number.isSafeInteger(group) || group !== pid || group <= 1)
        throw Error('BROWSER_PROCESS_PROOF_UNAVAILABLE');
      await update({ group });
    },
    stop: () => update({ stopped: true }),
    release: () => unlink(path),
  };
}

/** A lost DB receipt can be recovered from a proven exited process group on
 * the same node. A PID namespace change or absent launch proof stays charged. */
export async function recoverSidebarBrowserStops() {
  if (!sidebarBrowserEnabled()) return;
  const root = proofDirectory();
  const files = await readdir(root).catch((error: unknown) => {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return [];
    throw error;
  });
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
    const { group, namespace, ownerPid, stopped, ...binding } = proof;
    if (binding.workspaceId !== id.data) continue;
    if (
      !stopped &&
      (group === null ||
        namespace !== (await browserNamespace()) ||
        browserProcessPresent(ownerPid) ||
        browserProcessPresent(-group))
    )
      continue;
    proofs.push(binding);
    paths.set(binding.workspaceId, path);
  }
  const accepted = await recordRecoveredDEntryBrowserStops(proofs);
  await Promise.all(
    accepted.map((id) => unlink(paths.get(id)!).catch(() => {})),
  );
}
