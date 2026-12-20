import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { PersonVmBinding } from './contract.ts';
import type { ApfsPersonVmDisk, PersonDisk } from './encrypted-disk.ts';
import { syncDiskPoolDirectory } from './disk-pool-ledger.ts';
import { READONLY_ARTIFACT_REFERENCE } from './readonly-artifact.ts';
import {
  replaceResignMounts,
  resumableMountRecord,
  withResignCatalog,
  type ResignMountRecord,
} from './resign-catalog.ts';
import { assertStoppedResignWebEndpoints } from './web-endpoints.ts';
import {
  personVmResignSystemDisk,
  resignSystemDiskPending,
  type ResignSystemDisk,
  type SystemDiskProof,
} from './resign-system-disk.ts';

type Scope = Pick<PersonVmBinding, 'vmId' | 'personId' | 'organizationId'>;
type Backing = { volumeUuid: string; inode: string };
type MountedBacking = Backing & { legacyDevice?: string; device: string };
type VerifySeal = (
  reference: unknown,
  mount: string,
  backing: MountedBacking,
) => Promise<void>;
type FileRevision = Readonly<{
  reference: string;
  digest: string;
  mounts: ResignMountRecord;
  mountDigest: string;
}>;
type Receipt = Readonly<{
  version: 1;
  state: 'prepared';
  operationId: string;
  scope: Scope;
  backing: Backing;
  nativeName: string;
  storageDigest: string;
  workDigest: string;
  original: FileRevision;
  candidate: FileRevision;
  systemDisk?: {
    original: SystemDiskProof;
    candidate: SystemDiskProof;
    rollbackJournalContract?: number;
  };
}>;

export type PersonVmResignRequest = Readonly<{
  phase: 'stopped';
  operationId: string;
  scope: Scope;
  tier: PersonDisk['tier'];
  originalDigest: string;
  imageInode: string;
  signal: AbortSignal;
  /** Held across the operation by the stopped release owner. */
  assertStopped(): Promise<void>;
  /** Select the stopped sandbox from its retained Host configuration. */
  readNativeName(mount: string): Promise<string>;
  readSystemDisk?(mount: string): Promise<string>;
  /** Prove the actual work disk and approved native storage on this mount. */
  readStorage(
    mount: string,
    original: unknown,
    backing: MountedBacking,
  ): Promise<{ storageDigest: string; workDigest: string }>;
  original: { controlsHost: string; verify: VerifySeal };
  candidate?: {
    controlsHost: string;
    systemDisk?: ResignSystemDisk;
    rollbackJournalContract?: number;
    prepare: (
      original: unknown,
      mount: string,
      backing: MountedBacking,
    ) => Promise<unknown>;
    verify: VerifySeal;
  };
}>;

const maxSeal = 1024 * 1024;
const maxReceipt = 8 * maxSeal;
const resignOperationId =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sha = (bytes: Uint8Array) =>
  'sha256:' + createHash('sha256').update(bytes).digest('hex');

function requireResign(condition: unknown, code: string): asserts condition {
  if (!condition) throw Error('vm_resign_' + code);
}

async function privateBytes(
  path: string,
  limit: number,
  device: bigint,
  signal: AbortSignal,
  optional = false,
) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (optional && error.code === 'ENOENT') return null;
    throw error;
  });
  if (!file) return null;
  try {
    const stat = await file.stat({ bigint: true });
    requireResign(
      stat.isFile() &&
        stat.dev === device &&
        stat.nlink === 1n &&
        stat.uid === BigInt(process.getuid?.() ?? -1) &&
        (stat.mode & 0o7777n) === 0o600n &&
        stat.size > 0n &&
        stat.size <= BigInt(limit),
      'private_file',
    );
    const bytes = await file.readFile({ signal });
    requireResign(BigInt(bytes.length) === stat.size, 'private_file');
    return bytes;
  } finally {
    await file.close();
  }
}

function referenceBytes(revision: FileRevision) {
  const bytes = Buffer.from(revision.reference, 'base64');
  requireResign(
    bytes.length <= maxSeal && sha(bytes) === revision.digest,
    'receipt_digest',
  );
  return bytes;
}

function makeRevision(
  reference: Buffer,
  mounts: ResignMountRecord,
): FileRevision {
  return {
    reference: reference.toString('base64'),
    digest: sha(reference),
    mounts,
    mountDigest: sha(Buffer.from(JSON.stringify(mounts))),
  };
}

