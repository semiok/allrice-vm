import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type * as NativeCordis from '@deepseek-ai/cordis';
import type * as NativePersistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import type * as NativeSession from '@deepseek-ai/dsh-session';
import {
  DEntryGoalRoundReceiptSchema,
  DSH_INSTALLED_DISTRIBUTION,
  NATIVE_JOURNAL_CONTRACT,
} from '@allrice/contracts';
import {
  assertNativeJournalContractCovers,
  checkDshGenerationCompatibility,
  dEntryNativeRetentionManifest,
  dEntryRuntimeArtifactFromVerifiedGuest,
  getDatabase,
  inspectNativeContextCompatibility,
  nativeRootDigest,
  readAdmittedSteers,
  readDEntryCutoverState,
  readSteeredInto,
  readNativeJournalContractHighWater,
  readSealedPersonVmReleaseStorage,
  resolveDEntryNativeBirthDigest,
  type readDEntryNativeRetentionManifest,
} from '@allrice/database';
import {
  ACCOUNT_WORK_DISK_NAME,
  ApfsPersonVmDisk,
  FilePersonVmKeyStore,
  MicrosandboxPersonVm,
  PersonVmError,
  createRetainedGuestArtifactVerifier,
  readRetainedLegacyPersonVmRootDisk,
  readRetainedMicrosandboxConfiguration,
  readPersonVmWorkDiskFile,
} from '@allrice/person-vm';
import { parseProductionHostConfiguration } from '../person-vm/production-config.js';
import { verifyProductionPersonVmHostArtifacts } from '../person-vm/production-artifacts.js';
import { verifyProductionAccountLaunch } from '../person-vm/production-providers.js';
import {
  assertProductionHostMemoryCapacity,
  assertProductionLaunchMemoryBudget,
  createProductionLaunchProfiles,
} from '../person-vm/production-launch-profile.js';
import {
  parseNativeScheduleControlReference,
  verifyNativeOnceControlHistory,
} from '../native-schedule-once-loader.js';
import {
  indexNativeInboxAcceptances,
  isAdmittedSteer,
  matchesNativeRequest,
} from '../native-web/account-capabilities/native-proof.js';
import {
  checkRetiredDshNativeSettings,
  currentDshNativeControlArtifact,
  currentDshNativeLaunch,
} from './dsh-native-artifact.js';
import {
  configuredDshRuntimeRoot,
  employeePreviewStorageRoot,
} from './dsh/runtime-pool.js';
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence';
import type { KvFacet } from '@deepseek-ai/dsh-storage';
import type * as NativeDomain from '@deepseek-ai/dsh-storage-domain';
import type * as NativeWorkspace from '@deepseek-ai/dsh-workspace';
import { z } from 'zod';

type SnapshotInventory = ReturnType<typeof readDEntryNativeRetentionManifest>;
type VmSnapshot =
  NonNullable<SnapshotInventory> extends Map<string, infer Vm> ? Vm : never;
type ContextInventory = Awaited<
  ReturnType<typeof inspectNativeContextCompatibility>
>;
type DEntrySession =
  | ContextInventory['dEntrySessions'][number]
  | ContextInventory['dEntryLegacyRoots'][number];

const receiptId = z.string().min(1);
const receiptCursor = z.int().nonnegative();
const receiptOwner = z.object({ organizationId: z.uuid(), personId: z.uuid() });
const queueOwner = receiptOwner.extend({
  workspaceId: z.uuid(),
  employeeInstanceId: z.uuid(),
  threadId: z.uuid(),
});
const nativeQueuePrincipal = z.object({
  kind: z.literal('allrice-d-entry'),
  identity: queueOwner,
  scopeId: z.uuid().optional(),
});
const checkpointSource = z.object({
  operation: z.enum(['dispatch', 'resume']),
  attemptId: z.uuid(),
  messageId: receiptId,
  cursor: receiptCursor,
});
const receiptSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('fence'),
    executionId: z.uuid(),
    hostGeneration: z.uuid(),
    id: receiptId,
    cursor: receiptCursor,
    owner: receiptOwner,
  }),
  z.object({
    kind: z.literal('queue'),
    owner: queueOwner,
    id: receiptId,
    cursor: receiptCursor,
    source: z.enum(['prompt', 'schedule', 'delegation']),
    requestId: receiptId,
    scopeId: z.uuid().nullable(),
    operation: z.enum(['dispatch', 'resume']),
    attemptId: z.uuid(),
    legacyDelegation: z.boolean(),
    fenceMatched: z.boolean(),
    checkpointSource: checkpointSource.nullable(),
  }),
  z.object({
    kind: z.literal('steer'),
    owner: queueOwner,
    id: receiptId,
    cursor: receiptCursor,
    requestId: receiptId,
    scopeId: z.uuid(),
    taskId: z.uuid(),
    steeredInto: z.unknown(),
    admittedSteers: z.unknown(),
    targetMessageId: receiptId.nullable(),
  }),
  z.object({
    kind: z.literal('goal'),
    owner: queueOwner,
    executionId: z.uuid(),
    round: DEntryGoalRoundReceiptSchema,
  }),
]);

