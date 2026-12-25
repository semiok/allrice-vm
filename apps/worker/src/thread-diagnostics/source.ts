import {
  lstat,
  mkdir,
  mkdtemp,
  opendir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { addAbortSignal } from 'node:stream';
import { chunkHasVisibleText } from '@deepseek-ai/dsh-llm';
import { isDeepStrictEqual } from 'node:util';
import { constants, createZstdDecompress } from 'node:zlib';
import {
  SESSION_FORMAT_VERSION,
  type SessionEvent,
} from '@deepseek-ai/dsh-session';
import {
  PersonVmError,
  type PersonDisk,
  type PostgresPersonVmStore,
} from '@allrice/person-vm';
import {
  readThreadJournalPin,
  threadJournalPublicationKey,
  type ThreadJournalPin,
} from '@allrice/database/thread-diagnostics';
import { currentDshNativeLaunch } from '../harness/dsh-native-artifact.js';
import { readNativeDiagnosticJournalAt } from '../harness/native-run-diagnostics.js';
import {
  projectThreadJournal,
  threadJournalMaxBytes,
  type ThreadJournalProjection,
  type ThreadStreamReader,
} from '../native-web/account-capabilities/thread-diagnostics/journal.js';
import type { ThreadTrajectorySourcePort } from './http.js';

/** The Ops-PR1 maintenance port supplies this exact signature on disk owners. */
export interface ThreadTrajectoryDiskReader {
  inspectWorkDiskObject(
    disk: PersonDisk,
    input: {
      journalPath: readonly string[];
      assertStopped: () => Promise<void>;
      signal: AbortSignal;
    },
  ): Promise<Buffer>;
}

type ReadHot = (
  pin: ThreadJournalPin,
  focusAt: number,
  signal: AbortSignal,
) => Promise<ThreadJournalProjection | null>;
const journalName = `session.v${SESSION_FORMAT_VERSION}.jsonl`;
const scratchPrefix = 'allrice-thread-read-';

export async function cleanStoppedThreadJournalScratch(directory = tmpdir()) {
  const owner = process.getuid?.();
  if (owner === undefined) return;
  const root = await realpath(directory);
  for await (const entry of await opendir(root)) {
    const match = /^allrice-thread-read-([1-9][0-9]{0,9})-[a-z0-9]{6}$/i.exec(
      entry.name,
    );
    if (!entry.isDirectory() || !match) continue;
    try {
      process.kill(Number(match[1]), 0);
      continue;
    } catch (error) {
      if (!(
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'ESRCH'
      ))
        continue;
    }
    const path = join(root, entry.name);
    const detail = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (
      detail?.isDirectory() &&
      detail.uid === owner &&
      (detail.mode & 0o777) === 0o700
    )
      await rm(path, { recursive: true, force: true });
  }
}

export function createStoppedThreadJournalReader(
  store: Pick<PostgresPersonVmStore, 'withLease'>,
  maintenance: ThreadTrajectoryDiskReader,
  readPin = readThreadJournalPin,
) {
  return async (
    id: string,
    expected: ThreadJournalPin,
    journalDirectory: readonly string[],
    signal: AbortSignal,
  ) => {
    let bytes: Buffer | undefined;
    try {
      signal.throwIfAborted();
      return await store.withLease(
        expected.personId,
        {
          now: () => new Date(),
          ttlMs: 0,
          readOnlyInspection: true,
        },
        async ({ row, signal: lost, withTransaction }) => {
          const active = AbortSignal.any([signal, lost]);
          active.throwIfAborted();
          if (
            !withTransaction ||
            !row ||
            row.personId !== expected.personId ||
            row.organizationId !== expected.organizationId ||
            row.vmId !== expected.vmId ||
            row.instanceId !== expected.instanceId ||
            String(row.leaseEpoch) !== expected.leaseEpoch ||
            row.phase !== expected.phase ||
            !['stopped', 'cold'].includes(row.phase) ||
            row.diskTier !== expected.diskTier ||
            !row.diskRetained ||
            row.leaseOwner ||
            row.egressReceipt
          )
            throw new PersonVmError('LEASE_LOST');
          const assertStopped = async () => {
            active.throwIfAborted();
            const current = await withTransaction((tx) => readPin(id, tx));
            if (
              !current ||
              current.leased ||
              !isDeepStrictEqual(current, expected)
            )
              throw new PersonVmError('LEASE_LOST');
            active.throwIfAborted();
          };
          // The existing physical lease orders mount custody against starts,
          // restore and deletion. Every PG proof ends before the disk I/O.
          await assertStopped();
          const disk = { vmId: expected.vmId, tier: expected.diskTier };
          const inspect = (name: string) =>
            maintenance.inspectWorkDiskObject(disk, {
              journalPath: [...journalDirectory, name],
              assertStopped,
              signal: active,
            });
          let compressed = true;
          try {
            bytes = await inspect(journalName + '.zstd');
          } catch (error) {
            if (!(error instanceof PersonVmError) || error.code !== 'NOT_FOUND')
              throw error;
            await assertStopped();
            compressed = false;
            bytes = await inspect(journalName);
          }
          await assertStopped();
          return { bytes, compressed };
        },
      );
    } catch (error) {
      bytes?.fill(0);
      throw error;
    }
  };
}

export function createThreadTrajectorySource(
  readHot: ReadHot,
  readStopped: ReturnType<typeof createStoppedThreadJournalReader> | undefined,
  readPin = readThreadJournalPin,
): ThreadTrajectorySourcePort {
  return {
    async read(target, signal) {
      const id = target.diagnostic.id;
      const pin = await readPin(id);
      signal.throwIfAborted();
      if (!pin) return null;
      const assertSamePin = async () => {
        signal.throwIfAborted();
        if (!isDeepStrictEqual(pin, await readPin(id)))
          throw Error('THREAD_TRAJECTORY_PIN_CHANGED');
        signal.throwIfAborted();
      };
      const at = Date.parse(target.diagnostic.at);
      if (pin.phase === 'running') {
        const projected = await readHot(pin, at, signal);
        if (projected) await assertSamePin();
        return (
          projected && { ...projected, pin: threadJournalPublicationKey(pin) }
        );
      }

      if (
        !readStopped ||
        !['stopped', 'cold'].includes(pin.phase) ||
        pin.leased ||
        pin.egress
      )
        return null;
      // Account roots have one fixed project layout on the work disk. Restrict
      // discovery to that root and current journal generation; old layouts and
      // unfamiliar IDs have no fallback that walks other sessions' files.
      const cwd = /^\/work\/employees\/([a-f0-9-]{36})$/i.exec(pin.cwd);
      if (
        !cwd ||
        !/^(?:(?:session|dsh)-)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(
          pin.nativeSessionId,
        )
      )
        return null;
      const journalDirectory = [
        `--work-employees-${cwd[1]}--`,
        pin.nativeSessionId,
      ];
      const { bytes, compressed } = await readStopped(
        id,
        pin,
        journalDirectory,
        signal,
      );
      try {
        if (bytes.length === 0 || bytes.length > 1024 * 1024) return null;
        signal.throwIfAborted();
        const projected = await readOfflineJournal(
          pin,
          [
            ...journalDirectory,
            compressed ? journalName + '.zstd' : journalName,
          ],
          bytes,
          at,
          signal,
        );
        await assertSamePin();
        return { ...projected, pin: threadJournalPublicationKey(pin) };
      } finally {
        bytes.fill(0);
      }
    },
  };
}

async function readOfflineJournal(
  pin: ThreadJournalPin,
  journalPath: readonly string[],
  bytes: Buffer,
  at: number,
  signal: AbortSignal,
) {
  const compression = journalPath.at(-1)?.endsWith('.zstd') ? 'zstd' : 'none';
  if (compression === 'zstd') {
    // Bound expansion before handing the unchanged frames to the native reader.
    const decoder = addAbortSignal(
      signal,
      createZstdDecompress({
        finishFlush: constants.ZSTD_e_flush,
        params: { [constants.ZSTD_d_windowLogMax]: 23 },
      }),
    );
    decoder.end(bytes);
    let expandedBytes = 0;
    for await (const chunk of decoder) {
      expandedBytes += chunk.length;
      if (expandedBytes > threadJournalMaxBytes)
        throw Error('THREAD_JOURNAL_TOO_LARGE');
    }
  }
  signal.throwIfAborted();
  const launch = currentDshNativeLaunch('restricted');
  const root = await mkdtemp(
    join(await realpath(tmpdir()), `${scratchPrefix}${process.pid}-`),
  );
  try {
    const file = join(root, ...journalPath);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, bytes, { mode: 0o600, flag: 'wx', signal });
    const journal = await readNativeDiagnosticJournalAt(
      launch.args[0]!,
      { nativeSessionId: pin.nativeSessionId, storageNamespace: root },
      signal,
      {
        expectedCwd: pin.cwd,
        compression,
      },
    );
    return projectThreadJournal(journal.events as readonly SessionEvent[], at, {
      expand: journal.expand as ThreadStreamReader['expand'],
      visible: chunkHasVisibleText,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