async function replaceBytes(
  path: string,
  staging: string,
  bytes: Buffer,
  guard: () => Promise<void>,
) {
  await rm(staging, { force: true });
  const file = await open(staging, 'wx', 0o600);
  try {
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await guard();
    await rename(staging, path);
    await syncDiskPoolDirectory(dirname(path));
  } finally {
    await rm(staging, { force: true });
  }
}

async function hasStaging(...paths: string[]) {
  const found = await Promise.all(
    paths.map((path) =>
      lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      }),
    ),
  );
  return found.some(Boolean);
}

/** Reclaim a verified boot's obsolete rollback files after journal activation. */
export async function finalizePersonVmResignSystemDisk(
  home: string,
  nativeName: string,
  scope: Scope,
  systemDisk: string,
  highWater: number,
  signal: AbortSignal,
) {
  if (!Number.isSafeInteger(highWater) || highWater < 2) return;
  const systemDirectory = dirname(systemDisk);
  if (
    systemDisk !== join(home, 'sandboxes', nativeName, 'rootfs.raw') ||
    (await realpath(systemDirectory)) !== systemDirectory
  )
    return;
  const device = (await lstat(home, { bigint: true })).dev;
  const pending = join(home, resignSystemDiskPending);
  if (await hasStaging(pending)) return;
  const activeSealPath = join(home, READONLY_ARTIFACT_REFERENCE);
  const activeSeal = await privateBytes(
    activeSealPath,
    maxSeal,
    device,
    signal,
  );
  if (!activeSeal) return;
  const digest = sha(activeSeal);
  for (const name of await readdir(home)) {
    const operation = /^\.allrice-dsh-resign-(.*)\.json$/.exec(name)?.[1];
    if (!operation || !resignOperationId.test(operation)) continue;
    const receiptPath = join(home, name);
    const bytes = await privateBytes(
      receiptPath,
      maxReceipt,
      device,
      signal,
      true,
    );
    if (!bytes) continue;
    const receipt = JSON.parse(bytes.toString()) as Receipt;
    const previous = receipt.systemDisk?.rollbackJournalContract;
    if (
      receipt.version !== 1 ||
      receipt.state !== 'prepared' ||
      receipt.operationId !== operation ||
      receipt.nativeName !== nativeName ||
      receipt.scope.vmId !== scope.vmId ||
      receipt.scope.personId !== scope.personId ||
      receipt.scope.organizationId !== scope.organizationId ||
      receipt.candidate.digest !== digest ||
      receipt.original.digest === digest ||
      !activeSeal.equals(referenceBytes(receipt.candidate)) ||
      previous === undefined ||
      !Number.isSafeInteger(previous) ||
      previous < 1 ||
      previous >= highWater
    )
      continue;
    const backup = join(
      systemDirectory,
      '.allrice-system-disk-' + operation + '.raw',
    );
    if (
      await hasStaging(
        backup + '.tmp',
        receiptPath + '.tmp',
        receiptPath + '.seal.tmp',
      )
    )
      continue;
    const stat = await lstat(backup, { bigint: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      },
    );
    if (stat)
      requireResign(
        stat.isFile() &&
          stat.dev === device &&
          stat.nlink === 1n &&
          stat.uid === BigInt(process.getuid?.() ?? -1) &&
          (stat.mode & 0o022n) === 0n &&
          stat.size === BigInt(receipt.systemDisk!.original.bytes),
        'backup_identity',
      );
    signal.throwIfAborted();
    if (
      (await hasStaging(pending)) ||
      !(await privateBytes(activeSealPath, maxSeal, device, signal))?.equals(
        activeSeal,
      )
    )
      return;
    if (stat)
      await personVmResignSystemDisk(
        systemDisk,
        operation,
        device,
        signal,
      ).discardBackup();
    // Keep the journal until the backup unlink is durable. A later start
    // can finish cleaning an operation whose backup is already absent.
    await rm(receiptPath, { force: true });
    await syncDiskPoolDirectory(home);
  }
}