function checkNativeReceipts(
  session: DEntrySession,
  events: readonly NativeSession.SessionEvent[],
  inheritedEventCount: NativeSession.SessionLogOffset,
) {
  if (!session.receipts.length) return;
  const parsed = z.array(receiptSchema).safeParse(session.receipts);
  if (!parsed.success) throw Error('native_history_receipt');
  if (
    parsed.data.some(
      ({ owner }) =>
        owner.organizationId !== session.organizationId ||
        owner.personId !== session.personId ||
        ('workspaceId' in owner &&
          (session.parentNativeSessionId !== null ||
            owner.workspaceId !== session.workspaceId ||
            owner.employeeInstanceId !== session.employeeInstanceId ||
            owner.threadId !== session.threadId)),
    )
  )
    throw Error('native_history_scope');
  const goals = new Map<string, number>();
  const own = events.slice(inheritedEventCount);
  for (const fact of parsed.data) {
    if (fact.kind !== 'goal') continue;
    const { scope, messageId, cursor, nativeTurn, nativeTurnStartSequence } =
      fact.round;
    const input = own[cursor - inheritedEventCount];
    const start = own[nativeTurnStartSequence - inheritedEventCount];
    if (
      scope.executionId !== fact.executionId ||
      scope.host.vmId !== session.vmId ||
      scope.host.organizationId !== session.organizationId ||
      scope.host.personId !== session.personId ||
      scope.nativeSessionId !== session.nativeSessionId ||
      scope.employeeInstanceId !== session.employeeInstanceId ||
      input?.type !== 'user/message' ||
      input.seq !== cursor ||
      input.data.id !== messageId ||
      input.data.source.kind !== 'goal' ||
      input.data.source.goalId !== fact.round.goalId ||
      input.data.source.revision !== fact.round.revision ||
      input.data.source.round !== fact.round.round ||
      start?.type !== 'turn/start' ||
      start.data.turn !== nativeTurn ||
      start.seq !== nativeTurnStartSequence ||
      start.seq >= cursor ||
      own
        .slice(
          start.seq - inheritedEventCount + 1,
          cursor - inheritedEventCount,
        )
        .some(
          (event) => event.type === 'turn/start' || event.type === 'turn/end',
        )
    )
      throw Error('native_history_goal_receipt');
    goals.set(messageId, cursor);
  }
  const findAcceptance = indexNativeInboxAcceptances({
    events,
    inheritedEventCount,
  });
  for (const fact of parsed.data) {
    if (fact.kind === 'goal') continue;
    const source =
      fact.kind === 'queue'
        ? fact.source
        : fact.kind === 'steer'
          ? 'prompt'
          : 'recovery';
    const checkpoint = fact.kind === 'queue' ? fact.checkpointSource : null;
    const checkpointScope =
      fact.kind === 'queue' &&
      !fact.legacyDelegation &&
      checkpoint?.operation === 'dispatch'
        ? checkpoint.attemptId
        : undefined;
    if (
      fact.kind === 'queue' &&
      fact.operation === 'resume' &&
      (!fact.fenceMatched ||
        (checkpoint &&
          (checkpoint.messageId !== fact.id ||
            checkpoint.cursor !== fact.cursor ||
            (fact.scopeId &&
              checkpointScope &&
              fact.scopeId !== checkpointScope))))
    )
      throw Error('native_history_resume_receipt');
    if (
      fact.kind === 'queue' &&
      (!fact.fenceMatched ||
        (fact.source === 'delegation' &&
          fact.operation === 'dispatch' &&
          !fact.legacyDelegation &&
          fact.scopeId !== fact.attemptId))
    )
      throw Error('native_history_receipt');
    const scopeId =
      fact.kind === 'fence' ? undefined : (fact.scopeId ?? checkpointScope);
    const wanted =
      fact.kind === 'fence'
        ? {}
        : { requestId: fact.requestId, ...(scopeId && { scopeId }) };
    const acceptance = findAcceptance({
      source,
      messageId: fact.id,
      ...wanted,
      ...(fact.kind === 'steer' && { steered: true }),
      ...(fact.kind === 'queue' &&
        fact.operation === 'dispatch' &&
        (fact.source === 'prompt' ||
          (fact.source === 'delegation' && !fact.legacyDelegation)) && {
          requireSplice: true,
        }),
    });
    const first =
      acceptance?.cursor ??
      (fact.kind === 'fence' ? goals.get(fact.id) : undefined);
    if (
      first === undefined ||
      fact.cursor > (own.at(-1)?.seq ?? -1) ||
      (fact.kind === 'fence' ? first > fact.cursor : first !== fact.cursor) ||
      (fact.kind === 'steer' &&
        (!acceptance ||
          acceptance.occurrences.some(
            ({ message }) =>
              !fact.targetMessageId ||
              !isAdmittedSteer(message, fact, fact.targetMessageId),
          ) ||
          !hasMatchingSteerAdmission(fact)))
    )
      throw Error(
        fact.kind === 'steer'
          ? 'native_history_steer_receipt'
          : 'native_history_receipt',
      );
    if (!acceptance) continue;
    const sourceRecord = acceptance.message.source;
    for (const { message } of acceptance.occurrences) {
      const observed = message.source;
      if (observed?.kind !== sourceRecord?.kind)
        throw Error('native_history_principal');
      if (observed?.kind !== 'user') continue;
      const principal = nativeQueuePrincipal.safeParse(
        'principal' in observed ? observed.principal : undefined,
      );
      if (
        !principal.success ||
        !matchesNativeRequest(observed, wanted) ||
        (fact.kind === 'queue' &&
          fact.source !== 'schedule' &&
          !principal.data.scopeId) ||
        Object.entries(principal.data.identity).some(
          ([key, value]) =>
            session[key as keyof typeof principal.data.identity] !== value,
        )
      )
        throw Error('native_history_principal');
      if (sourceRecord?.kind === 'user' && 'rpcId' in sourceRecord) {
        const original = nativeQueuePrincipal.safeParse(
          'principal' in sourceRecord ? sourceRecord.principal : undefined,
        );
        if (
          !original.success ||
          !matchesNativeRequest(observed, {
            requestId: sourceRecord.rpcId,
            scopeId: original.data.scopeId,
          }) ||
          original.data.scopeId !== principal.data.scopeId
        )
          throw Error('native_history_principal');
      }
    }
  }
}

function hasMatchingSteerAdmission(fact: {
  taskId: string;
  requestId: string;
  scopeId: string;
  id: string;
  cursor: number;
  steeredInto: unknown;
  admittedSteers: unknown;
}) {
  const receipt = readSteeredInto({ steeredInto: fact.steeredInto });
  return (
    receipt?.messageId === fact.id &&
    receipt.cursor === fact.cursor &&
    readAdmittedSteers({ admittedSteers: fact.admittedSteers }).some(
      ({ taskId, requestId, scopeId }) =>
        taskId === fact.taskId &&
        requestId === fact.requestId &&
        scopeId === fact.scopeId,
    )
  );
}

const readOnlyRegular =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

