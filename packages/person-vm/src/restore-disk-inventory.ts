import { open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { PersonVmError } from './contract.ts';
import { DiskPoolLedger, privatePersonVmDirectory, syncDiskPoolDirectory } from './disk-pool-ledger.ts';
import { matchesStockManifest, readStockFileReceipts } from './disk-file-identity.ts';
import type { EncryptedPersonVmDisk, PersonDisk } from './encrypted-disk.ts';
import { createPersonVmStorageProvider, type PersonVmStoragePlatform } from './storage-provider.ts';

type Plan = Awaited<ReturnType<EncryptedPersonVmDisk['planRestoreIdentity']>>;
const invalid = () => new PersonVmError('CLEANUP_INCOMPLETE');

/** Called on a verified copy exclusively owned by the restore operation. */
export async function rebindRestoredDiskInventory(
  configuration: {
    root: string;
    keyRoot: string;
    capacityGiB: number;
    platform?: PersonVmStoragePlatform;
  },
  disks: readonly PersonDisk[],
  signal: AbortSignal,
  assertStopped: () => Promise<void>,
) {
  const { runtime } = createPersonVmStorageProvider(configuration);
  const stock = createPersonVmStorageProvider({
    ...configuration,
    root: join(configuration.root, '.preprovision-images'),
    keyRoot: join(configuration.keyRoot, '.preprovision-keys'),
  }).runtime;
  const ledger = new DiskPoolLedger(configuration.root);
  const snapshot = await ledger.read(signal, true);
  const formal = new Map<string, Plan>();
  const byRef = new Map<string, Plan>();
  const recorded = new Set(disks.map(({ vmId }) => vmId));
  const found = new Set(await runtime.listFormalDiskIds(signal));
  if (recorded.size !== disks.length || !isDeepStrictEqual(recorded, found))
    throw invalid();
  for (const disk of disks)
    formal.set(disk.vmId, await runtime.planRestoreIdentity(disk, signal));
  for (const [vmId, claim] of snapshot.bound) {
    const plan = formal.get(vmId);
    if (!plan) continue; // historical claim whose disk has since been purged
    if (plan.original.poolClaimId !== claim.intent.id ||
        plan.original.poolSource !== claim.source)
      throw invalid();
    byRef.set(claim.ref, plan);
  }
  for (const [vmId, plan] of formal)
    if (plan.original.poolClaimId && !snapshot.bound.has(vmId))
      throw invalid();
  const remainingStock = new Set(await stock.listFormalDiskIds(signal));
  for (const { entry } of snapshot.slots) {
    if (!entry || ['bound', 'retired', 'released-before-write'].includes(entry.state)) continue;
    if (entry.state !== 'ready' || !remainingStock.delete(entry.ref) || byRef.has(entry.ref))
      throw invalid();
    byRef.set(entry.ref, await stock.planRestoreIdentity({ vmId: entry.ref, tier: 'warm' }, signal));
  }
  if (remainingStock.size) throw invalid();
  const ledgerRoot = await privatePersonVmDirectory(join(configuration.root, '.preprovision-ledger'));
  const updates = [];
  if (ledgerRoot) for (const name of await readdir(ledgerRoot)) {
    signal.throwIfAborted();
    if (name.startsWith('.stage-')) throw invalid();
    if (!/^[0-2]\.\d+\.json$/.test(name)) continue;
    const path = join(ledgerRoot, name);
    const before = await readFile(path, 'utf8');
    const entry = JSON.parse(before);
    const plan = byRef.get(entry.ref);
    if (!plan || typeof entry.proof !== 'string') continue;
    const proof = JSON.parse(entry.proof);
    const original = readStockFileReceipts(proof);
    if (!matchesStockManifest(plan.original, original.image, true))
      throw invalid();
    const next = JSON.stringify({
      ...entry, proof: JSON.stringify({ ...proof, image: plan.imageReceipt, key: plan.keyReceipt }),
    });
    updates.push({ path, before, next });
  }
  await assertStopped();
  for (const plan of new Set([...byRef.values(), ...formal.values()]))
    await plan.apply();
  for (const { path, before, next } of updates) {
    const staging = join(ledgerRoot!, '.restore-' + randomUUID());
    try {
      const file = await open(staging, 'wx', 0o600);
      try {
        await file.writeFile(next);
        await file.sync();
      } finally {
        await file.close();
      }
      signal.throwIfAborted();
      if (before !== await readFile(path, 'utf8')) throw invalid();
      await rename(staging, path);
      await syncDiskPoolDirectory(ledgerRoot!);
    } finally {
      await rm(staging, { force: true });
    }
  }
  for (const disk of disks) {
    const seen = await runtime.inspect(disk.vmId, signal);
    if (seen.state !== 'ready' || seen.disk.tier !== disk.tier) throw invalid();
  }
  await assertStopped();
  return { formal, runtime };
}
