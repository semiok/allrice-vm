import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { chunkHasVisibleText } from '@deepseek-ai/dsh-llm';
import { isDeepStrictEqual } from 'node:util';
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

export function createStoppedThreadJournalReader(
  store: Pick<PostgresPersonVmStore, 'withLease'>,
  maintenance: ThreadTrajectoryDiskReader,
  readPin = readThreadJournalPin,
) {
  return async (
    id: string,
    expected: ThreadJournalPin,
    journalPath: readonly string[],
    signal: AbortSignal,
  ) => {
    let bytes: Buffer | undefined;
    try {
      return await store.withLease(
        expected.personId,
        {
          now: () => new Date(),
          ttlMs: 30_000,
          beforeClaim(row) {
            signal.throwIfAborted();
            if (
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
          },
        },
        async ({ signal: lost, ownerToken, withTransaction }) => {
          const active = AbortSignal.any([signal, lost]);
          const assertStopped = async () => {
            active.throwIfAborted();
            if (!ownerToken || !withTransaction)
              throw new PersonVmError('LEASE_LOST');
            const current = await withTransaction((tx) =>
              readPin(id, tx, ownerToken),
            );
            if (!isDeepStrictEqual(current, expected))
              throw new PersonVmError('LEASE_LOST');
            active.throwIfAborted();
          };
          // The existing physical lease orders mount custody against starts,
          // restore and deletion. Every PG proof ends before the disk I/O.
          await assertStopped();
          bytes = await maintenance.inspectWorkDiskObject(
            { vmId: expected.vmId, tier: expected.diskTier },
            { journalPath, assertStopped, signal: active },
          );
          await assertStopped();
          return bytes;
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
      const journalPath = [
        `--work-employees-${cwd[1]}--`,
        pin.nativeSessionId,
        `session.v${SESSION_FORMAT_VERSION}.jsonl`,
      ];
      const bytes = await readStopped(id, pin, journalPath, signal);
      try {
        if (bytes.length === 0 || bytes.length > 1024 * 1024) return null;
        const projected = await readOfflineJournal(
          pin,
          journalPath,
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
  const launch = currentDshNativeLaunch('restricted');
  const root = await mkdtemp(
    join(await realpath(tmpdir()), 'allrice-thread-read-'),
  );
  try {
    const file = join(root, ...journalPath);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, bytes, { mode: 0o600, flag: 'wx', signal });
    const journal = await readNativeDiagnosticJournalAt(
      launch.args[0]!,
      { nativeSessionId: pin.nativeSessionId, storageNamespace: root },
      signal,
      pin.cwd,
    );
    return projectThreadJournal(journal.events as readonly SessionEvent[], at, {
      expand: journal.expand as ThreadStreamReader['expand'],
      visible: chunkHasVisibleText,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