async function checkedStat(path: string) {
  if ((await realpath(path)) !== path) throw Error('vm_storage_symlink');
  const stat = await lstat(path, { bigint: true });
  if (!stat.isFile() && !stat.isDirectory()) throw Error('vm_storage_type');
  return stat;
}

async function fileDigest(path: string) {
  const hash = createHash('sha256');
  const file = await open(path, readOnlyRegular);
  try {
    if (!(await file.stat()).isFile()) throw Error('vm_storage_type');
    for await (const chunk of file.createReadStream({ autoClose: false }))
      hash.update(chunk);
  } finally {
    await file.close();
  }
  return 'sha256:' + hash.digest('hex');
}

/** Bind the approved capture to the actual exported native bytes. Inventory
 * includes only journal files, plus the account Workspace domain document. */
export async function digestDEntryNativeStorage(
  root: string,
  workspace?: string,
) {
  const tree = createHash('sha256');
  async function walk(path: string) {
    const stat = await checkedStat(path);
    if (stat.isFile()) {
      tree.update(
        JSON.stringify([relative(root, path), await fileDigest(path)]) + '\n',
      );
      return;
    }
    for (const name of (await readdir(path)).sort())
      await walk(join(path, name));
  }
  await walk(root);
  if (workspace) {
    if (!(await checkedStat(workspace)).isFile())
      throw Error('native_workspace_unreadable');
    tree.update(
      JSON.stringify(['workspace', await fileDigest(workspace)]) + '\n',
    );
  }
  return 'sha256:' + tree.digest('hex');
}

export async function dEntrySourceImageIdentity(path: string) {
  const stat = await checkedStat(path);
  if (!stat.isFile()) throw Error('vm_source_image_identity');
  return {
    device: String(stat.dev),
    inode: String(stat.ino),
    size: String(stat.size),
    modifiedNs: String(stat.mtimeNs),
    changedNs: String(stat.ctimeNs),
  };
}

const workDiskReference = z.object({
  hostPath: z.string(),
  inode: z.string().regex(/^\d+$/),
  accountImage: z.intersection(
    z.object({ inode: z.string().regex(/^\d+$/) }),
    z.union([
      z.object({ volumeUuid: z.uuid() }),
      z.object({ device: z.string().regex(/^\d+$/) }),
    ]),
  ),
});
type WorkDiskReference = z.infer<typeof workDiskReference>;

const ext4Name = /^[A-Za-z0-9_.%+@~-]+$/;
const execFileAsync = promisify(execFile);
const releaseExt4Reader =
  process.platform === 'darwin'
    ? '/opt/homebrew/opt/e2fsprogs/sbin/debugfs'
    : '/usr/sbin/debugfs';

export async function extractDEntryJournalTree(
  workDisk: string,
  nativeHome: string,
  output: string,
  includeWorkspace: boolean,
  signal: AbortSignal,
  executable = releaseExt4Reader,
) {
  // Hdiutil only opens the backing APFS volume. The Guest work filesystem is
  // ext4. Debugfs reads its inodes directly and is never given -w.
  const read = async (command: string) => {
    try {
      return await execFileAsync(executable, ['-R', command, workDisk], {
        signal,
        maxBuffer: 16 * 1024 * 1024,
      });
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT')
        throw Error('vm_work_disk_reader_unavailable');
      throw error;
    }
  };
  const { stdout: superblock } = await read('stats');
  if (
    !/^Filesystem state:\s+clean\r?$/m.test(superblock) ||
    /^Filesystem features:[^\r\n]*\bneeds_recovery\b/m.test(superblock)
  )
    throw Error('vm_work_disk_needs_recovery');
  async function list(path: string, strict = false) {
    const { stdout, stderr } = await read('ls -p ' + path);
    if (
      !stdout ||
      stderr
        .trim()
        .split('\n')
        .some((line) => !/^debugfs [0-9.]+ \(.*\)$/.test(line))
    )
      throw Error('vm_work_disk_directory');
    const entries = stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => {
        const match = /^\/(\d+)\/([0-7]+)\/\d+\/\d+\/([^/]*)\/(\d*)\/$/.exec(
          line,
        );
        if (!match) {
          if (strict) throw Error('vm_work_disk_directory');
          return [];
        }
        const [, inode, mode, name, size] = match;
        return [
          {
            inode,
            kind: Number.parseInt(mode!, 8) & 0o170000,
            name: name!,
            size,
          },
        ];
      })
      .filter(
        ({ inode, name }) => inode !== '0' && name !== '.' && name !== '..',
      );
    if (strict && entries.some(({ name }) => !ext4Name.test(name)))
      throw Error('vm_work_disk_directory');
    return entries;
  }
  async function directory(path: string) {
    let parent = '/';
    for (const name of path.split('/').filter(Boolean)) {
      if (
        !(await list(parent)).some(
          (e) => e.name === name && e.kind === 0o040000,
        )
      )
        throw Error('vm_work_disk_directory');
      parent = join(parent, name);
    }
  }
  async function dump(path: string, target: string, size?: string) {
    const { stderr } = await read(`dump ${path} ${target}`);
    if (
      stderr
        .trim()
        .split('\n')
        .some((line) => !/^debugfs [0-9.]+ \(.*\)$/.test(line)) ||
      !size ||
      String((await checkedStat(target)).size) !== size
    )
      throw Error('vm_work_disk_export');
  }
  async function walk(path: string, target: string) {
    await mkdir(target, { mode: 0o700 });
    for (const entry of await list(path, true)) {
      if (entry.kind === 0o040000)
        await walk(join(path, entry.name), join(target, entry.name));
      else if (entry.kind === 0o100000)
        await dump(
          join(path, entry.name),
          join(target, entry.name),
          entry.size,
        );
      else throw Error('vm_work_disk_storage_type');
    }
  }
  // No links or debugfs command text are accepted from Guest filenames.
  if (
    /\s/.test(output) ||
    nativeHome
      .split('/')
      .slice(1)
      .some((name) => !ext4Name.test(name))
  )
    throw Error('vm_work_disk_export');
  const sessions = join(nativeHome, 'sessions');
  await directory(sessions);
  const root = join(output, 'sessions');
  await walk(sessions, root);
  let workspace: string | undefined;
  if (includeWorkspace) {
    const storage = join(nativeHome, 'storages');
    await directory(storage);
    const record = (await list(storage)).find(
      (e) => e.name === 'workspace.json' && e.kind === 0o100000,
    );
    if (!record) throw Error('native_workspace_unreadable');
    workspace = join(output, 'workspace.json');
    await dump(join(storage, record.name), workspace, record.size);
  }
  return digestDEntryNativeStorage(root, workspace);
}

