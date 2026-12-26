import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import {
  access,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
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
  DEntryTaskTerminalOutcomeSchema,
  type DEntryTaskTerminalOutcome,
  DSH_INSTALLED_DISTRIBUTION,
  NATIVE_JOURNAL_CONTRACT,
} from '@allrice/contracts';
import {
  assertNativeJournalContractCovers,
  checkDshGenerationCompatibility,
  createDedicatedDatabase,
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
  readDEntryNativeRetentionManifest,
} from '@allrice/database';
import {
  ACCOUNT_WORK_DISK_NAME,
  createPersonVmStorageProvider,
  supportsPersonVmStoragePlatform,
  type PersonVmDiskMaintenancePort,
  MicrosandboxPersonVm,
  PersonVmError,
  createRetainedGuestArtifactVerifier,
  createPersonVmResignSwitchover,
  type PersonVmResignRequest,
  readRetainedLegacyPersonVmRootDisk,
  readRetainedMicrosandboxConfiguration,
  readPersonVmWorkDiskFile,
  readPublicImageFlatRoot,
} from '@allrice/person-vm';
import {
  parseProductionHostConfiguration,
  type ProductionHostConfiguration,
} from '../person-vm/production-config.js';
import {
  readPreviousResignHost,
  verifyProductionPersonVmHostArtifacts,
} from '../person-vm/production-artifacts.js';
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
import { accountNativePromptRequestId } from '../native-web/native-inbox-facts.mjs';
import {
  indexNativeInboxAcceptances,
  isAdmittedSteer,
  matchesNativeRequest,
} from '../native-web/account-capabilities/native-proof.js';
import { isNativeTurnAdvisory } from '../native-web/account-capabilities/tool-disclosure.js';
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
const queueRecoveryFacts = {
  taskId: z.uuid(),
  queueState: z.string().optional(),
  recoveryPending: z.boolean().nullish(),
  acceptanceCommitted: z.boolean().optional(),
  acceptanceConflict: z.boolean().optional(),
  closedFenceGenerations: z.array(z.uuid()).nullish(),
};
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
    ...queueRecoveryFacts,
    owner: queueOwner,
    id: receiptId,
    cursor: receiptCursor,
    source: z.enum(['prompt', 'schedule', 'delegation']),
    requestId: receiptId,
    nativeRequestId: z.uuid().nullish(),
    scopeId: z.uuid().nullable(),
    continuation: z.boolean().optional(),
    operation: z.enum(['dispatch', 'resume']),
    attemptId: z.uuid(),
    legacyDelegation: z.boolean(),
    fenceMatched: z.boolean(),
    checkpointSource: checkpointSource.nullable(),
  }),
  z.object({
    kind: z.literal('steer'),
    ...queueRecoveryFacts,
    owner: queueOwner,
    id: receiptId,
    cursor: receiptCursor,
    requestId: receiptId,
    scopeId: z.uuid(),
    steeredInto: z.unknown(),
    admittedSteers: z.unknown(),
    targetMessageId: receiptId.nullable(),
  }),
  z.object({
    kind: z.literal('goal'),
    acceptanceConflict: z.boolean().optional(),
    owner: queueOwner,
    executionId: z.uuid(),
    round: DEntryGoalRoundReceiptSchema,
  }),
]);

function indexOwnTerminalWitnesses(
  events: readonly NativeSession.SessionEvent[],
) {
  type Delivery = { cursor: number; progressed: boolean };
  const delivered = new Map<string, Delivery>();
  const inserted = new Map<string, number>();
  const awaitingProgress: Delivery[] = [];
  let turn: number | undefined;
  for (const event of events) {
    if (event.type === 'turn/start') {
      turn = event.data.turn;
      awaitingProgress.length = 0;
    } else if (
      (event.type === 'step/start' ||
        event.type === 'step/end' ||
        event.type === 'assistant/message' ||
        event.type === 'turn/end') &&
      event.data.turn === turn
    ) {
      for (const delivery of awaitingProgress) delivery.progressed = true;
      awaitingProgress.length = 0;
      if (event.type === 'turn/end') turn = undefined;
    } else if (
      event.type === 'user/message' &&
      !isNativeTurnAdvisory(event.data)
    ) {
      // Some retained receipts have standalone deliveries without a turn frame.
      const delivery = { cursor: event.seq, progressed: turn === undefined };
      delivered.set(event.data.id, delivery);
      if (turn !== undefined) awaitingProgress.push(delivery);
    } else if (event.type === 'agent/inbox/spliced')
      for (const { id } of event.data.inserted) inserted.set(id, event.seq);
  }
  return { delivered, inserted };
}

export function checkNativeReceipts(
  session: Pick<
    DEntrySession,
    | 'receipts'
    | 'organizationId'
    | 'personId'
    | 'workspaceId'
    | 'employeeInstanceId'
    | 'threadId'
    | 'vmId'
    | 'nativeSessionId'
    | 'parentNativeSessionId'
  >,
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
  const terminalTasks = new Map<
    string,
    {
      kind: 'queue' | 'steer';
      id: string;
      cursor: number;
      outcome: DEntryTaskTerminalOutcome;
      closedGenerations: ReadonlySet<string>;
    }
  >();
  const own = events.slice(inheritedEventCount);
  for (const fact of parsed.data) {
    if (fact.kind === 'fence') continue;
    if (fact.acceptanceConflict) throw Error('native_history_receipt_conflict');
    if (fact.kind !== 'goal') {
      if (
        fact.recoveryPending !== false ||
        fact.acceptanceCommitted !== true ||
        fact.acceptanceConflict !== false ||
        (fact.kind === 'queue' && fact.checkpointSource !== null)
      )
        continue;
      const outcome = DEntryTaskTerminalOutcomeSchema.safeParse(
        fact.queueState,
      ).data;
      if (outcome)
        terminalTasks.set(fact.taskId, {
          kind: fact.kind,
          id: fact.id,
          cursor: fact.cursor,
          outcome,
          closedGenerations: new Set(fact.closedFenceGenerations),
        });
      continue;
    }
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
  let findAcceptance:
    ReturnType<typeof indexNativeInboxAcceptances> | undefined;
  let terminalWitnesses:
    ReturnType<typeof indexOwnTerminalWitnesses> | undefined;
  function requireOwnCursor(cursor: number) {
    if (own[cursor - inheritedEventCount]?.seq !== cursor)
      throw Error('native_history_own_message');
  }
  function requireOwnWitness(
    {
      id,
      cursor,
      outcome,
    }: { id: string; cursor: number; outcome: DEntryTaskTerminalOutcome },
    allowInbox = outcome !== 'succeeded',
  ) {
    requireOwnCursor(cursor);
    terminalWitnesses ??= indexOwnTerminalWitnesses(own);
    // The PG cursor can name the earlier inbox acceptance. The journal's
    // own delivery may follow it without retaining the old splice layout.
    const delivered = terminalWitnesses.delivered.get(id);
    if (
      delivered &&
      delivered.cursor >= cursor &&
      (allowInbox || delivered.progressed)
    )
      return;
    if (allowInbox && (terminalWitnesses.inserted.get(id) ?? -1) >= cursor)
      return;
    throw Error('native_history_own_message');
  }
  for (const fact of parsed.data) {
    if (fact.kind === 'goal') continue;
    if (fact.kind !== 'fence' && goals.has(fact.id))
      throw Error('native_history_receipt_conflict');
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
        ((fact.continuation || fact.nativeRequestId) &&
          !fact.scopeId &&
          !checkpointScope) ||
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
    const steerTarget =
      fact.kind === 'steer' ? matchingSteerTarget(fact) : undefined;
    if (fact.kind === 'steer' && (!steerTarget || !fact.targetMessageId))
      throw Error('native_history_steer_receipt');

    const terminal = terminalTasks.get(
      fact.kind === 'fence' ? fact.executionId : fact.taskId,
    );
    const terminalTarget = steerTarget
      ? terminalTasks.get(steerTarget)
      : undefined;
    // An unpaired fence has no queue terminal proof. A committed steer can
    // still be restored while its target is recoverable.
    if (terminal) {
      if (fact.kind === 'queue') {
        requireOwnWitness(terminal);
        continue;
      }
      if (
        fact.kind === 'fence' &&
        terminal.kind === 'queue' &&
        terminal.closedGenerations.has(fact.hostGeneration) &&
        terminal.id === fact.id &&
        terminal.cursor <= fact.cursor
      ) {
        requireOwnCursor(fact.cursor);
        requireOwnWitness(terminal);
        continue;
      }
      if (
        fact.kind === 'steer' &&
        terminalTarget?.kind === 'queue' &&
        terminalTarget.id === fact.targetMessageId
      ) {
        requireOwnWitness(terminalTarget);
        requireOwnWitness(
          terminal,
          terminal.outcome !== 'succeeded' ||
            terminalTarget.outcome !== 'succeeded',
        );
        continue;
      }
    }

    const source =
      fact.kind === 'queue'
        ? fact.source
        : fact.kind === 'steer'
          ? 'prompt'
          : 'recovery';
    const scopeId =
      fact.kind === 'fence' ? undefined : (fact.scopeId ?? checkpointScope);
    const continuation =
      fact.kind === 'queue' && fact.source === 'prompt' && fact.continuation
        ? { continuation: true as const }
        : {};
    const wanted =
      fact.kind === 'fence'
        ? {}
        : {
            requestId: fact.requestId,
            ...(scopeId && { scopeId }),
            ...(fact.kind === 'queue' &&
              fact.nativeRequestId && {
                nativeRequestId: fact.nativeRequestId,
              }),
          };
    findAcceptance ??= indexNativeInboxAcceptances({
      events,
      inheritedEventCount,
    });
    const acceptance = findAcceptance({
      source,
      messageId: fact.id,
      ...wanted,
      ...continuation,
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
          )))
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
      if (observed?.kind !== 'user' && observed?.kind !== 'retry') continue;
      const nativeSource =
        observed.kind === 'retry' ? { continuation: true as const } : {};
      const principal = nativeQueuePrincipal.safeParse(
        'principal' in observed ? observed.principal : undefined,
      );
      if (
        !principal.success ||
        !matchesNativeRequest(observed, { ...wanted, ...nativeSource }) ||
        (fact.kind === 'queue' &&
          fact.source !== 'schedule' &&
          !principal.data.scopeId) ||
        Object.entries(principal.data.identity).some(
          ([key, value]) =>
            session[key as keyof typeof principal.data.identity] !== value,
        )
      )
        throw Error('native_history_principal');
      if ('rpcId' in sourceRecord) {
        const requestId = accountNativePromptRequestId(sourceRecord);
        const original = nativeQueuePrincipal.safeParse(
          'principal' in sourceRecord ? sourceRecord.principal : undefined,
        );
        if (
          requestId === undefined ||
          !original.success ||
          !matchesNativeRequest(observed, {
            requestId,
            nativeRequestId: sourceRecord.rpcId,
            scopeId: original.data.scopeId,
            ...nativeSource,
          }) ||
          original.data.scopeId !== principal.data.scopeId
        )
          throw Error('native_history_principal');
      }
    }
  }
}

