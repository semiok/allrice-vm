import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type * as NativeCordis from '@deepseek-ai/cordis';
import type * as NativePersistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import type * as NativeSession from '@deepseek-ai/dsh-session';
import {
  DSH_INSTALLED_DISTRIBUTION,
  NATIVE_JOURNAL_CONTRACT,
} from '@allrice/contracts';
import {
  assertNativeJournalContractCovers,
  checkDshGenerationCompatibility,
  dEntryNativeRetentionManifest,
  inspectNativeContextCompatibility,
  nativeRootDigest,
  readNativeJournalContractHighWater,
  readSealedPersonVmHostConfiguration,
  resolveDEntryNativeBirthDigest,
  verifyServiceBuildIdentity,
  type readDEntryNativeRetentionManifest,
} from '@allrice/database';
import {
  parseNativeScheduleControlReference,
  verifyNativeOnceControlHistory,
} from '../native-schedule-once-loader.js';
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

async function checkVmSnapshot(
  vm: VmSnapshot,
  session: DEntrySession,
  diskRoot: string,
) {
  if (!session.diskTier) throw Error('vm_source_image_identity');
  const sourcePath = join(diskRoot, session.diskTier, vm.vmId + '.sparseimage');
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
    if (session.lane === 'account') {
      const work = workDiskReference.safeParse(binding.launch?.workDisk);
      if (
        !work.success ||
        work.data.hostPath !==
          join(diskRoot, 'mounts', vm.vmId, 'work-4.1.ext4') ||
        vm.workDiskDigest !== nativeRootDigest(binding.launch.workDisk)
      )
        throw Error('vm_work_disk_identity');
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
    if (
      (await digestDEntryNativeStorage(root, workspace)) !==
      vm.nativeStorageDigests[storageKey(session)]
    )
      throw Error('vm_storage_capture_digest');
    return { root, workspace, assertSource };
  } finally {
    await file.close();
  }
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
        if (session.receipts.length) {
          // Pending inputs are durable before the Agent consumes them. Never
          // use an inherited event as evidence of a write to this session.
          const accepted = new Map<string, number>();
          for (const event of events.slice(handle.inheritedEventCount)) {
            const messages =
              event.type === 'agent/inbox/spliced'
                ? event.data.inserted
                : event.type === 'user/message'
                  ? [event.data]
                  : [];
            for (const { id } of messages)
              if (!accepted.has(id)) accepted.set(id, event.seq);
          }
          if (
            !session.receipts.every(
              ({ id, cursor }) =>
                Number.isSafeInteger(cursor) &&
                (accepted.get(id) ?? Infinity) <= cursor &&
                cursor <= (events.at(-1)?.seq ?? -1),
            )
          )
            throw Error('native_history_receipt');
        }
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
  explicitDiskRoot?: string,
) {
  const reports = [];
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
  try {
    for (const session of sessions.toSorted((a, b) =>
      storageKey(a).localeCompare(storageKey(b)),
    )) {
      const { birthArtifact, originDigest, purged, receipts, ...identity } =
        session;
      const checks = {
        ...identity.checks,
        vmStorageRoot: false,
        nativeHistory: false,
      };
      const result = {
        ...identity,
        checks,
        runtimeGeneration: primary.generation,
        birthGeneration: null as string | null,
        birthArtifactId: null as string | null,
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
        await current?.reader?.dispose();
        current = { storageKey: key };
        try {
          explicitDiskRoot ??= await readCandidateDiskRoot(primary.artifactId);
          current.snapshot = await checkVmSnapshot(
            vm,
            session,
            explicitDiskRoot,
          );
        } catch (error) {
          current.storageFailure = releaseFailure(
            error,
            'vm_storage_unreadable',
          );
        }
      }
      checks.vmStorageRoot = Boolean(current.snapshot);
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
    await current?.reader?.dispose();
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
  return error instanceof Error && /^(?:vm|native)_[a-z_]+$/.test(error.message)
    ? error.message
    : fallback;
}

async function readCandidateDiskRoot(artifactId: string) {
  const approved = currentDshNativeControlArtifact();
  if (approved.artifactId !== artifactId) throw Error('vm_candidate_artifact');
  const build = await verifyServiceBuildIdentity({
    entrypoint: join(approved.root, 'apps/worker/dist/index.js'),
    service: 'worker',
    mode: 'production',
  });
  const config = build && (await readSealedPersonVmHostConfiguration(build));
  const disk = z
    .object({ disk: z.object({ root: z.string() }) })
    .safeParse(config?.configuration);
  if (
    !disk.success ||
    !isAbsolute(disk.data.disk.root) ||
    resolve(disk.data.disk.root) !== disk.data.disk.root
  )
    throw Error('vm_candidate_disk_root');
  return disk.data.disk.root;
}

function storageKey(session: DEntrySession) {
  return session.lane === 'account'
    ? session.vmId + '/account'
    : session.vmId + '/employee/' + session.employeeInstanceId;
}

/** deploy-dev's pre-stop check of a release candidate, after the caller has
 * installed and launch-checked its primary (MET-221). Contexts bind to the DSH
 * generation and the journal contract, not to an artifact ID: this checks the
 * generation, that the contract reads every journal already written, that every
 * pin is under this deployment's storage roots, and that each control
 * partition's history is readable with the candidate. It writes nothing and
 * reads no close observations: stop_job proves the old Worker exited. Every
 * failure carries the DSH_NATIVE_ prefix deploy-dev reports. */
export async function checkNativeReleaseCandidate(
  primary: { artifactId: string; generation: string },
  options: {
    sql?: Parameters<typeof inspectNativeContextCompatibility>[1];
    verifyControlHistory?: typeof verifyNativeOnceControlHistory;
    dEntryRetention?: SnapshotInventory;
    vmDiskRoot?: string;
  } = {},
) {
  const ignoredSettings = checkRetiredDshNativeSettings();
  if (primary.generation !== DSH_INSTALLED_DISTRIBUTION.generation)
    throw Error('DSH_NATIVE_ARTIFACT_GENERATION');
  const journal = await readNativeJournalContractHighWater(options.sql);
  assertNativeJournalContractCovers(NATIVE_JOURNAL_CONTRACT, journal.highWater);
  const storageRoots = [
    configuredDshRuntimeRoot(),
    employeePreviewStorageRoot(),
  ];
  const contexts = await inspectNativeContextCompatibility(
    { generation: primary.generation, storageRoots },
    options.sql,
  );
  if (contexts.pinsOutsideStorageRoots)
    throw Error(
      `DSH_NATIVE_CONTEXT_STORAGE_MOVED ${contexts.pinsOutsideStorageRoots} pins outside ${storageRoots.join(', ')}`,
    );
  if (contexts.incompatibleRetainedChats || contexts.incompatiblePins)
    throw Error(
      `DSH_NATIVE_CONTEXT_INCOMPATIBLE [${contexts.incompatibleRetainedChats} retained chats, ${contexts.incompatiblePins} pins]`,
    );
  const verify = options.verifyControlHistory ?? verifyNativeOnceControlHistory;
  let controlSessionsVerified = 0;
  let controlSessionsInitializing = 0;
  for (const partition of contexts.controlPartitions) {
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
    options.vmDiskRoot,
  );
  const unconfirmed = contexts.dEntryUnconfirmed;
  if (dEntry.incompatible || unconfirmed.length) {
    const first = dEntry.sessions.find(
      ({ status }) => status !== 'compatible' && status !== 'purged_vm',
    );
    const detail = first
      ? `${first.status} ${first.vmId}/${first.nativeSessionId}`
      : `unconfirmed_creation ${unconfirmed[0]!.vm_id}/${unconfirmed[0]!.thread_id}`;
    throw Error(
      `DSH_NATIVE_D_ENTRY_INCOMPATIBLE [${dEntry.incompatible + unconfirmed.length} affected, ${detail}]\n` +
        JSON.stringify({ ...dEntry, unconfirmed }),
    );
  }
  const latestJournal = await readNativeJournalContractHighWater(options.sql);
  assertNativeJournalContractCovers(
    NATIVE_JOURNAL_CONTRACT,
    latestJournal.highWater,
  );
  const latest = await inspectNativeContextCompatibility(
    { generation: primary.generation, storageRoots },
    options.sql,
  );
  if (nativeRootDigest(latest) !== nativeRootDigest(contexts))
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