async function checkVmSnapshot(
  vm: VmSnapshot,
  session: DEntrySession,
  diskRoot: string,
  candidate?: Awaited<ReturnType<typeof readCandidateVm>>,
  phase?: 'pre-stop' | 'stopped',
) {
  const tier = session.diskTier;
  if (!tier) throw Error('vm_source_image_identity');
  const sourcePath = join(diskRoot, tier, vm.vmId + '.sparseimage');
  const assertSource = async () => {
    if (
      nativeRootDigest(await dEntrySourceImageIdentity(sourcePath)) !==
      nativeRootDigest(vm.sourceImage)
    )
      throw Error('vm_source_image_identity');
  };
  await assertSource();
  const reference = join(vm.root, 'microsandbox/allrice-readonly-dsh.json');
  if ((await realpath(reference)) !== reference)
    throw Error('vm_snapshot_reference');
  const file = await open(reference, readOnlyRegular);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 1024 * 1024)
      throw Error('vm_snapshot_reference');
    const bytes = await file.readFile();
    if (
      bytes.length !== stat.size ||
      'sha256:' + createHash('sha256').update(bytes).digest('hex') !==
        vm.referenceDigest
    )
      throw Error('vm_snapshot_reference');
    const binding = JSON.parse(bytes.toString('utf8'));
    if (
      binding.vmId !== vm.vmId ||
      binding.personId !== vm.personId ||
      (session.lane === 'account'
        ? binding.organizationId !== vm.organizationId
        : binding.organizationId !== undefined &&
          binding.organizationId !== vm.organizationId)
    )
      throw Error('vm_snapshot_identity');
    const work = workDiskReference.safeParse(binding.launch?.workDisk);
    const originalMount = join(diskRoot, 'mounts', vm.vmId);
    if (session.lane === 'account') {
      if (
        !work.success ||
        work.data.hostPath !== join(originalMount, ACCOUNT_WORK_DISK_NAME) ||
        vm.workDiskDigest !== nativeRootDigest(binding.launch.workDisk)
      )
        throw Error('vm_work_disk_identity');
    } else if (binding.launch !== undefined) {
      throw Error('vm_work_disk_layout');
    }
    const root =
      session.lane === 'account'
        ? join(vm.root, 'work/.allrice-host-private/dsh/sessions')
        : join(
            vm.root,
            'work/.allrice/employees',
            session.employeeInstanceId,
            'dsh/sessions',
          );
    if (!(await lstat(root)).isDirectory() || (await realpath(root)) !== root)
      throw Error('vm_snapshot_storage_root');
    const workspace =
      session.lane === 'account'
        ? join(dirname(root), 'storages/workspace.json')
        : undefined;
    const assertCapture = async () => {
      if (
        (await digestDEntryNativeStorage(root, workspace)) !==
        vm.nativeStorageDigests[storageKey(session)]
      )
        throw Error('vm_storage_capture_digest');
    };
    await assertCapture();
    let guestArtifactId: string | undefined;
    if (candidate) {
      const signal = AbortSignal.timeout(180_000);
      if (session.lane === 'account')
        await candidate.verifyAccountLaunch(signal);
      const workProof =
        phase === 'stopped'
          ? await verifyActualVmStorage(
              candidate.disk,
              vm,
              session,
              tier,
              originalMount,
              work.data,
              candidate.microsandboxConfiguration(session),
              signal,
            )
          : work.success
            ? { reference: work.data }
            : undefined;
      try {
        const verified = await candidate.verifyGuest(
          binding,
          vm,
          signal,
          workProof,
        );
        const guest = dEntryRuntimeArtifactFromVerifiedGuest(
          verified.dshVersion,
          binding.artifactSha256,
        );
        if (!guest) throw Error('vm_guest_distribution');
        guestArtifactId = guest.artifactId;
      } catch (error) {
        throw Error(releaseFailure(error, 'vm_guest_artifact_identity'));
      }
      if (phase === 'stopped') {
        await assertSource();
      }
    }
    return {
      root,
      workspace,
      assertSource,
      assertCapture,
      guestArtifactId,
      actualStorageVerified: !!candidate && phase === 'stopped',
    };
  } finally {
    await file.close();
  }
}

