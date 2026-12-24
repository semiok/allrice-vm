import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { PersonVmError, type PersonVmBinding } from './contract.ts';
import {
  DiskPoolLedger,
  privatePersonVmDirectory,
  syncDiskPoolDirectory,
} from './disk-pool-ledger.ts';
import {
  matchesStockManifest,
  readStockFileReceipts,
} from './disk-file-identity.ts';
import type { EncryptedPersonVmDisk, PersonDisk } from './encrypted-disk.ts';
import {
  createPersonVmStorageProvider,
  type PersonVmStoragePlatform,
} from './storage-provider.ts';

import { inspectRetainedRootDisk } from './retained-root-disk.ts';

type Plan = Awaited<ReturnType<EncryptedPersonVmDisk['planRestoreIdentity']>>;
type Identity = Pick<Plan, 'original' | 'imageReceipt' | 'keyReceipt'>;
type Update = { name: string; before: string; next: string };
type Inventory = {
  version: 1;
  scope: {
    operationId: string;
    root: string;
    keyRoot: string;
    disks: readonly PersonDisk[];
  };
  formal: [string, Identity][];
  stock: [string, Identity][];
  updates: Update[];
};

const invalid = () => new PersonVmError('CLEANUP_INCOMPLETE');

export async function readRestoredDiskJournal<T>(
  path: string,
): Promise<T | undefined> {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return;
    throw error;
  });
  if (!file) return;
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.uid !== process.getuid?.() ||
      stat.size > 32 * 1024 * 1024
    )
      throw invalid();
    const bytes = await file.readFile();
    if (bytes.length !== stat.size) throw invalid();
    const value = JSON.parse(bytes.toString()) as T;
    // The previous process may have renamed this record before syncing its
    // parent. Reestablish durability before changing another filesystem.
    await file.sync();
    await syncDiskPoolDirectory(dirname(path));
    return value;
  } finally {
    await file.close();
  }
}

async function publish(
  path: string,
  staging: string,
  contents: string,
  assert?: () => Promise<void>,
) {
  await rm(staging, { force: true });
  try {
    const file = await open(staging, 'wx', 0o600);
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally {
      await file.close();
    }
    await assert?.();
    await rename(staging, path);
    await syncDiskPoolDirectory(dirname(path));
  } finally {
    await rm(staging, { force: true });
  }
}

export function recordRestoredDiskJournal(path: string, value: unknown) {
  return publish(path, path + '.tmp', JSON.stringify(value));
}

type RootDiskBinding = Pick<
  PersonVmBinding,
  'vmId' | 'personId' | 'organizationId'
>;
type RootDiskLayout = { sourceMount: string; targetMount: string };
export type RestoredRootDiskProof = Readonly<{
  original: string;
  rebound: string;
}> | null;
const rootDiskDigest = (value: Uint8Array | string) =>
  createHash('sha256').update(value).digest('hex');

function rootDiskReplacement(
  state: NonNullable<Awaited<ReturnType<typeof inspectRetainedRootDisk>>>,
  targetMount: string,
) {
  return JSON.stringify({
    ...state.value,
    layers: [
      { ...state.layer, path: join(targetMount, state.relative, 'rootfs.raw') },
    ],
  });
}

export async function observeRestoredRootDisk(
  mount: string,
  scope: RootDiskBinding,
  layout: RootDiskLayout,
  signal: AbortSignal,
): Promise<RestoredRootDiskProof> {
  const state = await inspectRetainedRootDisk(
    mount,
    [layout.sourceMount],
    scope,
    signal,
    true,
  );
  if (!state) return null;
  const original = rootDiskDigest(state.bytes);
  return {
    original,
    rebound:
      layout.sourceMount === layout.targetMount
        ? original
        : rootDiskDigest(rootDiskReplacement(state, layout.targetMount)),
  };
}