function matchingSteerTarget(fact: {
  taskId: string;
  requestId: string;
  scopeId: string;
  id: string;
  cursor: number;
  steeredInto: unknown;
  admittedSteers: unknown;
}) {
  const receipt = readSteeredInto({ steeredInto: fact.steeredInto });
  if (
    receipt?.messageId === fact.id &&
    receipt.cursor === fact.cursor &&
    readAdmittedSteers({ admittedSteers: fact.admittedSteers }).some(
      ({ taskId, requestId, scopeId }) =>
        taskId === fact.taskId &&
        requestId === fact.requestId &&
        scopeId === fact.scopeId,
    )
  )
    return receipt.taskId;
}

const readOnlyRegular =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

async function checkedStat(path: string) {
  if ((await realpath(path)) !== path) throw Error('vm_storage_symlink');
  const stat = await lstat(path, { bigint: true });
  if (!stat.isFile() && !stat.isDirectory()) throw Error('vm_storage_type');
  return stat;
}

async function fileDigest(path: string, signal?: AbortSignal) {
  const hash = createHash('sha256');
  const file = await open(path, readOnlyRegular);
  try {
    if (!(await file.stat()).isFile()) throw Error('vm_storage_type');
    for await (const chunk of file.createReadStream({
      autoClose: false,
      signal,
    }))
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
  workspaceOutput?: string,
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
    workspace = workspaceOutput ?? join(output, 'workspace.json');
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
  resign?: {
    plan?: true;
    reference?: Buffer;
    ext4Reader?: string;
    operationId?: string;
    sql: NonNullable<ReleaseCheckOptions['sql']>;
  },
) {
  const tier = session.diskTier;
  if (!tier) throw Error('vm_source_image_identity');
  const sourceDisk =
    candidate?.disk ??
    createPersonVmStorageProvider({
      root: diskRoot,
      keyRoot: diskRoot,
      capacityGiB: 1,
    }).maintenance;
  const { path: sourcePath } = sourceDisk.describe({ vmId: vm.vmId, tier });
  const assertSource = async () => {
    if (
      nativeRootDigest(await dEntrySourceImageIdentity(sourcePath)) !==
      nativeRootDigest(vm.sourceImage)
    )
      throw Error('vm_source_image_identity');
  };
  await assertSource();
  const bytes = resign?.reference ?? (await readSnapshotSeal(vm));
  if (
    'sha256:' + createHash('sha256').update(bytes).digest('hex') !==
    vm.referenceDigest
  )
    throw Error('vm_snapshot_reference');
  {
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
      const inspect = () =>
        verifyActualVmStorage(
          candidate.disk,
          vm,
          session,
          tier,
          originalMount,
          work.data,
          candidate.microsandboxConfiguration(session),
          signal,
          resign?.ext4Reader,
          resign?.operationId,
        );
      const workProof =
        phase === 'stopped'
          ? resign?.operationId
            ? await withStoppedResignLease(resign.sql, vm, tier, inspect)
            : await inspect()
          : work.success
            ? { reference: work.data }
            : undefined;
      try {
        const expected = resign?.plan
          ? await candidate.verifyGuest.prepareReplacement(
              binding,
              vm,
              signal,
              workProof,
            )
          : binding;
        const verified = await candidate.verifyGuest(
          expected,
          vm,
          signal,
          workProof,
        );
        const guest = dEntryRuntimeArtifactFromVerifiedGuest(
          verified.dshVersion,
          expected.artifactSha256,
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
  }
}

const vmReferencePath = 'microsandbox/allrice-readonly-dsh.json';
const sha256 = (bytes: Buffer) =>
  'sha256:' + createHash('sha256').update(bytes).digest('hex');

async function readSnapshotSeal(vm: Pick<VmSnapshot, 'root'>) {
  const reference = join(vm.root, vmReferencePath);
  if ((await realpath(reference)) !== reference)
    throw Error('vm_snapshot_reference');
  const file = await open(reference, readOnlyRegular);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 1024 * 1024)
      throw Error('vm_snapshot_reference');
    const bytes = await file.readFile();
    if (bytes.length !== stat.size) throw Error('vm_snapshot_reference');
    return bytes;
  } finally {
    await file.close();
  }
}

export async function verifyActualVmStorage(
  disks: Pick<
    PersonVmDiskMaintenancePort,
    'withReleaseReadOnlyMount' | 'withResignMount'
  >,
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
  operationId?: string,
) {
  type MountInputs = Parameters<
    Parameters<PersonVmDiskMaintenancePort['withReleaseReadOnlyMount']>[2]
  >;
  const inspect = async (...[mount, image, receipt]: MountInputs) => {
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
    if ((await readMountedSeal(mount)).digest !== vm.referenceDigest)
      throw Error('vm_snapshot_reference');
    return (
      await verifyMountedVmStorage(
        mount,
        receipt,
        vm,
        session,
        originalMount,
        work,
        signal,
        executable,
      )
    ).workProof;
  };
  const disk = { vmId: vm.vmId, tier };
  return operationId
    ? disks.withResignMount(disk, operationId, false, signal, inspect)
    : disks.withReleaseReadOnlyMount(disk, signal, inspect);
}

async function readMountedSeal(mount: string) {
  const stat = await checkedStat(join(mount, vmReferencePath));
  if (
    !stat.isFile() ||
    stat.nlink !== 1n ||
    stat.uid !== BigInt(process.getuid?.() ?? -1) ||
    stat.dev !== (await checkedStat(mount)).dev ||
    (stat.mode & 0o7777n) !== 0o600n ||
    stat.size > 1024n * 1024n
  )
    throw Error('vm_snapshot_reference');
  const bytes = await readSnapshotSeal({ root: mount });
  return { bytes, digest: sha256(bytes) };
}

async function verifyMountedVmStorage(
  mount: string,
  receipt: { volumeUuid: string; inode: string; legacyDevice?: string },
  vm: Pick<
    VmSnapshot,
    'vmId' | 'personId' | 'organizationId' | 'nativeStorageDigests'
  >,
  session: Pick<DEntrySession, 'lane' | 'vmId' | 'employeeInstanceId'>,
  originalMount: string,
  work: WorkDiskReference | undefined,
  signal: AbortSignal,
  executable?: string,
  exportTo?: string,
) {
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
  const output =
    exportTo ??
    (await realpath(await mkdtemp(join(tmpdir(), 'allrice-release-dsh-'))));
  let storageDigest: string;
  try {
    const nativeHome = account
      ? '/.allrice-host-private/dsh'
      : '/work/.allrice/employees/' + session.employeeInstanceId + '/dsh';
    storageDigest = await extractDEntryJournalTree(
      workPath,
      nativeHome,
      output,
      account,
      signal,
      executable,
      exportTo && account
        ? join(exportTo, 'storages/workspace.json')
        : undefined,
    );
    if (
      !exportTo &&
      storageDigest !== vm.nativeStorageDigests[storageKey(session)]
    )
      throw Error('vm_actual_storage_capture_digest');
  } finally {
    if (!exportTo) await rm(output, { recursive: true, force: true });
  }
  return {
    workPath,
    storageDigest,
    workProof: measured && {
      reference: {
        hostPath: join(originalMount, ACCOUNT_WORK_DISK_NAME),
        inode: measured.inode,
        accountImage: {
          volumeUuid: receipt.volumeUuid,
          inode: receipt.inode,
        },
      },
      legacyDevice: receipt.legacyDevice,
    },
  };
}

async function openDEntryCandidateReader(
  entrypoint: string,
  snapshot: Pick<
    Awaited<ReturnType<typeof checkVmSnapshot>>,
    'root' | 'workspace'
  >,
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
    birthOnly?: boolean;
    resign?: ResignVerification;
    sql: NonNullable<ReleaseCheckOptions['sql']>;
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
      if (options.birthOnly) {
        result.status = compatibility;
        continue;
      }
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
            candidate ??= await readCandidateVm(
              options.candidateHost,
              options.resign?.ext4Reader,
            );
          const root = candidate?.root ?? options.vmDiskRoot;
          if (!root) throw Error('vm_candidate_build_identity');
          current.snapshot = await checkVmSnapshot(
            vm,
            session,
            root,
            candidate,
            options.phase,
            options.resign && {
              plan: options.resign.plan,
              ext4Reader: options.resign.ext4Reader,
              operationId: options.resign.operationId,
              sql: options.sql,
              reference: options.resign.references?.get(vm.vmId),
            },
          );
        } catch (error) {
          if (
            error instanceof Error &&
            error.message === 'DSH_NATIVE_RESIGN_VM_LEASE_BUSY'
          )
            throw error;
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
  forResign = false,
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
  if (forResign && sealed.configuration.native.namespaceAgentd)
    throw Error('DSH_NATIVE_RESIGN_ACCOUNT_NAMESPACE_UNAVAILABLE');
  const host = makeReleaseVmHost(sealed.configuration, lane);
  const { native, lifecycle, profiles, verifyAccountLaunch } = host;
  await verifyProductionPersonVmHostArtifacts(
    native,
    AbortSignal.timeout(30_000),
  ).catch((error: unknown) => {
    throw Error(releaseFailure(error, 'vm_candidate_host_artifact'), {
      cause: error,
    });
  });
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
          industryArtifactRoot: accountLaunch.industryArtifactRoot,
          imageProof: accountLaunch.imageProof,
        },
      }),
    },
    restartMemory !== undefined,
  );
  return host;
}