export async function verifyActualVmStorage(
  disks: ApfsPersonVmDisk,
  vm: Pick<
    VmSnapshot,
    | 'vmId'
    | 'personId'
    | 'organizationId'
    | 'sourceImage'
    | 'referenceDigest'
    | 'nativeStorageDigests'
  >,
  session: Pick<DEntrySession, 'lane' | 'vmId' | 'employeeInstanceId'>,
  tier: 'warm' | 'cold',
  originalMount: string,
  work: WorkDiskReference | undefined,
  configuration: Parameters<typeof readRetainedMicrosandboxConfiguration>[3],
  signal: AbortSignal,
  executable?: string,
) {
  return disks.withReleaseReadOnlyMount(
    { vmId: vm.vmId, tier },
    signal,
    async (mount, image, receipt) => {
      if (
        image.inode !== vm.sourceImage.inode ||
        image.device !== vm.sourceImage.device
      )
        throw Error('vm_work_disk_backing');
      await readRetainedMicrosandboxConfiguration(
        vm,
        mount,
        originalMount,
        configuration,
        true,
      ).catch((error: unknown) => {
        throw Error(releaseFailure(error, 'vm_retained_configuration'));
      });
      const ref = join(mount, 'microsandbox/allrice-readonly-dsh.json');
      const stat = await checkedStat(ref);
      if (
        !stat.isFile() ||
        stat.nlink !== 1n ||
        stat.uid !== BigInt(process.getuid?.() ?? -1) ||
        stat.dev !== (await checkedStat(mount)).dev ||
        (stat.mode & 0o7777n) !== 0o600n ||
        stat.size > 1024n * 1024n ||
        (await fileDigest(ref)) !== vm.referenceDigest
      )
        throw Error('vm_snapshot_reference');
      const account = session.lane === 'account';
      if (account && !work) throw Error('vm_work_disk_layout');
      const measured =
        work &&
        (await readPersonVmWorkDiskFile(mount, signal).catch(() => {
          throw Error('vm_work_disk_identity');
        }));
      if (measured && measured.inode !== work?.inode)
        throw Error('vm_work_disk_identity');
      const workPath =
        measured?.hostPath ??
        (await readRetainedLegacyPersonVmRootDisk(
          mount,
          originalMount,
          vm,
          signal,
        ).catch(() => {
          throw Error('vm_work_disk_layout');
        }));
      const output = await realpath(
        await mkdtemp(join(tmpdir(), 'allrice-release-dsh-')),
      );
      try {
        const nativeHome = account
          ? '/.allrice-host-private/dsh'
          : '/work/.allrice/employees/' + session.employeeInstanceId + '/dsh';
        if (
          (await extractDEntryJournalTree(
            workPath,
            nativeHome,
            output,
            account,
            signal,
            executable,
          )) !== vm.nativeStorageDigests[storageKey(session)]
        )
          throw Error('vm_actual_storage_capture_digest');
      } finally {
        await rm(output, { recursive: true, force: true });
      }
      return (
        measured && {
          reference: {
            hostPath: join(originalMount, ACCOUNT_WORK_DISK_NAME),
            inode: measured.inode,
            accountImage: {
              volumeUuid: receipt.volumeUuid,
              inode: receipt.inode,
            },
          },
          legacyDevice: receipt.legacyDevice,
        }
      );
    },
  );
}

async function openDEntryCandidateReader(
  entrypoint: string,
  snapshot: Awaited<ReturnType<typeof checkVmSnapshot>>,
) {
  const require = createRequire(entrypoint);
  const load = (id: string) => import(pathToFileURL(require.resolve(id)).href);
  const { Context } = (await load(
    '@deepseek-ai/cordis',
  )) as typeof NativeCordis;
  type Backend = typeof NativePersistence;
  const backend = (await load(
    '@deepseek-ai/dsh-session-persistence-jsonl',
  )) as Backend & { default?: Backend };
  const { SessionId } = (await load(
    '@deepseek-ai/dsh-session',
  )) as typeof NativeSession;
  const relativeImport = (filename: string) =>
    import(pathToFileURL(join(dirname(entrypoint), filename)).href);
  await relativeImport('allrice-dsh-inputs.mjs');
  await relativeImport('allrice-dsh-waits.mjs');
  const { validateAllriceSessionJournal } = (await relativeImport(
    'allrice-session-compatibility.mjs',
  )) as {
    validateAllriceSessionJournal(
      header: NativeSession.SessionHeader,
      events: readonly NativeSession.SessionEvent[],
    ): void;
  };
  const ctx = new Context();
  let workspaceRegistry: Awaited<ReturnType<typeof readDEntryWorkspace>>;
  try {
    await ctx
      .plugin(backend.default ?? backend, { root: snapshot.root })
      .await();
    if (snapshot.workspace)
      workspaceRegistry = await readDEntryWorkspace(
        require,
        snapshot.workspace,
      );
    return {
      async check(session: DEntrySession, signal: AbortSignal) {
        const persistence = ctx.get('sessionPersistence') as SessionPersistence;
        await using handle = await persistence.open(
          SessionId(session.nativeSessionId),
          'read',
          { signal },
        );
        const { header } = handle;
        if (
          header.id !== session.nativeSessionId ||
          header.cwd !== session.cwd ||
          (session.lane === 'account' &&
            (header.origin === 'subagent') !==
              (session.parentNativeSessionId !== null)) ||
          (header.parentSession ?? null) !== session.parentNativeSessionId
        )
          throw Error('native_session_identity');
        const { events } = await handle.read(0, undefined, { signal });
        try {
          validateAllriceSessionJournal(header, events);
        } catch {
          throw Error('native_session_projection');
        }
        if (session.lane === 'account') {
          const { state, workspaces, workspaceRecord } = workspaceRegistry;
          const workspace = workspaceRecord.safeParse(
            workspaces[session.nativeWorkspaceId],
          );
          if (
            !state.initialized ||
            state.pendingMutation ||
            !workspace.success ||
            !state.workspaceIds.some(
              (id) => id === session.nativeWorkspaceId,
            ) ||
            workspace.data.path !== session.cwd ||
            (session.parentNativeSessionId === null &&
              (!workspace.data.sessionIds.some(
                (id) => id === session.nativeSessionId,
              ) ||
                state.archivedSessionIds.some(
                  (id) => id === session.nativeSessionId,
                ) !== session.archived)) ||
            (session.parentNativeSessionId !== null &&
              !session.archived &&
              state.archivedSessionIds.some(
                (id) => id === session.nativeSessionId,
              ))
          )
            throw Error('native_workspace_binding');
          const selected = events.findLast(
            (event) => event.type === 'agent-preset/selected',
          );
          if (
            (selected?.data.agentPreset ?? header.agentPreset) !==
            session.presetId
          )
            throw Error('native_effective_preset');
        }
        checkNativeReceipts(session, events, handle.inheritedEventCount);
      },
      dispose: () => ctx.fiber.dispose(),
    };
  } catch (error) {
    await ctx.fiber.dispose();
    throw error;
  }
}

