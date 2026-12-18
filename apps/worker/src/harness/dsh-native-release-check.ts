import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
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
  readNativeJournalContractHighWater,
  resolveDEntryNativeBirthDigest,
  type readDEntryNativeRetentionManifest,
} from '@allrice/database';
import {
  parseNativeScheduleControlReference,
  verifyNativeOnceControlHistory,
} from '../native-schedule-once-loader.js';
import {
  checkRetiredDshNativeSettings,
  currentDshNativeLaunch,
} from './dsh-native-artifact.js';
import {
  configuredDshRuntimeRoot,
  employeePreviewStorageRoot,
} from './dsh/runtime-pool.js';
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence';

type SnapshotInventory = ReturnType<typeof readDEntryNativeRetentionManifest>;
type VmSnapshot =
  NonNullable<SnapshotInventory> extends Map<string, infer Vm> ? Vm : never;
type ContextInventory = Awaited<
  ReturnType<typeof inspectNativeContextCompatibility>
>;
type DEntrySession =
  | ContextInventory['dEntrySessions'][number]
  | ContextInventory['dEntryLegacyRoots'][number];

async function checkVmSnapshot(vm: VmSnapshot, session: DEntrySession) {
  const reference = join(vm.root, 'microsandbox/allrice-readonly-dsh.json');
  if ((await realpath(reference)) !== reference)
    throw Error('vm_snapshot_reference');
  const file = await open(
    reference,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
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
        ? binding.organizationId !== vm.organizationId ||
          !binding.launch?.workDisk
        : binding.organizationId !== undefined &&
          binding.organizationId !== vm.organizationId)
    )
      throw Error('vm_snapshot_identity');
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
    return root;
  } finally {
    await file.close();
  }
}

async function openDEntryCandidateReader(entrypoint: string, root: string) {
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
  const ctx = new Context();
  try {
    await ctx.plugin(backend.default ?? backend, { root }).await();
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
          (session.presetId != null &&
            header.agentPreset !== session.presetId) ||
          (header.parentSession ?? null) !== session.parentNativeSessionId
        )
          throw Error('native_session_identity');
        await handle.read(0, undefined, { signal });
      },
      dispose: () => ctx.fiber.dispose(),
    };
  } catch (error) {
    await ctx.fiber.dispose();
    throw error;
  }
}

async function checkDEntrySessions(
  primary: { artifactId: string; generation: string },
  sessions: DEntrySession[],
  inventory: SnapshotInventory,
) {
  const reports = [];
  // Rows are ordered by VM in the single PG snapshot. At most one candidate
  // reader is open at a time and no file I/O holds the PG snapshot connection.
  let current:
    | {
        storageKey: string;
        root?: string;
        reader?: Awaited<ReturnType<typeof openDEntryCandidateReader>>;
      }
    | undefined;
  try {
    for (const session of sessions.toSorted((a, b) =>
      storageKey(a).localeCompare(storageKey(b)),
    )) {
      const { birthArtifact, originDigest, purged, ...identity } = session;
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
          current.root = await checkVmSnapshot(vm, session);
        } catch {
          // Each affected session receives the same storage failure.
        }
      }
      checks.vmStorageRoot = Boolean(current.root);
      if (compatibility !== 'compatible') {
        result.status = compatibility;
        continue;
      }
      if (!current.root) {
        result.status = 'vm_storage_unreadable';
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
          current.root,
        );
        await current.reader.check(session, AbortSignal.timeout(15_000));
        checks.nativeHistory = true;
      } catch {
        result.status = 'native_history_unreadable';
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
  );
  if (dEntry.incompatible)
    throw Error('DSH_NATIVE_D_ENTRY_INCOMPATIBLE ' + JSON.stringify(dEntry));
  const latestJournal = await readNativeJournalContractHighWater(options.sql);
  assertNativeJournalContractCovers(
    NATIVE_JOURNAL_CONTRACT,
    latestJournal.highWater,
  );
  const latest = await inspectNativeContextCompatibility(
    { generation: primary.generation, storageRoots },
    options.sql,
  );
  if (
    JSON.stringify(latest.dEntrySessions) !==
      JSON.stringify(contexts.dEntrySessions) ||
    JSON.stringify(latest.dEntryLegacyRoots) !==
      JSON.stringify(contexts.dEntryLegacyRoots)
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