export async function rebindRestoredRootDisk(input: {
  mount: string;
  scope: RootDiskBinding;
  layout: RootDiskLayout;
  proof: RestoredRootDiskProof;
  signal: AbortSignal;
  verifyOnly: boolean;
  assertStopped(): Promise<void>;
}) {
  const { mount, scope, layout, proof, signal } = input;
  const read = () =>
    inspectRetainedRootDisk(
      mount,
      [layout.sourceMount, layout.targetMount],
      scope,
      signal,
      true,
    );
  const observed = await read();
  if (!observed || !proof) {
    if (observed || proof !== null) throw invalid();
    return;
  }
  const current = rootDiskDigest(observed.bytes);
  if (current === proof.rebound) {
    if (!input.verifyOnly)
      await syncDiskPoolDirectory(dirname(observed.statePath));
    return;
  }
  if (input.verifyOnly || current !== proof.original) throw invalid();
  const replacement = rootDiskReplacement(observed, layout.targetMount);
  if (rootDiskDigest(replacement) !== proof.rebound) throw invalid();
  await publish(
    observed.statePath,
    observed.statePath + '.allrice-restore.tmp',
    replacement,
    async () => {
      await input.assertStopped();
      const checked = await read();
      if (!checked || rootDiskDigest(checked.bytes) !== proof.original)
        throw invalid();
    },
  );
  const rebound = await inspectRetainedRootDisk(
    mount,
    [layout.targetMount],
    scope,
    signal,
  );
  if (!rebound || rootDiskDigest(rebound.bytes) !== proof.rebound)
    throw invalid();
}

function identity({ original, imageReceipt, keyReceipt }: Plan): Identity {
  return { original, imageReceipt, keyReceipt };
}