async function readDEntryWorkspace(require: NodeJS.Require, path: string) {
  const load = (id: string) => import(pathToFileURL(require.resolve(id)).href);
  const { workspaceDomainSpec, workspaceRecord, workspaceDomainState } =
    (await load('@deepseek-ai/dsh-workspace')) as typeof NativeWorkspace;
  const { descriptorOf } = (await load(
    '@deepseek-ai/dsh-storage-domain',
  )) as typeof NativeDomain;
  const fromBase = createRequire(
    require.resolve('@deepseek-ai/dsh-base/package.json'),
  );
  const { JsonStorageBackend } = (await import(
    pathToFileURL(fromBase.resolve('@deepseek-ai/dsh-storage-json')).href
  )) as {
    JsonStorageBackend: new (root: string) => {
      kv: KvFacet;
      close(): Promise<void>;
    };
  };
  const storage = new JsonStorageBackend(dirname(path));
  try {
    const unit = await storage.kv.open(descriptorOf(workspaceDomainSpec));
    const { global, tables } = await unit.loadAll();
    return {
      state: workspaceDomainState.parse(global),
      workspaces: tables.workspaces!,
      workspaceRecord,
    };
  } finally {
    await storage.close();
  }
}

async function checkDEntrySessions(
  primary: { artifactId: string; generation: string },
  sessions: DEntrySession[],
  inventory: SnapshotInventory,
  options: {
    candidateHost: CandidateVmHost | null;
    phase?: 'pre-stop' | 'stopped';
    vmDiskRoot?: string;
  },
) {
  const reports = [];
  let candidate: Awaited<ReturnType<typeof readCandidateVm>> | undefined;
  // Rows are ordered by VM in the single PG snapshot. At most one candidate
  // reader is open at a time and no file I/O holds the PG snapshot connection.
  let current:
    | {
        storageKey: string;
        snapshot?: Awaited<ReturnType<typeof checkVmSnapshot>>;
        storageFailure?: string;
        reader?: Awaited<ReturnType<typeof openDEntryCandidateReader>>;
      }
    | undefined;
  async function closeReader() {
    const scope = current;
    current = undefined;
    if (!scope?.reader) return;
    await scope.reader.dispose();
    if (options.phase !== 'stopped') return;
    try {
      await scope.snapshot!.assertCapture();
      await scope.snapshot!.assertSource();
    } catch (error) {
      throw Error(
        `DSH_NATIVE_D_ENTRY_INCOMPATIBLE [${releaseFailure(error, 'vm_storage_changed')} ${scope.storageKey}]`,
      );
    }
  }
  try {
    for (const session of sessions.toSorted((a, b) =>
      storageKey(a).localeCompare(storageKey(b)),
    )) {
      const { birthArtifact, originDigest, purged, receipts, ...identity } =
        session;
      const checks = {
        ...identity.checks,
        vmStorageRoot: false,
        actualVmStorage: false,
        nativeHistory: false,
      };
      const result = {
        ...identity,
        checks,
        runtimeGeneration: primary.generation,
        birthGeneration: null as string | null,
        birthArtifactId: null as string | null,
        guestArtifactId: null as string | null,
        expectedMessages: receipts.length,
        status: 'compatible',
      };
      reports.push(result);
      if (purged) {
        result.status = 'purged_vm';
        continue;
      }
      if (!originDigest || !Object.values(identity.checks).every(Boolean)) {
        result.status = 'business_reference_mismatch';
        continue;
      }
      try {
        const birth = resolveDEntryNativeBirthDigest(
          session,
          originDigest,
          birthArtifact,
          inventory,
        );
        if (birth) {
          result.birthGeneration = birth.birthGeneration;
          result.birthArtifactId = birth.artifactId;
        }
      } catch {
        result.status = 'invalid_birth_evidence';
        continue;
      }
      const compatibility = checkDshGenerationCompatibility({
        birthGeneration: result.birthGeneration,
        runtimeGeneration: result.runtimeGeneration,
        profileId: 'account',
      });
      const vm = inventory?.get(session.vmId);
      if (
        !vm ||
        vm.organizationId !== session.organizationId ||
        vm.personId !== session.personId
      ) {
        result.status =
          compatibility === 'compatible'
            ? 'missing_vm_snapshot'
            : compatibility;
        continue;
      }
      const key = storageKey(session);
      if (current?.storageKey !== key) {
        await closeReader();
        current = { storageKey: key };
        try {
          if (options.candidateHost)
            candidate ??= await readCandidateVm(options.candidateHost);
          const root = candidate?.root ?? options.vmDiskRoot;
          if (!root) throw Error('vm_candidate_build_identity');
          current.snapshot = await checkVmSnapshot(
            vm,
            session,
            root,
            candidate,
            options.phase,
          );
        } catch (error) {
          current.storageFailure = releaseFailure(
            error,
            'vm_storage_unreadable',
          );
        }
      }
      checks.vmStorageRoot = Boolean(current.snapshot);
      checks.actualVmStorage = current.snapshot?.actualStorageVerified ?? false;
      result.guestArtifactId = current.snapshot?.guestArtifactId ?? null;
      if (compatibility !== 'compatible') {
        result.status = compatibility;
        continue;
      }
      if (!current.snapshot) {
        result.status = current.storageFailure ?? 'vm_storage_unreadable';
        continue;
      }
      try {
        const launch = currentDshNativeLaunch('restricted');
        if (
          launch.artifactId !== primary.artifactId ||
          launch.generation !== primary.generation
        )
          throw Error('DSH_NATIVE_ARTIFACT_GENERATION');
        current.reader ??= await openDEntryCandidateReader(
          launch.args[0]!,
          current.snapshot,
        );
        await current.reader.check(session, AbortSignal.timeout(15_000));
        await current.snapshot.assertSource();
        checks.nativeHistory = true;
      } catch (error) {
        result.status = releaseFailure(error, 'native_history_unreadable');
      }
    }
  } finally {
    await closeReader();
  }
  return {
    sessions: reports,
    incompatible: reports.filter(
      ({ status }) => status !== 'compatible' && status !== 'purged_vm',
    ).length,
    verified: reports.filter(({ status }) => status === 'compatible').length,
  };
}

function releaseFailure(error: unknown, fallback: string) {
  if (
    error instanceof Error &&
    ['TimeoutError', 'AbortError'].includes(error.name)
  )
    return fallback.startsWith('vm_')
      ? 'vm_storage_timeout'
      : 'native_history_timeout';
  return error instanceof Error && /^(?:vm|native)_[a-z_]+$/.test(error.message)
    ? error.message
    : fallback;
}

