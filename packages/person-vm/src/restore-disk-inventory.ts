import { PersonVmLaunchMemoryMiBSchema, UuidSchema } from '@allrice/contracts';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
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

import {
  retainedMicrosandboxConfigurationBytes,
  type RetainedMicrosandboxConfiguration,
} from './microsandbox.ts';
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
  contents: string | Uint8Array,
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

type RestoreVmScope = Pick<
  PersonVmBinding,
  'vmId' | 'personId' | 'organizationId'
>;
type MountLayout = { sourceMount: string; targetMount: string };
type MicrosandboxLayout = MountLayout & {
  source: RetainedMicrosandboxConfiguration;
  target: RetainedMicrosandboxConfiguration;
};
export type RestoredDiskDocumentProof = Readonly<{
  original: string;
  rebound: string;
}>;
type RetainedDiskDocument = {
  path: string;
  bytes: Buffer;
  replacement: string | Uint8Array;
};
type RebindDocument = {
  proof: RestoredDiskDocumentProof;
  verifyOnly: boolean;
  assertStopped(): Promise<void>;
};

const documentDigest = (value: Uint8Array | string) =>
  createHash('sha256').update(value).digest('hex');

function documentProof({ bytes, replacement }: RetainedDiskDocument) {
  return {
    original: documentDigest(bytes),
    rebound: documentDigest(replacement),
  };
}

async function rebindDocument(
  read: () => Promise<RetainedDiskDocument>,
  { proof, verifyOnly, assertStopped }: RebindDocument,
) {
  const { path, bytes, replacement } = await read();
  const current = documentDigest(bytes);
  if (documentDigest(replacement) !== proof.rebound) throw invalid();
  if (current === proof.rebound) {
    if (!verifyOnly) await syncDiskPoolDirectory(dirname(path));
    return;
  }
  if (verifyOnly || current !== proof.original) throw invalid();
  await publish(path, path + '.allrice-restore.tmp', replacement, async () => {
    await assertStopped();
    if (documentDigest((await read()).bytes) !== proof.original)
      throw invalid();
  });
  if (documentDigest((await read()).bytes) !== proof.rebound) throw invalid();
}

async function readRootDisk(
  mount: string,
  scope: RestoreVmScope,
  layout: MountLayout,
  signal: AbortSignal,
  allowRebound: boolean,
): Promise<RetainedDiskDocument> {
  const { bytes, value, layer, relative, statePath } =
    await inspectRetainedRootDisk(
      mount,
      allowRebound
        ? [layout.sourceMount, layout.targetMount]
        : [layout.sourceMount],
      scope,
      signal,
    );
  return {
    path: statePath,
    bytes,
    replacement:
      layout.sourceMount === layout.targetMount
        ? bytes
        : JSON.stringify({
            ...value,
            layers: [
              {
                ...layer,
                path: join(layout.targetMount, relative, 'rootfs.raw'),
              },
            ],
          }),
  };
}

export async function observeRestoredRootDisk(
  mount: string,
  scope: RestoreVmScope,
  layout: MountLayout,
  signal: AbortSignal,
) {
  return documentProof(await readRootDisk(mount, scope, layout, signal, false));
}

export function rebindRestoredRootDisk(
  input: RebindDocument & {
    mount: string;
    scope: RestoreVmScope;
    layout: MountLayout;
    signal: AbortSignal;
  },
) {
  const { mount, scope, layout, signal } = input;
  return rebindDocument(
    () => readRootDisk(mount, scope, layout, signal, true),
    input,
  );
}

function previousMicrosandboxConfiguration(
  source: RetainedMicrosandboxConfiguration,
  recordedBinary: unknown,
) {
  if (typeof recordedBinary !== 'string') return;
  const sourceRoot = dirname(dirname(dirname(source.binary)));
  const recordedRoot = dirname(dirname(dirname(recordedBinary)));
  const releases = dirname(sourceRoot);
  // A never-restarted VM can retain the native paths of a prior release.
  // Authenticate their common namespace and basenames without opening them.
  const library = basename(source.libkrunfw);
  if (
    basename(releases) !== 'releases' ||
    dirname(recordedRoot) !== releases ||
    !/^[a-f0-9]{64}$/.test(basename(recordedRoot)) ||
    !/^[a-f0-9]{64}$/.test(basename(sourceRoot)) ||
    source.binary !== join(sourceRoot, 'native/bin/msb') ||
    source.libkrunfw !== join(sourceRoot, 'native/lib', library) ||
    source.agentd !== join(sourceRoot, 'native/bin/agentd') ||
    recordedBinary !== join(recordedRoot, 'native/bin/msb')
  )
    return;
  return {
    ...source,
    binary: recordedBinary,
    libkrunfw: join(recordedRoot, 'native/lib', library),
    agentd: join(recordedRoot, 'native/bin/agentd'),
  };
}

async function readMicrosandboxConfig(
  mount: string,
  vmId: string,
  layout: MicrosandboxLayout,
  signal: AbortSignal,
  allowRebound: boolean,
): Promise<RetainedDiskDocument> {
  signal.throwIfAborted();
  if (layout.source.rootDiskGiB !== layout.target.rootDiskGiB) throw invalid();
  const id = UuidSchema.parse(vmId);
  const path = join(mount, 'msb-config.json');
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const [stat, volume] = await Promise.all([file.stat(), lstat(mount)]);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o7777) !== 0o600 ||
      stat.uid !== process.getuid?.() ||
      stat.dev !== volume.dev ||
      stat.size > 64 * 1024 ||
      (await realpath(path)) !== path
    )
      throw invalid();
    const bytes = await file.readFile({ signal });
    if (bytes.length !== stat.size) throw invalid();
    const saved = JSON.parse(bytes.toString());
    const memory = PersonVmLaunchMemoryMiBSchema.parse(
      saved?.sandbox_defaults?.memory_mib,
    );
    const configuration = (
      native: RetainedMicrosandboxConfiguration,
      location: string,
    ) =>
      retainedMicrosandboxConfigurationBytes(
        native,
        join(native.socketRoot, id),
        join(location, 'microsandbox'),
        memory,
      );
    const matches = (expected: string) => bytes.equals(Buffer.from(expected));
    const replacement = configuration(layout.target, layout.targetMount);
    if (
      !matches(configuration(layout.source, layout.sourceMount)) &&
      !(allowRebound && matches(replacement))
    ) {
      const previous = previousMicrosandboxConfiguration(
        layout.source,
        saved?.paths?.msb,
      );
      if (!previous || !matches(configuration(previous, layout.sourceMount)))
        throw invalid();
    }
    return { path, bytes, replacement };
  } finally {
    await file.close();
  }
}

export async function observeRestoredMicrosandboxConfig(
  mount: string,
  vmId: string,
  layout: MicrosandboxLayout,
  signal: AbortSignal,
) {
  return documentProof(
    await readMicrosandboxConfig(mount, vmId, layout, signal, false),
  );
}

export function rebindRestoredMicrosandboxConfig(
  input: RebindDocument & {
    mount: string;
    vmId: string;
    layout: MicrosandboxLayout;
    signal: AbortSignal;
  },
) {
  const { mount, vmId, layout, signal } = input;
  return rebindDocument(
    () => readMicrosandboxConfig(mount, vmId, layout, signal, true),
    input,
  );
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