/** Validate every source seal and persist its custody before changing the
 * outer manifests. Replay only the original or exact published identities. */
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
  restore: {
    operationId: string;
    journalRoot: string;
    verifyOnly?: boolean;
    prepareFormal(disk: PersonDisk, plan: Plan): Promise<void>;
  },
) {
  const { operationId, journalRoot, verifyOnly } = restore;
  if ((await privatePersonVmDirectory(journalRoot)) !== journalRoot)
    throw invalid();
  const { runtime } = createPersonVmStorageProvider(configuration);
  const stock = createPersonVmStorageProvider({
    ...configuration,
    root: join(configuration.root, '.preprovision-images'),
    keyRoot: join(configuration.keyRoot, '.preprovision-keys'),
  }).runtime;
  const scope = {
    operationId,
    root: configuration.root,
    keyRoot: configuration.keyRoot,
    disks,
  };
  const journal = join(journalRoot, 'inventory.json');
  const previous = await readRestoredDiskJournal<Inventory>(journal);
  if (verifyOnly && !previous) throw invalid();
  if (
    previous &&
    (previous.version !== 1 || !isDeepStrictEqual(previous.scope, scope))
  )
    throw invalid();
  const formal = new Map<string, Plan>();
  const stockPlans = new Map<string, Plan>();
  const recorded = new Set(disks.map(({ vmId }) => vmId));
  const found = new Set(await runtime.listFormalDiskIds(signal));
  if (recorded.size !== disks.length || !isDeepStrictEqual(recorded, found))
    throw invalid();
  const priorFormal = new Map(previous?.formal);
  if (previous && priorFormal.size !== disks.length) throw invalid();
  await assertStopped();
  for (const disk of disks) {
    const prior = priorFormal.get(disk.vmId);
    if (previous && !prior) throw invalid();
    formal.set(
      disk.vmId,
      await runtime.planRestoreIdentity(disk, signal, operationId, prior),
    );
  }

  const remainingStock = new Set(await stock.listFormalDiskIds(signal));
  const ledgerRoot = await privatePersonVmDirectory(
    join(configuration.root, '.preprovision-ledger'),
  );
  const updates: Update[] = previous?.updates ?? [];
  const staging = ledgerRoot && join(ledgerRoot, '.stage-' + operationId);
  if (previous) {
    for (const [ref, prior] of previous.stock) {
      if (!remainingStock.delete(ref) || !prior) throw invalid();
      stockPlans.set(
        ref,
        await stock.planRestoreIdentity(
          { vmId: ref, tier: 'warm' },
          signal,
          operationId,
          prior,
        ),
      );
    }
  } else {
    const ledger = new DiskPoolLedger(configuration.root);
    const snapshot = await ledger.read(signal, true);
    const byRef = new Map<string, Plan>();
    for (const [vmId, claim] of snapshot.bound) {
      const plan = formal.get(vmId);
      if (!plan) continue; // historical claim whose disk has since been purged
      if (
        plan.original.poolClaimId !== claim.intent.id ||
        plan.original.poolSource !== claim.source
      )
        throw invalid();
      byRef.set(claim.ref, plan);
    }
    for (const [vmId, plan] of formal)
      if (plan.original.poolClaimId && !snapshot.bound.has(vmId))
        throw invalid();
    for (const { entry } of snapshot.slots) {
      if (
        !entry ||
        ['bound', 'retired', 'released-before-write'].includes(entry.state)
      )
        continue;
      if (
        entry.state !== 'ready' ||
        !remainingStock.delete(entry.ref) ||
        byRef.has(entry.ref)
      )
        throw invalid();
      const plan = await stock.planRestoreIdentity(
        { vmId: entry.ref, tier: 'warm' },
        signal,
        operationId,
      );
      stockPlans.set(entry.ref, plan);
      byRef.set(entry.ref, plan);
    }
    if (ledgerRoot)
      for (const name of await readdir(ledgerRoot)) {
        signal.throwIfAborted();
        if (name.startsWith('.stage-')) throw invalid();
        if (!/^[0-2]\.\d+\.json$/.test(name)) continue;
        const before = await readFile(join(ledgerRoot, name), 'utf8');
        const entry = JSON.parse(before);
        const plan = byRef.get(entry.ref);
        if (!plan || typeof entry.proof !== 'string') continue;
        const proof = JSON.parse(entry.proof);
        const original = readStockFileReceipts(proof);
        if (!matchesStockManifest(plan.original, original.image, true))
          throw invalid();
        updates.push({
          name,
          before,
          next: JSON.stringify({
            ...entry,
            proof: JSON.stringify({
              ...proof,
              image: plan.imageReceipt,
              key: plan.keyReceipt,
            }),
          }),
        });
      }
  }
  if (remainingStock.size) throw invalid();
  for (const { name, before, next } of updates) {
    if (!ledgerRoot || !/^[0-2]\.\d+\.json$/.test(name)) throw invalid();
    const path = join(ledgerRoot, name);
    const info = await lstat(path);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o777) !== 0o600
    )
      throw invalid();
    const current = await readFile(path, 'utf8');
    if (current !== next && (verifyOnly || current !== before)) throw invalid();
  }
  if (verifyOnly) {
    if (
      [...formal.values(), ...stockPlans.values()].some((plan) => !plan.rebound)
    )
      throw invalid();
    if (ledgerRoot) {
      if (
        (await readdir(ledgerRoot)).some((name) => name.startsWith('.stage-'))
      )
        throw invalid();
      await new DiskPoolLedger(configuration.root).read(signal, true);
    }
    await assertStopped();
    return { formal, runtime };
  }
  if (!previous) {
    for (const disk of disks)
      await restore.prepareFormal(disk, formal.get(disk.vmId)!);
    await assertStopped();
    await recordRestoredDiskJournal(journal, {
      version: 1,
      scope,
      updates,
      formal: [...formal].map(([id, plan]) => [id, identity(plan)]),
      stock: [...stockPlans].map(([id, plan]) => [id, identity(plan)]),
    } satisfies Inventory);
  }
  await assertStopped();
  for (const plan of [...formal.values(), ...stockPlans.values()])
    await plan.apply();
  for (const { name, before, next } of updates) {
    const path = join(ledgerRoot!, name);
    if ((await readFile(path, 'utf8')) === next) continue;
    await publish(path, staging!, next, async () => {
      signal.throwIfAborted();
      if (before !== (await readFile(path, 'utf8'))) throw invalid();
    });
  }
  if (staging) {
    await rm(staging, { force: true });
    await syncDiskPoolDirectory(ledgerRoot!);
    await new DiskPoolLedger(configuration.root).read(signal, true);
  }
  for (const disk of disks) {
    const seen = await runtime.inspect(disk.vmId, signal);
    if (seen.state !== 'ready' || seen.disk.tier !== disk.tier) throw invalid();
  }
  await assertStopped();
  return { formal, runtime };
}