type ReleaseSource = Parameters<typeof readSealedPersonVmReleaseStorage>[0];
type CandidateVmHost = NonNullable<
  Awaited<ReturnType<typeof readCandidateVmHost>>
>;

async function readCandidateVmHost(
  artifactId: string,
  release: ReleaseSource,
  lane: Awaited<ReturnType<typeof readDEntryCutoverState>>,
) {
  const requiresAccountLaunch = lane !== 'legacy';
  const approved = currentDshNativeControlArtifact();
  if (approved.artifactId !== artifactId || approved.root !== release.root)
    throw Error('vm_candidate_artifact');
  const sealed = await readSealedPersonVmReleaseStorage(
    release,
    parseProductionHostConfiguration,
  ).catch((error: unknown) => {
    throw Error(
      error instanceof z.ZodError || error instanceof PersonVmError
        ? 'vm_candidate_host_configuration'
        : 'vm_candidate_build_identity',
      { cause: error },
    );
  });
  if (!sealed) {
    if (requiresAccountLaunch) throw Error('vm_candidate_host_configuration');
    return null;
  }
  const { configuration } = sealed;
  const { disk, native, memory, lifecycle, egress } = configuration;
  if (
    !egress ||
    (disk.preprovision?.enabled && process.platform !== 'darwin') ||
    (lane === 'legacy' && native.accountLaunch?.industryVm)
  )
    throw Error('vm_candidate_host_configuration');
  const platformMemory = memory.policy.physicalBytes / 1024 ** 2;
  const profiles = createProductionLaunchProfiles(
    native.image,
    platformMemory,
    native.accountLaunch?.industryVm,
  );
  try {
    assertProductionLaunchMemoryBudget(
      profiles.industry?.maximumMemoryMiB ?? profiles.platform.memoryMiB,
      lifecycle.hostVmBudgetMiB,
    );
    assertProductionHostMemoryCapacity(lifecycle.hostVmBudgetMiB);
  } catch {
    throw Error('vm_candidate_memory_budget');
  }
  await verifyProductionPersonVmHostArtifacts(
    native,
    AbortSignal.timeout(30_000),
  ).catch((error: unknown) => {
    throw Error(releaseFailure(error, 'vm_candidate_host_artifact'), {
      cause: error,
    });
  });
  const disks = new ApfsPersonVmDisk({
    ...disk,
    keys: new FilePersonVmKeyStore(disk.keyRoot),
  });
  let accountLaunchVerified = false;
  async function verifyAccountLaunch(signal: AbortSignal) {
    if (accountLaunchVerified) return;
    await verifyProductionAccountLaunch(
      disks,
      configuration,
      profiles.platform,
      signal,
    ).catch((error: unknown) => {
      throw Error(
        releaseFailure(error, 'vm_candidate_account_startup_artifacts'),
        { cause: error },
      );
    });
    accountLaunchVerified = true;
  }
  if (requiresAccountLaunch)
    await verifyAccountLaunch(AbortSignal.timeout(30_000));
  const accountLaunch = requiresAccountLaunch
    ? native.accountLaunch
    : undefined;
  const memoryMiB = profiles.platform.memoryMiB;
  const restartMemory =
    lifecycle.hostVmBudgetMiB === undefined ? undefined : { memoryMiB };
  MicrosandboxPersonVm.validateConfiguration(
    {
      ...native,
      image: profiles.platform.imageRef,
      memoryMiB,
      restartMemory,
      ...(accountLaunch && {
        launch: {
          profile: profiles.platform,
          artifactRoot: accountLaunch.artifactRoot,
          probeSha256: accountLaunch.probeSha256,
          imageProof: accountLaunch.imageProof,
        },
      }),
    },
    restartMemory !== undefined,
  );
  return {
    root: disk.root,
    disk: disks,
    native,
    lifecycle,
    platformMemory,
    profiles,
    verifyAccountLaunch,
  };
}

async function readCandidateVm(host: CandidateVmHost) {
  await access(releaseExt4Reader, constants.X_OK).catch(() => {
    throw Error('vm_work_disk_reader_unavailable');
  });
  const { native, platformMemory, lifecycle, profiles } = host;
  const { accountLaunch } = native;
  const launch = accountLaunch && {
    artifactRoot: accountLaunch.artifactRoot,
    probeSha256: accountLaunch.probeSha256,
    resolveProfile: profiles.resolve,
  };
  return {
    root: host.root,
    disk: host.disk,
    verifyAccountLaunch: host.verifyAccountLaunch,
    microsandboxConfiguration(session: DEntrySession) {
      return {
        ...native,
        memoryMiB:
          session.lane === 'account'
            ? profiles.resolve(session.organizationId).memoryMiB
            : platformMemory,
        restartMemoryEnabled: lifecycle.hostVmBudgetMiB !== undefined,
      };
    },
    verifyGuest: createRetainedGuestArtifactVerifier({
      image: native.image,
      directory: native.readonlyDshDirectory,
      disk: native.readonlyDshRuntimeDisk,
      controls: native.readonlyCommandMemoryDirectory,
      launch,
    }),
  };
}

function storageKey(
  session: Pick<DEntrySession, 'lane' | 'vmId' | 'employeeInstanceId'>,
) {
  return session.lane === 'account'
    ? session.vmId + '/account'
    : session.vmId + '/employee/' + session.employeeInstanceId;
}

/** deploy-dev's pre-stop check of a release candidate, after the caller has
 * installed and launch-checked its primary (MET-221). Contexts bind to the DSH
 * generation and the journal contract, not to an artifact ID: this checks the
 * generation, that the contract reads every journal already written, that every
 * pin is under this deployment's storage roots, and that each control
 * partition's history is readable with the candidate. The stopped phase
 * additionally checks the audited Writer close and the actual readonly disk.
 * Every failure carries the DSH_NATIVE_ prefix deploy-dev reports. */