export function createPersonVmResignSwitchover(
  disks: Pick<ApfsPersonVmDisk, 'withResignMount'>,
) {
  async function run(
    action: 'prepare' | 'apply' | 'rollback' | 'inspect' | 'inspectOriginal',
    input: PersonVmResignRequest,
    planned?: Receipt,
  ) {
    const { scope, operationId, signal, candidate } = input;
    requireResign(resignOperationId.test(operationId), 'operation_id');
    const disk = { vmId: scope.vmId, tier: input.tier };
    const writable = action === 'apply' || action === 'rollback';
    const guard = async () => {
      requireResign(input.phase === 'stopped', 'writer_open');
      signal.throwIfAborted();
      await input.assertStopped();
      signal.throwIfAborted();
    };
    await guard();
    return disks.withResignMount(
      disk,
      operationId,
      writable,
      signal,
      async (mount, image, receipt) => {
        const { volumeUuid, inode } = receipt;
        const backing = { volumeUuid, inode };
        const custody = { ...receipt, device: image.device };
        requireResign(
          image.inode === input.imageInode && inode === image.inode,
          'image_identity',
        );
        const device = (await lstat(mount, { bigint: true })).dev;
        const home = join(mount, 'microsandbox');
        const directory = await lstat(home, { bigint: true });
        requireResign(
          directory.isDirectory() &&
            directory.dev === device &&
            directory.uid === BigInt(process.getuid?.() ?? -1) &&
            (directory.mode & 0o7777n) === 0o700n &&
            (await realpath(home)) === home,
          'native_home',
        );
        const path = join(home, READONLY_ARTIFACT_REFERENCE);
        const backup = join(
          home,
          '.allrice-dsh-resign-' + operationId + '.json',
        );
        const staging = backup + '.tmp';
        const sealStage = backup + '.seal.tmp';
        const pendingPath = join(home, resignSystemDiskPending);
        const disabledSeal = Buffer.from(
          JSON.stringify({ resignPending: operationId }),
        );
        const pending = await privateBytes(
          pendingPath,
          36,
          device,
          signal,
          true,
        );
        if (action === 'inspectOriginal')
          requireResign(
            !pending && !(await hasStaging(backup, staging, sealStage)),
            'unexpected_receipt',
          );
        const bytes = (await privateBytes(path, maxSeal, device, signal))!;
        const saved = await privateBytes(
          backup,
          maxReceipt,
          device,
          signal,
          true,
        );
        const durable: Receipt | undefined = saved
          ? JSON.parse(saved.toString('utf8'))
          : undefined;
        requireResign(
          !pending || (durable && pending.toString('utf8') === operationId),
          'system_disk_pending',
        );
        if (saved) {
          requireResign(
            durable?.version === 1 &&
              durable.state === 'prepared' &&
              durable.operationId === operationId &&
              isDeepStrictEqual(durable.scope, scope) &&
              isDeepStrictEqual(durable.backing, backing) &&
              durable.original.digest === input.originalDigest,
            'receipt_identity',
          );
          for (const revision of [durable.original, durable.candidate]) {
            referenceBytes(revision);
            const record = resumableMountRecord(revision.mounts);
            requireResign(
              sha(Buffer.from(JSON.stringify(record))) === revision.mountDigest,
              'receipt_digest',
            );
          }
        } else {
          requireResign(sha(bytes) === input.originalDigest, 'original_digest');
        }
        const originalBytes = durable
          ? referenceBytes(durable.original)
          : bytes;
        const original = JSON.parse(originalBytes.toString('utf8'));
        requireResign(
          original?.vmId === scope.vmId &&
            original.personId === scope.personId &&
            (original.launch
              ? original.organizationId === scope.organizationId
              : original.organizationId === undefined),
          'vm_identity',
        );
        await input.original.verify(original, mount, custody);
        const nativeName = await input.readNativeName(mount);
        requireResign(
          nativeName === 'allrice-' + scope.vmId ||
            nativeName === 'allrice-' + scope.vmId + '-web',
          'native_name',
        );
        const readMounts = () =>
          withResignCatalog(mount, nativeName, false, (catalog) =>
            catalog.read(),
          );
        const currentMounts = await readMounts();
        const current = makeRevision(bytes, currentMounts);
        const originalMounts = durable?.original.mounts ?? currentMounts;
        replaceResignMounts(
          originalMounts,
          original,
          original,
          input.original.controlsHost,
          input.original.controlsHost,
        );
        await assertStoppedResignWebEndpoints(
          home,
          scope,
          nativeName,
          JSON.parse(originalMounts.config),
        );
        if (currentMounts.config !== originalMounts.config)
          await assertStoppedResignWebEndpoints(
            home,
            scope,
            nativeName,
            JSON.parse(currentMounts.config),
          );

        if (action === 'inspectOriginal')
          return { status: 'original' as const, digest: current.digest };

        const verifyStorage = () => input.readStorage(mount, original, custody);
        const storage = await verifyStorage();
        const { storageDigest, workDigest } = storage;
        const newSystemDisk = candidate?.systemDisk;
        let systemDisk: ReturnType<typeof personVmResignSystemDisk> | undefined;
        if (durable?.systemDisk || newSystemDisk) {
          requireResign(input.readSystemDisk, 'system_disk_layout');
          systemDisk = personVmResignSystemDisk(
            await input.readSystemDisk(mount),
            operationId,
            device,
            signal,
          );
        }
        let intent = durable;
        if (candidate && (action === 'prepare' || action === 'apply')) {
          const replacement = await candidate.prepare(original, mount, custody);
          await candidate.verify(replacement, mount, custody);
          const next = makeRevision(
            isDeepStrictEqual(original, replacement)
              ? originalBytes
              : Buffer.from(JSON.stringify(replacement)),
            replaceResignMounts(
              originalMounts,
              original,
              replacement,
              input.original.controlsHost,
              candidate.controlsHost,
              Boolean(newSystemDisk),
            ),
          );
          referenceBytes(next);
          intent = {
            version: 1,
            state: 'prepared',
            scope,
            operationId,
            backing,
            nativeName,
            storageDigest,
            workDigest,
            original: makeRevision(originalBytes, originalMounts),
            candidate: next,
            ...(newSystemDisk && {
              systemDisk: {
                original:
                  durable?.systemDisk?.original ??
                  (await systemDisk!.observeOriginal()),
                candidate: {
                  bytes: newSystemDisk.bytes,
                  sha256: newSystemDisk.sha256,
                },
                ...(candidate.rollbackJournalContract !== undefined && {
                  rollbackJournalContract: candidate.rollbackJournalContract,
                }),
              },
            }),
          };
          requireResign(
            !durable || isDeepStrictEqual(durable, intent),
            'candidate_changed',
          );
          requireResign(
            !planned || isDeepStrictEqual(planned, intent),
            'prepared_evidence_changed',
          );
        }
        if (!intent) {
          requireResign(
            action !== 'apply' && action !== 'prepare',
            'candidate_missing',
          );
          if (writable) {
            await guard();
            await rm(staging, { force: true });
            await rm(sealStage, { force: true });
            await syncDiskPoolDirectory(home);
          }
          return {
            status: 'original' as const,
            digest: current.digest,
            stagePending: !writable && (await hasStaging(staging, sealStage)),
          };
        }
        requireResign(
          intent.nativeName === nativeName &&
            intent.storageDigest === storageDigest,
          'storage_changed',
        );
        const isOldSeal = current.digest === intent.original.digest;
        const isNewSeal = current.digest === intent.candidate.digest;
        const sealDisabled = Boolean(
          pending && intent.systemDisk && bytes.equals(disabledSeal),
        );
        const isOldMounts = isDeepStrictEqual(
          currentMounts,
          intent.original.mounts,
        );
        const isNewMounts = isDeepStrictEqual(
          currentMounts,
          intent.candidate.mounts,
        );
        if (intent.systemDisk) {
          for (const proof of [
            intent.systemDisk.original,
            intent.systemDisk.candidate,
          ]) {
            requireResign(
              Number.isSafeInteger(proof.bytes) &&
                proof.bytes > 0 &&
                /^[a-f0-9]{64}$/.test(proof.sha256),
              'system_disk_receipt',
            );
          }
          requireResign(
            intent.systemDisk.original.bytes >=
              intent.systemDisk.candidate.bytes,
            'system_disk_size',
          );
          if (await systemDisk!.hasBackup()) {
            await systemDisk!.verifyBackup(intent.systemDisk.original);
          } else {
            requireResign(
              pending || (isOldSeal && isOldMounts),
              'system_disk_backup',
            );
            requireResign(
              isDeepStrictEqual(
                await systemDisk!.observeOriginal(),
                intent.systemDisk.original,
              ),
              'system_disk_changed',
            );
          }
        } else requireResign(!pending, 'system_disk_receipt');
        requireResign(
          (isOldSeal || isNewSeal || sealDisabled) &&
            (isOldMounts || isNewMounts),
          'unknown_revision',
        );
        const status =
          !pending && isOldSeal && isOldMounts
            ? ('original' as const)
            : !pending && isNewSeal && isNewMounts
              ? ('applied' as const)
              : ('interrupted' as const);
        if (!writable)
          return {
            status,
            digest: current.digest,
            intent,
            stagePending:
              (await hasStaging(staging, sealStage)) ||
              Boolean(await systemDisk?.stagePending()) ||
              (status === 'original' && Boolean(await systemDisk?.hasBackup())),
          };
        const target = action === 'apply' ? intent.candidate : intent.original;
        const targetBytes = referenceBytes(target);
        if (
          !durable &&
          action === 'apply' &&
          !isDeepStrictEqual(current, target)
        ) {
          await replaceBytes(
            backup,
            staging,
            Buffer.from(JSON.stringify(intent)),
            guard,
          );
        }
        const systemProof = intent.systemDisk;
        const replacingSystem = Boolean(
          systemProof &&
          (action === 'apply' || pending || status !== 'original'),
        );
        if (systemProof && replacingSystem) {
          if (action === 'apply') {
            requireResign(newSystemDisk, 'system_disk_candidate');
            await systemDisk!.backUp(systemProof.original, guard);
          }
          // Prevent a Host start from admitting a mixed root, catalog and seal.
          if (!pending)
            await replaceBytes(
              pendingPath,
              staging,
              Buffer.from(operationId),
              guard,
            );
          // Older hosts do not check the pending marker. Until the new catalog
          // and root are durable, neither generation can verify this seal.
          if (!sealDisabled)
            await replaceBytes(path, sealStage, disabledSeal, guard);
          await systemDisk!.replace(
            systemProof.original,
            action === 'apply' ? newSystemDisk : undefined,
            guard,
          );
          await systemDisk!.verifyReplacement(
            action === 'apply' ? systemProof.candidate : systemProof.original,
            systemProof.original.bytes,
          );
        }
        if (!isDeepStrictEqual(currentMounts, target.mounts)) {
          await guard();
          await withResignCatalog(mount, nativeName, true, (catalog) =>
            catalog.replace(currentMounts, target.mounts),
          );
        }
        if (replacingSystem || current.digest !== target.digest)
          await replaceBytes(path, sealStage, targetBytes, guard);
        const actual = (await privateBytes(path, maxSeal, device, signal))!;
        requireResign(
          actual.equals(targetBytes) &&
            isDeepStrictEqual(await readMounts(), target.mounts) &&
            isDeepStrictEqual(await verifyStorage(), storage),
          'readback',
        );
        const verifyTarget =
          action === 'apply' ? candidate!.verify : input.original.verify;
        await verifyTarget(JSON.parse(actual.toString('utf8')), mount, custody);
        await assertStoppedResignWebEndpoints(
          home,
          scope,
          nativeName,
          JSON.parse(target.mounts.config),
        );
        await guard();
        if (systemProof) {
          await systemDisk!.clearStaging();
          if (action === 'rollback') await systemDisk!.discardBackup();
          await rm(pendingPath, { force: true });
        }
        await rm(staging, { force: true });
        await rm(sealStage, { force: true });
        await syncDiskPoolDirectory(home);
        return {
          status:
            action === 'apply' && !isDeepStrictEqual(intent.original, target)
              ? ('applied' as const)
              : ('original' as const),
          digest: target.digest,
          intent,
        };
      },
    );
  }
  return {
    prepare: (input: PersonVmResignRequest) => run('prepare', input),
    async apply(input: PersonVmResignRequest) {
      const prepared = await run('prepare', input);
      if (
        !prepared.stagePending &&
        (prepared.status === 'applied' ||
          (prepared.intent &&
            isDeepStrictEqual(
              prepared.intent.original,
              prepared.intent.candidate,
            )))
      )
        return prepared;
      try {
        return await run('apply', input, prepared.intent);
      } catch (error) {
        if (prepared.intent?.systemDisk && !input.signal.aborted) {
          try {
            await run('rollback', input);
          } catch (rollbackError) {
            throw new AggregateError(
              [error, rollbackError],
              'vm_resign_system_disk_rollback',
              { cause: error },
            );
          }
        }
        throw error;
      }
    },
    async rollback(input: PersonVmResignRequest) {
      const observed = await run('inspect', input);
      if (observed.status === 'original' && !observed.stagePending)
        return observed;
      return run('rollback', input);
    },
    inspect: (input: PersonVmResignRequest) => run('inspect', input),
    inspectOriginal: (input: PersonVmResignRequest) =>
      run('inspectOriginal', input),
  };
}