function makeReleaseVmHost(
  configuration: ProductionHostConfiguration,
  lane: Awaited<ReturnType<typeof readDEntryCutoverState>>,
) {
  const { disk, native, lifecycle, memory, egress } = configuration;
  if (
    !egress ||
    (disk.preprovision?.enabled &&
      !supportsPersonVmStoragePlatform(disk.preprovision.platform)) ||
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
  const disks = createPersonVmStorageProvider(disk);
  let accountLaunchVerified = false;
  async function verifyAccountLaunch(signal: AbortSignal) {
    if (accountLaunchVerified) return;
    await verifyProductionAccountLaunch(
      disks.runtime,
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
  return {
    configuration,
    root: disk.root,
    disk: disks.maintenance,
    native,
    lifecycle,
    platformMemory,
    profiles,
    verifyAccountLaunch,
  };
}

async function readCandidateVm(
  host: CandidateVmHost,
  ext4Reader = releaseExt4Reader,
) {
  await access(ext4Reader, constants.X_OK).catch(() => {
    throw Error('vm_work_disk_reader_unavailable');
  });
  return retainedVmHost(host);
}

function retainedVmHost(host: CandidateVmHost, dshVersion?: string) {
  const { native, platformMemory, lifecycle, profiles } = host;
  const { accountLaunch } = native;
  const launch = accountLaunch && {
    artifactRoot: accountLaunch.artifactRoot,
    probeSha256: accountLaunch.probeSha256,
    industryArtifactRoot: accountLaunch.industryArtifactRoot,
    resolveProfile: profiles.resolve,
  };
  return {
    root: host.root,
    disk: host.disk,
    verifyAccountLaunch: host.verifyAccountLaunch,
    microsandboxConfiguration(
      session: Pick<DEntrySession, 'lane' | 'organizationId'>,
    ) {
      return {
        ...native,
        ...(native.namespaceAgentd && { namespace: true as const }),
        memoryMiB:
          session.lane === 'account'
            ? profiles.resolve(session.organizationId).memoryMiB
            : platformMemory,
        restartMemoryEnabled: lifecycle.hostVmBudgetMiB !== undefined,
      };
    },
    verifyGuest: createRetainedGuestArtifactVerifier({
      image: native.image,
      dshVersion,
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
type ReleasePrimary = { artifactId: string; generation: string };
type ReleaseCheckOptions = {
  sql?: Parameters<typeof inspectNativeContextCompatibility>[1];
  verifyControlHistory?: typeof verifyNativeOnceControlHistory;
  phase?: 'pre-stop' | 'stopped';
  release?: ReleaseSource;
  dEntryRetention?: SnapshotInventory;
  vmDiskRoot?: string;
  ext4Reader?: string;
  liveRetention?: boolean;
};
type ResignVerification = {
  plan?: true;
  previousStorage?: ResignStorageCustody;
  references?: Map<string, Buffer>;
  ext4Reader?: string;
  operationId?: string;
};
export function checkNativeReleaseCandidate(
  primary: ReleasePrimary,
  options: ReleaseCheckOptions = {},
) {
  return checkRelease(primary, options);
}

async function checkRelease(
  primary: ReleasePrimary,
  options: ReleaseCheckOptions,
  resign?: ResignVerification,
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
  if (resign?.previousStorage) {
    if (!candidateHost) throw Error('DSH_NATIVE_RESIGN_HOST_REQUIRED');
    assertResignStorageCustody(
      resign.previousStorage,
      candidateHost.configuration.disk,
    );
  }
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
  const sessions = [...contexts.dEntrySessions, ...contexts.dEntryLegacyRoots];
  const approved = options.dEntryRetention ?? dEntryNativeRetentionManifest;
  const fresh =
    options.liveRetention && options.phase === 'stopped' && candidateHost
      ? await realpath(
          await mkdtemp(join(tmpdir(), 'allrice-stopped-retention-')),
        )
      : undefined;
  const dEntry = await (async () => {
    try {
      const inventory = fresh
        ? await measureStoppedRetention(
            candidateHost!,
            contexts,
            sql,
            approved,
            fresh,
            options.ext4Reader,
          )
        : approved;
      return await checkDEntrySessions(primary, sessions, inventory, {
        candidateHost,
        phase: options.phase,
        birthOnly: options.liveRetention && options.phase !== 'stopped',
        vmDiskRoot: options.release ? undefined : options.vmDiskRoot,
        sql,
        resign:
          resign ??
          (options.ext4Reader ? { ext4Reader: options.ext4Reader } : undefined),
      });
    } finally {
      if (fresh) await rm(fresh, { recursive: true, force: true });
    }
  })();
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

type ManagedResignOptions = {
  previous: Pick<ReleaseSource, 'root' | 'sourceSha'>;
  onPrepared?(): Promise<void>;
  publish?: { output: string; approved: CaptureIdentity };
  rollbackReadOnly?: boolean;
  committedPrimary?: ReleasePrimary;
  release: ReleaseSource;
  sql?: ReleaseCheckOptions['sql'];
  dEntryRetention?: SnapshotInventory;
  ext4Reader?: string;
  previousGeneration: string;
  operationId: string;
};

type ResignStorageCustody = Pick<
  ProductionHostConfiguration['disk'],
  'root' | 'keyRoot'
>;

function assertResignStorageCustody(
  previous: ResignStorageCustody,
  candidate: ResignStorageCustody,
) {
  if (
    previous.root !== candidate.root ||
    previous.keyRoot !== candidate.keyRoot
  )
    throw Error('DSH_NATIVE_RESIGN_PREVIOUS_HOST');
}

function assertForwardResign(
  primary: ReleasePrimary,
  previousGeneration: string,
) {
  if (
    checkDshGenerationCompatibility({
      birthGeneration: previousGeneration,
      runtimeGeneration: primary.generation,
      profileId: 'account',
    }) !== 'compatible'
  )
    throw Error('DSH_NATIVE_RESIGN_GENERATION');
}

async function readHardwareResignHosts(
  options: ManagedResignOptions,
  primary?: ReleasePrimary,
) {
  const old = await readPreviousResignHost(
    options.previous,
    options.previousGeneration,
    AbortSignal.timeout(120_000),
  );
  if (old.configuration.native.namespaceAgentd)
    throw Error('DSH_NATIVE_RESIGN_ACCOUNT_NAMESPACE_UNAVAILABLE');
  const lane = await readDEntryCutoverState(options.sql ?? getDatabase());
  const previous = makeReleaseVmHost(old.configuration, lane);
  const current = primary ?? options.committedPrimary;
  const host = current
    ? await readCandidateVmHost(current.artifactId, options.release, lane, true)
    : previous;
  if (!host) throw Error('DSH_NATIVE_RESIGN_HOST_REQUIRED');
  return { old, previous, current, host };
}

/** This is eligibility for an explicit stop, never a release verification. */
export async function planPersonVmReleaseResign(
  primary: ReleasePrimary,
  options: ManagedResignOptions,
) {
  assertForwardResign(primary, options.previousGeneration);
  const sql = options.sql ?? getDatabase();
  const { old: previous, host } = await readHardwareResignHosts(
    options,
    primary,
  );
  const inventory = options.dEntryRetention ?? dEntryNativeRetentionManifest;
  const roster = await readResignRoster(sql, inventory, false);
  assertResignStorageCustody(
    previous.configuration.disk,
    host.configuration.disk,
  );
  if (
    roster.length &&
    previous.configuration.native.image !== host.native.image
  )
    await verifyResignBaseImage(
      host.native,
      roster,
      AbortSignal.timeout(180_000),
    );
  const checked = await checkRelease(
    primary,
    { ...options, phase: 'pre-stop' },
    {
      plan: true,
      previousStorage: previous.configuration.disk,
      ext4Reader: options.ext4Reader,
    },
  );
  if (
    nativeRootDigest(roster.map(({ vm, tier }) => [vm.vmId, tier])) !==
    nativeRootDigest(
      (await readResignRoster(sql, inventory, false)).map(({ vm, tier }) => [
        vm.vmId,
        tier,
      ]),
    )
  )
    throw Error('DSH_NATIVE_RESIGN_VM_ROSTER_CHANGED');
  return { ...checked, retainedVmCount: roster.length };
}

async function withStoppedResignLease<T>(
  sql: NonNullable<ReleaseCheckOptions['sql']>,
  vm: Pick<VmSnapshot, 'vmId' | 'organizationId' | 'personId'>,
  tier: 'warm' | 'cold',
  work: (guard: () => Promise<void>) => Promise<T>,
) {
  // Match the Host's physical lease. The dedicated session owns this lock
  // across the APFS mount; each assertion is one autocommit read.
  const lease = createDedicatedDatabase(sql, {
    max: 1,
    lockTimeoutMs: 400,
    statementTimeoutMs: 1500,
  });
  try {
    const key = 'person-vm:' + vm.personId;
    const [lock] =
      await lease`select pg_try_advisory_lock(hashtextextended(${key},0)) as locked,
      pg_backend_pid() as pid`;
    if (!lock?.locked) throw Error('DSH_NATIVE_RESIGN_VM_LEASE_BUSY');
    const guard = async () => {
      const [proof] =
        await lease`select pg_backend_pid() = ${lock.pid} and exists (
        select 1 from person_virtual_machines
        where person_id=${vm.personId} and organization_id=${vm.organizationId}
          and vm_id=${vm.vmId} and disk_tier=${tier} and phase in ('stopped','cold','deleted')
          and disk_retained and native_created and lease_owner is null
          and egress_receipt is null and holds='[]'::jsonb
        ) and not exists (
        select 1 from allrice_native_once_partitions p
        left join allrice_native_once_close_proofs e on e.partition_id=p.partition_id and e.epoch=p.epoch
        where (p.closed and case when p.epoch=0 then p.close_proof->>'kind'='never_acquired'
          else p.close_proof->>'kind' in ('public_host_backend_drained','verified_process_exit')
            and p.close_proof @> jsonb_build_object('partitionId',p.partition_id,
              'ownerId',p.owner_id,'epoch',p.epoch,'tokenDigest',p.token_digest)
            and jsonb_typeof(p.close_proof->'evidence')='object' and p.close_proof->'evidence'<>'{}'::jsonb
            and e.proof_id=p.close_proof->>'proofId' and e.proof=p.close_proof
          end) is distinct from true
        ) as stopped`;
      if (!proof?.stopped) throw Error('DSH_NATIVE_RESIGN_WRITER_NOT_CLOSED');
    };
    await guard();
    return await work(guard);
  } finally {
    await lease.end({ timeout: 0 });
  }
}

type ResignStorage = Pick<
  DEntrySession,
  'lane' | 'vmId' | 'employeeInstanceId'
>;

async function readRetentionRoster(
  sql: NonNullable<ReleaseCheckOptions['sql']>,
) {
  return sql<
    {
      vm_id: string;
      person_id: string;
      organization_id: string;
      disk_tier: 'warm' | 'cold' | null;
      stopped: boolean;
    }[]
  >`
    select vm_id, person_id, organization_id, disk_tier,
      (phase in ('stopped','cold','deleted') and lease_owner is null
       and egress_receipt is null and holds='[]'::jsonb) as stopped
    from person_virtual_machines
    where disk_retained and native_created order by vm_id`;
}

const originalBirthGeneration = 'dsh-0.2.1-rc.2-687f282';

async function measureStoppedRetention(
  host: NonNullable<CandidateVmHost>,
  contexts: ContextInventory,
  sql: NonNullable<ReleaseCheckOptions['sql']>,
  approved: SnapshotInventory,
  output: string,
  ext4Reader?: string,
  capture?: {
    generation: string;
    dshVersion: string;
    recovered: Map<string, Map<string, string>>;
  },
) {
  if (contexts.controlPartitions.some(({ writerClosed }) => !writerClosed))
    throw Error('DSH_NATIVE_RESIGN_WRITER_NOT_CLOSED');
  const roster = await readRetentionRoster(sql);
  const candidate = retainedVmHost(host, capture?.dshVersion);
  const sessions = new Map<string, DEntrySession[]>();
  for (const row of [
    ...contexts.dEntrySessions,
    ...contexts.dEntryLegacyRoots,
  ]) {
    if (row.purged) continue;
    const rows = sessions.get(row.vmId);
    if (rows) rows.push(row);
    else sessions.set(row.vmId, [row]);
  }
  const inventory = new Map<string, VmSnapshot>();
  for (const row of roster) {
    const {
      vm_id: vmId,
      person_id: personId,
      organization_id: organizationId,
      disk_tier: tier,
    } = row;
    if (!row.stopped || (tier !== 'warm' && tier !== 'cold'))
      throw Error('DSH_NATIVE_RESIGN_WRITER_NOT_CLOSED');
    const owner = { vmId, personId, organizationId };
    const root = join(output, vmId);
    const prior = approved?.get(vmId);
    const roots = sessions.get(vmId) ?? [];
    if (
      (prior &&
        (prior.personId !== personId ||
          prior.organizationId !== organizationId)) ||
      roots.some(
        (session) =>
          session.personId !== personId ||
          session.organizationId !== organizationId ||
          session.diskTier !== tier,
      )
    )
      throw Error('vm_snapshot_identity');
    const snapshot = await withStoppedResignLease(
      sql,
      owner,
      tier,
      async (guard) => {
        const source = candidate.disk.describe({ vmId, tier }).path;
        const sourceImage = await dEntrySourceImageIdentity(source);
        const originalMount = join(candidate.root, 'mounts', vmId);
        const signal = AbortSignal.timeout(180_000);
        const vm = await candidate.disk.withReleaseReadOnlyMount(
          { vmId, tier },
          signal,
          async (mount, backing, receipt) => {
            if (
              backing.inode !== sourceImage.inode ||
              backing.device !== sourceImage.device
            )
              throw Error('vm_work_disk_backing');
            const seal = await readMountedSeal(mount);
            const binding = JSON.parse(seal.bytes.toString('utf8'));
            const work =
              binding.launch === undefined
                ? undefined
                : workDiskReference.parse(binding.launch.workDisk);
            const lane = work ? 'account' : 'legacy';
            if (roots.some((session) => session.lane !== lane))
              throw Error('DSH_NATIVE_RESIGN_MIXED_VM_LAYOUT');
            await readRetainedMicrosandboxConfiguration(
              owner,
              mount,
              originalMount,
              candidate.microsandboxConfiguration({ lane, organizationId }),
              true,
            );
            let workProof;
            if (work) {
              const file = await readPersonVmWorkDiskFile(mount, signal);
              if (
                work.hostPath !== join(originalMount, ACCOUNT_WORK_DISK_NAME) ||
                work.inode !== file.inode ||
                work.accountImage.inode !== receipt.inode ||
                ('volumeUuid' in work.accountImage
                  ? work.accountImage.volumeUuid !== receipt.volumeUuid
                  : work.accountImage.device !==
                    (receipt.legacyDevice ?? backing.device))
              )
                throw Error('vm_work_disk_identity');
              workProof = {
                reference: {
                  hostPath: work.hostPath,
                  inode: file.inode,
                  accountImage: {
                    volumeUuid: receipt.volumeUuid,
                    inode: receipt.inode,
                  },
                },
                legacyDevice: receipt.legacyDevice,
              };
              await candidate.verifyAccountLaunch(signal);
            }
            const verified = await candidate.verifyGuest(
              binding,
              owner,
              signal,
              workProof,
            );
            const snapshot: VmSnapshot = {
              ...owner,
              root,
              sourceImage,
              referenceDigest: seal.digest,
              workDiskDigest: work && nativeRootDigest(binding.launch.workDisk),
              nativeStorageDigests: {},
              recoveredBirths: new Map(prior?.recoveredBirths),
            };
            await mkdir(dirname(join(root, vmReferencePath)), {
              recursive: true,
              mode: 0o700,
            });
            await writeFile(join(root, vmReferencePath), seal.bytes, {
              mode: 0o600,
            });
            const grouped = new Map<string, DEntrySession[]>();
            for (const session of roots) {
              const key = storageKey(session);
              const stored = grouped.get(key);
              if (stored) stored.push(session);
              else grouped.set(key, [session]);
            }
            for (const [key, stored] of grouped) {
              const session = stored[0]!;
              const home = snapshotStorageHome(root, session);
              await mkdir(home, { recursive: true, mode: 0o700 });
              if (work) await mkdir(join(home, 'storages'), { mode: 0o700 });
              const proof = await verifyMountedVmStorage(
                mount,
                receipt,
                snapshot,
                session,
                originalMount,
                work,
                signal,
                ext4Reader,
                home,
              );
              snapshot.nativeStorageDigests[key] = proof.storageDigest;
              if (!capture) continue;
              const reader = await openDEntryCandidateReader(
                currentDshNativeLaunch('restricted').args[0]!,
                {
                  root: join(home, 'sessions'),
                  workspace: work
                    ? join(home, 'storages/workspace.json')
                    : undefined,
                },
              );
              try {
                for (const storedSession of stored) {
                  if (
                    !storedSession.originDigest ||
                    !Object.values(storedSession.checks).every(Boolean)
                  )
                    throw Error('business_reference_mismatch');
                  await reader.check(storedSession, signal);
                }
              } finally {
                await reader.dispose();
              }
            }
            if (capture) {
              const missing = roots.filter(
                (session) =>
                  session.birthArtifact == null &&
                  !snapshot.recoveredBirths.has(session.originDigest!),
              );
              if (missing.length) {
                // Only the original publisher can vouch for a pre-0290 birth.
                // A new seal cannot retroactively prove an old session's birth.
                if (
                  capture.generation !== originalBirthGeneration ||
                  verified.dshVersion !== '0.2.1-rc.2'
                )
                  throw Error('DSH_NATIVE_D_ENTRY_BIRTH_EVIDENCE_MISSING');
                const artifactId = 'sha256:' + binding.artifactSha256;
                const birth = join(root, 'birth', binding.artifactSha256);
                const descriptor = await readFile(
                  host.native.readonlyDshDirectory.descriptorPath,
                );
                if (sha256(descriptor) !== 'sha256:' + binding.descriptorSha256)
                  throw Error('vm_snapshot_reference');
                await mkdir(birth, { recursive: true, mode: 0o700 });
                await writeFile(
                  join(birth, 'allrice-readonly-dsh.json'),
                  seal.bytes,
                  { mode: 0o600 },
                );
                await writeFile(join(birth, 'descriptor.json'), descriptor, {
                  mode: 0o600,
                });
                const references = new Map<string, string>();
                capture.recovered.set(vmId, references);
                for (const session of missing) {
                  const origin = session.originDigest!;
                  snapshot.recoveredBirths.set(origin, {
                    artifactId,
                    birthGeneration: originalBirthGeneration,
                  });
                  references.set(origin, seal.digest);
                }
              }
            }
            return snapshot;
          },
        );
        if (
          nativeRootDigest(await dEntrySourceImageIdentity(source)) !==
          nativeRootDigest(sourceImage)
        )
          throw Error('vm_source_image_identity');
        await guard();
        return vm;
      },
    );
    inventory.set(vmId, snapshot);
    sessions.delete(vmId);
  }
  if (
    sessions.size ||
    nativeRootDigest(await readRetentionRoster(sql)) !==
      nativeRootDigest(roster)
  )
    throw Error('DSH_NATIVE_RESIGN_VM_ROSTER_CHANGED');
  return inventory;
}

function snapshotStorageHome(root: string, session: ResignStorage) {
  return session.lane === 'account'
    ? join(root, 'work/.allrice-host-private/dsh')
    : join(root, 'work/.allrice/employees', session.employeeInstanceId, 'dsh');
}

type CaptureRecord = Omit<VmSnapshot, 'root' | 'recoveredBirths'> & {
  recoveredBirths: {
    originDigest: string;
    artifactId: string;
    birthGeneration: string;
    vmReferenceDigest: string;
  }[];
};
type CaptureManifest = { schemaVersion: 1; vms: CaptureRecord[] };
type CaptureIdentity = { path: string; sha256: string };

async function readCapture(capture?: CaptureIdentity | null) {
  if (!capture) return undefined;
  if ((await realpath(capture.path)) !== capture.path)
    throw Error('vm_snapshot_reference');
  const bytes = await readFile(capture.path);
  if (sha256(bytes) !== capture.sha256) throw Error('vm_snapshot_reference');
  const inventory = readDEntryNativeRetentionManifest(
    capture.path,
    capture.sha256,
  );
  return {
    manifest: JSON.parse(bytes.toString('utf8')) as CaptureManifest,
    inventory,
  };
}

async function writeCapture(output: string, vms: CaptureRecord[]) {
  const path = join(output, 'retention-manifest.json');
  const bytes = Buffer.from(
    JSON.stringify({ schemaVersion: 1, vms }, null, 2) + '\n',
  );
  const digest = sha256(bytes);
  await writeFile(path, bytes, { mode: 0o600, flag: 'wx', flush: true });
  readDEntryNativeRetentionManifest(path, digest);
  await writeFile(
    path + '.sha256',
    digest.slice(7) + '  retention-manifest.json\n',
    {
      mode: 0o600,
      flag: 'wx',
      flush: true,
    },
  );
  return { path, sha256: digest };
}

export async function preserveHistoricalBirthArtifact(
  original: string,
  destination: string,
) {
  const alreadyCaptured = await lstat(destination).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!alreadyCaptured)
    return cp(original, destination, {
      recursive: true,
      force: false,
      errorOnExist: true,
    });
  if (!alreadyCaptured.isDirectory()) throw Error('vm_snapshot_reference');
  // A new session on the same generation may have already produced this witness.
  for (const name of ['allrice-readonly-dsh.json', 'descriptor.json']) {
    if (
      (await fileDigest(join(original, name))) !==
      (await fileDigest(join(destination, name)))
    )
      throw Error('vm_snapshot_reference');
  }
}

export async function captureNativeRetention(options: {
  source: ManagedResignOptions['previous'];
  generation: string;
  output: string;
  prior?: CaptureIdentity | null;
  sql?: ReleaseCheckOptions['sql'];
  ext4Reader?: string;
}) {
  const sql = options.sql ?? getDatabase();
  const previous = await readPreviousResignHost(
    options.source,
    options.generation,
    AbortSignal.timeout(120_000),
  );
  const lane = await readDEntryCutoverState(sql);
  const host = makeReleaseVmHost(previous.configuration, lane);
  await verifyProductionPersonVmHostArtifacts(
    host.native,
    AbortSignal.timeout(30_000),
  );
  const readContexts = () =>
    inspectNativeContextCompatibility(
      {
        generation: options.generation,
        storageRoots: [configuredDshRuntimeRoot()],
        employeePreviewRoot: employeePreviewStorageRoot(),
      },
      sql,
    );
  const contexts = await readContexts();
  if (
    contexts.dEntryUnconfirmed.length ||
    contexts.dEntryOrphanedReceipts.length
  )
    throw Error('DSH_NATIVE_D_ENTRY_INCOMPATIBLE');
  const prior = await readCapture(options.prior);
  const recovered = new Map<string, Map<string, string>>();
  const inventory = await measureStoppedRetention(
    host,
    contexts,
    sql,
    prior?.inventory ?? null,
    options.output,
    options.ext4Reader,
    {
      generation: options.generation,
      dshVersion: previous.dshVersion,
      recovered,
    },
  );
  const vms: CaptureRecord[] = [];
  for (const { root, recoveredBirths, ...vm } of inventory.values()) {
    const historical =
      prior?.manifest.vms.find((row) => row.vmId === vm.vmId)
        ?.recoveredBirths ?? [];
    for (const artifactId of new Set(
      historical.map((birth) => birth.artifactId),
    )) {
      const relativePath = join('birth', artifactId.slice(7));
      await preserveHistoricalBirthArtifact(
        join(prior!.inventory!.get(vm.vmId)!.root, relativePath),
        join(root, relativePath),
      );
    }
    vms.push({
      ...vm,
      recoveredBirths: [
        ...historical,
        ...Array.from(
          recovered.get(vm.vmId) ?? [],
          ([originDigest, vmReferenceDigest]) => ({
            ...recoveredBirths.get(originDigest)!,
            originDigest,
            vmReferenceDigest,
          }),
        ),
      ],
    });
  }
  // Historical birth witnesses survive retirement of the current VM row.
  for (const priorVm of prior?.manifest.vms ?? []) {
    if (inventory.has(priorVm.vmId) || !priorVm.recoveredBirths.length)
      continue;
    await cp(
      join(prior!.inventory!.get(priorVm.vmId)!.root, 'birth'),
      join(options.output, priorVm.vmId, 'birth'),
      { recursive: true },
    );
    vms.push(priorVm);
  }
  if (nativeRootDigest(await readContexts()) !== nativeRootDigest(contexts))
    throw Error('DSH_NATIVE_CONTEXT_INVENTORY_CHANGED');
  return writeCapture(options.output, vms);
}

async function publishResignedCapture(
  output: string,
  approved: CaptureIdentity,
  refreshed: NonNullable<SnapshotInventory>,
  references: Map<string, Buffer>,
) {
  const original = (await readCapture(approved))!;
  const manifests = [];
  for (const vm of original.manifest.vms) {
    const root = join(output, vm.vmId);
    const reference = references.get(vm.vmId);
    const snapshot = refreshed.get(vm.vmId);
    const previous = original.inventory!.get(vm.vmId)!;
    // Expired disks can still own birth receipts. Their historical subtrees
    // are copied as evidence without treating an absent volume as retained.
    if (!snapshot || !reference) {
      if (vm.recoveredBirths.length)
        await cp(join(previous.root, 'birth'), join(root, 'birth'), {
          recursive: true,
        });
      manifests.push(vm);
      continue;
    }
    await cp(previous.root, root, {
      recursive: true,
      force: false,
      errorOnExist: true,
    });
    await rm(join(root, vmReferencePath), { force: true });
    await writeFile(join(root, vmReferencePath), reference, {
      mode: 0o600,
      flag: 'wx',
      flush: true,
    });
    if (sha256(await readSnapshotSeal({ root })) !== snapshot.referenceDigest)
      throw Error('vm_snapshot_reference');
    for (const [key, digest] of Object.entries(vm.nativeStorageDigests)) {
      const lane = key === vm.vmId + '/account' ? 'account' : 'legacy';
      const home = snapshotStorageHome(root, {
        lane,
        vmId: vm.vmId,
        employeeInstanceId: key.split('/').at(-1)!,
      });
      if (
        (await digestDEntryNativeStorage(
          join(home, 'sessions'),
          lane === 'account'
            ? join(home, 'storages/workspace.json')
            : undefined,
        )) !== digest
      )
        throw Error('vm_storage_capture_digest');
    }
    manifests.push({
      ...vm,
      sourceImage: snapshot.sourceImage,
      referenceDigest: snapshot.referenceDigest,
    });
  }
  return writeCapture(output, manifests);
}

async function readResignRoster(
  sql: NonNullable<ReleaseCheckOptions['sql']>,
  inventory: SnapshotInventory,
  stopped: boolean,
  allowUncaptured = false,
) {
  const retained = await readRetentionRoster(sql);
  return retained.flatMap((row) => {
    if (stopped && row.stopped !== true)
      throw Error('DSH_NATIVE_RESIGN_WRITER_NOT_CLOSED');
    const vm = inventory?.get(row.vm_id);
    if (!vm && allowUncaptured) return [];
    if (
      !vm ||
      vm.personId !== row.person_id ||
      vm.organizationId !== row.organization_id ||
      (row.disk_tier !== 'warm' && row.disk_tier !== 'cold')
    )
      throw Error('DSH_NATIVE_RESIGN_VM_CAPTURE_MISSING [' + row.vm_id + ']');
    const lane = vm.workDiskDigest ? ('account' as const) : ('legacy' as const);
    const storages = new Map<string, ResignStorage>();
    for (const key of Object.keys(vm.nativeStorageDigests)) {
      const employeeInstanceId = key.slice((vm.vmId + '/employee/').length);
      const storage = { lane, vmId: vm.vmId, employeeInstanceId };
      if (
        key !== storageKey(storage) ||
        (lane === 'legacy' && !z.uuid().safeParse(employeeInstanceId).success)
      )
        throw Error('DSH_NATIVE_RESIGN_MIXED_VM_LAYOUT');
      storages.set(key, storage);
    }
    return [
      {
        vm,
        tier: row.disk_tier,
        scope: { lane, organizationId: vm.organizationId },
        storages,
      },
    ];
  });
}

async function readResignInventory(
  generation: string,
  sql: NonNullable<ReleaseCheckOptions['sql']>,
  inventory: SnapshotInventory,
  allowUncaptured = false,
) {
  const retained = await readResignRoster(
    sql,
    inventory,
    true,
    allowUncaptured,
  );
  const groups = new Map(retained.map((group) => [group.vm.vmId, group]));
  const contexts = await inspectNativeContextCompatibility(
    {
      generation,
      storageRoots: [configuredDshRuntimeRoot()],
      employeePreviewRoot: employeePreviewStorageRoot(),
    },
    sql,
  );
  if (contexts.controlPartitions.some(({ writerClosed }) => !writerClosed))
    throw Error('DSH_NATIVE_RESIGN_WRITER_NOT_CLOSED');
  for (const session of [
    ...contexts.dEntrySessions,
    ...contexts.dEntryLegacyRoots,
  ]) {
    if (session.purged) continue;
    const group = groups.get(session.vmId);
    if (!group && allowUncaptured && !inventory?.has(session.vmId)) continue;
    if (
      !group ||
      group.vm.personId !== session.personId ||
      group.vm.organizationId !== session.organizationId ||
      group.tier !== session.diskTier ||
      (!allowUncaptured && !group.storages.has(storageKey(session)))
    )
      throw Error(
        'DSH_NATIVE_RESIGN_VM_CAPTURE_MISSING [' + session.vmId + ']',
      );
  }
  return retained;
}

async function verifyResignBaseImage(
  native: Pick<
    ReturnType<typeof makeReleaseVmHost>['native'],
    'image' | 'publicImageCache'
  >,
  groups: readonly { scope: { lane: 'account' | 'legacy' } }[],
  signal: AbortSignal,
) {
  if (
    !native.publicImageCache ||
    groups.some(({ scope }) => scope.lane !== 'account')
  )
    throw Error('vm_resign_system_disk_layout');
  return readPublicImageFlatRoot(native.publicImageCache, native.image, signal);
}

async function runStoppedResign(
  options: ManagedResignOptions,
  action: 'apply' | 'rollback' | 'inspect-rollback',
  primary?: ReleasePrimary,
  preparedGroups?: Awaited<ReturnType<typeof readResignInventory>>,
  verifiedHosts?: Awaited<ReturnType<typeof readHardwareResignHosts>>,
) {
  const sql = options.sql ?? getDatabase();
  const inventory = options.dEntryRetention ?? dEntryNativeRetentionManifest;
  const { old, previous, current, host } =
    verifiedHosts ?? (await readHardwareResignHosts(options, primary));
  const assertPreviousJournal = async () => {
    assertNativeJournalContractCovers(
      old.journalContract,
      (await readNativeJournalContractHighWater(sql)).highWater,
    );
  };
  await assertPreviousJournal();
  if (current)
    assertResignStorageCustody(
      previous.configuration.disk,
      host.configuration.disk,
    );
  await verifyProductionPersonVmHostArtifacts(
    previous.native,
    AbortSignal.timeout(30_000),
  );
  if (primary) {
    const { stdout } = await execFileAsync(host.native.binary, ['--version'], {
      signal: AbortSignal.timeout(10_000),
      env: {
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        HOME: options.release.root,
      },
    });
    if (!/\b0\.7\.16\b/.test(stdout))
      throw Error('DSH_NATIVE_RESIGN_MICROSANDBOX_VERSION');
  }
  const originalHost = retainedVmHost(previous, old.dshVersion);
  const candidate = options.rollbackReadOnly
    ? originalHost
    : await readCandidateVm(host, options.ext4Reader);
  const baseUpgrade = previous.native.image !== host.native.image;
  const groups =
    preparedGroups ??
    (await readResignInventory(
      options.previousGeneration,
      sql,
      inventory,
      options.rollbackReadOnly === true,
    ));
  const replacementSystemDisk =
    action === 'apply' && baseUpgrade && groups.length
      ? await verifyResignBaseImage(
          host.native,
          groups,
          AbortSignal.timeout(180_000),
        )
      : undefined;
  const operation = createPersonVmResignSwitchover(originalHost.disk);
  const transact = async (
    { vm, tier, scope, storages }: (typeof groups)[number],
    step: keyof typeof operation,
  ) => {
    const originalMount = join(originalHost.root, 'mounts', vm.vmId);
    const source = originalHost.disk.describe({ vmId: vm.vmId, tier }).path;
    const signal = AbortSignal.timeout(600_000);
    return withStoppedResignLease(sql, vm, tier, async (assertStopped) => {
      if (
        action === 'apply' &&
        nativeRootDigest(await dEntrySourceImageIdentity(source)) !==
          nativeRootDigest(vm.sourceImage)
      )
        throw Error('vm_source_image_identity');
      const readWork = (raw: unknown) => {
        const launch = z
          .object({ launch: z.object({ workDisk: workDiskReference }) })
          .safeParse(raw);
        if (scope.lane === 'legacy') {
          if (raw && typeof raw === 'object' && 'launch' in raw)
            throw Error('vm_work_disk_layout');
          return;
        }
        if (
          !launch.success ||
          launch.data.launch.workDisk.hostPath !==
            join(originalMount, ACCOUNT_WORK_DISK_NAME) ||
          nativeRootDigest(
            (raw as { launch: { workDisk: unknown } }).launch.workDisk,
          ) !== vm.workDiskDigest
        )
          throw Error('vm_work_disk_identity');
        return launch.data.launch.workDisk;
      };
      const measureAccount = async (
        original: unknown,
        mount: string,
        backing: {
          volumeUuid: string;
          device: string;
          inode: string;
          legacyDevice?: string;
        },
      ) => {
        const work = readWork(original);
        if (!work) return;
        const file = await readPersonVmWorkDiskFile(mount, signal);
        if (
          work.inode !== file.inode ||
          work.accountImage.inode !== backing.inode ||
          ('volumeUuid' in work.accountImage
            ? work.accountImage.volumeUuid !== backing.volumeUuid
            : work.accountImage.device !==
              (backing.legacyDevice ?? backing.device))
        )
          throw Error('vm_work_disk_identity');
        return {
          reference: {
            hostPath: work.hostPath,
            inode: file.inode,
            accountImage: {
              volumeUuid: backing.volumeUuid,
              inode: backing.inode,
            },
          },
          legacyDevice: backing.legacyDevice,
        };
      };
      const request: PersonVmResignRequest = {
        phase: 'stopped',
        operationId: options.operationId,
        scope: {
          vmId: vm.vmId,
          personId: vm.personId,
          organizationId: vm.organizationId,
        },
        tier,
        originalDigest: vm.referenceDigest,
        imageInode: vm.sourceImage.inode,
        signal,
        assertStopped,
        async readNativeName(mount) {
          const { paths } = await readRetainedMicrosandboxConfiguration(
            vm,
            mount,
            originalMount,
            originalHost.microsandboxConfiguration(scope),
            true,
          );
          if (action === 'apply')
            await readRetainedMicrosandboxConfiguration(
              vm,
              mount,
              originalMount,
              candidate.microsandboxConfiguration(scope),
              true,
            );
          if (paths.upgrade === 'pending')
            throw Error('vm_retained_configuration');
          return (
            'allrice-' + vm.vmId + (paths.upgrade === 'complete' ? '-web' : '')
          );
        },
        ...(scope.lane === 'account' && {
          async readSystemDisk(mount: string) {
            return readRetainedLegacyPersonVmRootDisk(
              mount,
              originalMount,
              vm,
              signal,
            );
          },
        }),
        async readStorage(mount, original, backing) {
          // Apply requires the exact approved live observation. Recovery is
          // tied to the original image inode and the on-volume receipt's
          // stable volume UUID, which survive a host device renumbering.
          if (action === 'apply' && backing.device !== vm.sourceImage.device)
            throw Error('vm_work_disk_backing');
          const work = readWork(original);
          await measureAccount(original, mount, backing);
          let workPath: string | undefined;
          for (const session of storages.values()) {
            const proof = await verifyMountedVmStorage(
              mount,
              backing,
              vm,
              session,
              originalMount,
              work,
              signal,
              options.ext4Reader,
            );
            workPath = proof.workPath;
          }
          return {
            storageDigest: nativeRootDigest(vm.nativeStorageDigests),
            workDigest: await fileDigest(
              workPath ??
                (work
                  ? (await readPersonVmWorkDiskFile(mount, signal)).hostPath
                  : await readRetainedLegacyPersonVmRootDisk(
                      mount,
                      originalMount,
                      vm,
                      signal,
                    )),
              signal,
            ),
          };
        },
        original: {
          controlsHost:
            previous.native.readonlyCommandMemoryDirectory.hostDirectory,
          async verify(reference, mount, backing) {
            if (scope.lane === 'account')
              await originalHost.verifyAccountLaunch(signal);
            await originalHost.verifyGuest(
              reference,
              vm,
              signal,
              await measureAccount(reference, mount, backing),
            );
          },
        },
        ...(options.committedPrimary && {
          async verifyApplied(reference, mount, backing) {
            if (scope.lane === 'account')
              await candidate.verifyAccountLaunch(signal);
            await candidate.verifyGuest(
              reference,
              vm,
              signal,
              await measureAccount(reference, mount, backing),
            );
          },
        }),
        ...(action === 'apply' && {
          candidate: {
            controlsHost:
              host.native.readonlyCommandMemoryDirectory.hostDirectory,
            rollbackJournalContract: old.journalContract.current,
            ...(baseUpgrade && { systemDisk: replacementSystemDisk }),
            async prepare(original, mount, backing) {
              if (scope.lane === 'account')
                await candidate.verifyAccountLaunch(signal);
              return candidate.verifyGuest.prepareReplacement(
                original,
                vm,
                signal,
                await measureAccount(original, mount, backing),
              );
            },
            async verify(reference, mount, backing) {
              await candidate.verifyGuest(
                reference,
                vm,
                signal,
                await measureAccount(reference, mount, backing),
              );
            },
          } satisfies PersonVmResignRequest['candidate'],
        }),
      };
      const result = await operation[step](request);
      return {
        ...result,
        sourceImage: await dEntrySourceImageIdentity(source),
      };
    });
  };
  // Before write authorization the captures may be stale from ordinary
  // activity. Prove original custody with no transaction files on disk.
  if (options.rollbackReadOnly) {
    for (const group of groups) await transact(group, 'inspectOriginal');
    return {
      refreshed: new Map(inventory),
      references: new Map<string, Buffer>(),
      rolledBack: [],
      resignedVmCount: 0,
    };
  }
  // Prove the entire fleet before the first writable attachment.
  // Each mutation repeats the relevant checks under its physical lease.
  const inspections = [];
  for (const group of groups) {
    const result = await transact(
      group,
      action === 'apply' ? 'prepare' : 'inspect',
    );
    if (action === 'inspect-rollback')
      inspections.push({
        vmId: group.vm.vmId,
        referenceDigest: group.vm.referenceDigest,
        sourceImage: result.sourceImage,
      });
  }
  await assertPreviousJournal();
  if (action === 'inspect-rollback')
    return {
      refreshed: new Map(inventory),
      references: new Map<string, Buffer>(),
      rolledBack: inspections,
      resignedVmCount: 0,
    };
  if (action === 'apply') await options.onPrepared?.();
  const refreshed = new Map(inventory);
  const references = new Map<string, Buffer>();
  const rolledBack = [];
  let resignedVmCount = 0;
  for (const group of groups) {
    const result = await transact(group, action);
    const { vm } = group;
    if (action === 'rollback') {
      rolledBack.push({
        vmId: vm.vmId,
        referenceDigest: result.digest,
        sourceImage: result.sourceImage,
      });
      continue;
    }
    if (!result.intent) throw Error('DSH_NATIVE_RESIGN_CANDIDATE_REQUIRED');
    if (result.status === 'applied') resignedVmCount++;
    refreshed.set(vm.vmId, {
      ...vm,
      sourceImage: result.sourceImage,
      referenceDigest: result.digest,
    });
    references.set(
      vm.vmId,
      Buffer.from(result.intent.candidate.reference, 'base64'),
    );
  }
  return { refreshed, references, rolledBack, resignedVmCount };
}

export async function applyPersonVmReleaseResign(
  primary: ReleasePrimary,
  options: ManagedResignOptions,
) {
  assertForwardResign(primary, options.previousGeneration);
  const verifiedHosts = await readHardwareResignHosts(options, primary);
  const prepared = await readResignInventory(
    primary.generation,
    options.sql ?? getDatabase(),
    options.dEntryRetention ?? dEntryNativeRetentionManifest,
  );
  await checkRelease(
    primary,
    { ...options, phase: 'stopped' },
    {
      plan: true,
      ext4Reader: options.ext4Reader,
      operationId: options.operationId,
    },
  );
  const { refreshed, references, resignedVmCount } = await runStoppedResign(
    options,
    'apply',
    primary,
    prepared,
    verifiedHosts,
  );
  const checked = await checkRelease(
    primary,
    { ...options, phase: 'stopped', dEntryRetention: refreshed },
    {
      references,
      ext4Reader: options.ext4Reader,
      operationId: options.operationId,
    },
  );
  const refreshedCapture =
    options.publish &&
    (await publishResignedCapture(
      options.publish.output,
      options.publish.approved,
      refreshed,
      references,
    ));
  return { ...checked, resignedVmCount, refreshedCapture };
}

export async function inspectPersonVmReleaseRollback(
  options: ManagedResignOptions,
) {
  return (await runStoppedResign(options, 'inspect-rollback')).rolledBack;
}

export async function rollbackPersonVmReleaseResign(
  options: ManagedResignOptions,
) {
  return (await runStoppedResign(options, 'rollback')).rolledBack;
}