export async function checkNativeReleaseCandidate(
  primary: { artifactId: string; generation: string },
  options: {
    sql?: Parameters<typeof inspectNativeContextCompatibility>[1];
    verifyControlHistory?: typeof verifyNativeOnceControlHistory;
    phase?: 'pre-stop' | 'stopped';
    release?: ReleaseSource;
    dEntryRetention?: SnapshotInventory;
    vmDiskRoot?: string;
  } = {},
) {
  const ignoredSettings = checkRetiredDshNativeSettings();
  if (primary.generation !== DSH_INSTALLED_DISTRIBUTION.generation)
    throw Error('DSH_NATIVE_ARTIFACT_GENERATION');
  const sql = options.sql ?? getDatabase();
  const journal = await readNativeJournalContractHighWater(sql);
  assertNativeJournalContractCovers(NATIVE_JOURNAL_CONTRACT, journal.highWater);
  const lane = options.release ? await readDEntryCutoverState(sql) : null;
  // The active Host must be able to initialize before any sessions exist.
  const candidateHost =
    options.release && lane
      ? await readCandidateVmHost(
          primary.artifactId,
          options.release,
          lane,
        ).catch((error: unknown) => {
          const status = releaseFailure(
            error,
            'vm_candidate_host_configuration',
          );
          throw Error(
            `DSH_NATIVE_D_ENTRY_INCOMPATIBLE [${status}]\n` +
              JSON.stringify({ candidateHost: { status } }),
            { cause: error },
          );
        })
      : null;
  const storageRoots = [configuredDshRuntimeRoot()];
  const employeePreviewRoot = employeePreviewStorageRoot();
  const contexts = await inspectNativeContextCompatibility(
    { generation: primary.generation, storageRoots, employeePreviewRoot },
    sql,
  );
  if (contexts.pinsOutsideStorageRoots)
    throw Error(
      `DSH_NATIVE_CONTEXT_STORAGE_MOVED ${contexts.pinsOutsideStorageRoots} pins outside ${[...storageRoots, employeePreviewRoot].join(', ')}`,
    );
  if (contexts.incompatibleRetainedChats || contexts.incompatiblePins)
    throw Error(
      `DSH_NATIVE_CONTEXT_INCOMPATIBLE [${contexts.incompatibleRetainedChats} retained chats, ${contexts.incompatiblePins} pins]`,
    );
  const verify = options.verifyControlHistory ?? verifyNativeOnceControlHistory;
  let controlSessionsVerified = 0;
  let controlSessionsInitializing = 0;
  for (const partition of contexts.controlPartitions) {
    if (options.phase === 'stopped' && !partition.writerClosed)
      throw Error(
        `DSH_NATIVE_CONTROL_WRITER_NOT_CLOSED [${partition.partitionId}]`,
      );
    // A session still initializing reaches disk on its first flush, and the
    // candidate prepares it exactly as the current release does: checking it
    // would only block a deploy racing a new reminder.
    const ready = partition.controls.filter((c) => c.sessionState === 'ready');
    controlSessionsInitializing += partition.controls.filter(
      (c) => c.sessionState === 'initializing',
    ).length;
    try {
      const reference = parseNativeScheduleControlReference(
        partition.reference,
      );
      const stat = await lstat(reference.stateRoot);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        (await realpath(reference.stateRoot)) !== reference.stateRoot
      )
        throw Error('state root is not a real directory');
      controlSessionsVerified += await verify(reference, ready);
    } catch (error) {
      const detail =
        error instanceof Error
          ? ((error as { code?: string }).code ?? error.message)
          : String(error);
      throw Error(
        `DSH_NATIVE_CONTROL_HISTORY_UNREADABLE ${partition.partitionId}: ${detail}`,
      );
    }
  }
  const dEntry = await checkDEntrySessions(
    primary,
    [...contexts.dEntrySessions, ...contexts.dEntryLegacyRoots],
    options.dEntryRetention ?? dEntryNativeRetentionManifest,
    {
      candidateHost,
      phase: options.phase,
      vmDiskRoot: options.release ? undefined : options.vmDiskRoot,
    },
  );
  const unconfirmed = contexts.dEntryUnconfirmed;
  const orphanedReceipts = contexts.dEntryOrphanedReceipts;
  if (dEntry.incompatible || unconfirmed.length || orphanedReceipts.length) {
    const first = dEntry.sessions.find(
      ({ status }) => status !== 'compatible' && status !== 'purged_vm',
    );
    const detail = first
      ? `${first.status} ${first.vmId}/${first.nativeSessionId}`
      : unconfirmed[0]
        ? `unconfirmed_creation ${unconfirmed[0].vm_id}/${unconfirmed[0].thread_id}`
        : `native_receipt_origin_missing ${orphanedReceipts[0]!.vm_id}/${orphanedReceipts[0]!.id}`;
    throw Error(
      `DSH_NATIVE_D_ENTRY_INCOMPATIBLE [${dEntry.incompatible + unconfirmed.length + orphanedReceipts.length} affected, ${detail}]\n` +
        JSON.stringify({
          ...dEntry,
          sessions: dEntry.sessions.filter(
            ({ status }) => status !== 'compatible',
          ),
          unconfirmed,
          orphanedReceipts,
        }),
    );
  }
  const latestJournal = await readNativeJournalContractHighWater(sql);
  assertNativeJournalContractCovers(
    NATIVE_JOURNAL_CONTRACT,
    latestJournal.highWater,
  );
  const latest = await inspectNativeContextCompatibility(
    { generation: primary.generation, storageRoots, employeePreviewRoot },
    sql,
  );
  if (
    nativeRootDigest(latest) !== nativeRootDigest(contexts) ||
    (lane !== null && (await readDEntryCutoverState(sql)) !== lane)
  )
    throw Error('DSH_NATIVE_CONTEXT_INVENTORY_CHANGED');
  return {
    journalContract: { ...NATIVE_JOURNAL_CONTRACT, ...latestJournal },
    contexts: {
      incompatibleChats: contexts.incompatibleChats,
      incompatiblePins: contexts.incompatiblePins,
      controlPartitions: contexts.controlPartitions.length,
      controlSessionsVerified,
      controlSessionsInitializing,
    },
    dEntry,
    ignoredSettings,
  };
}
