import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { chunkHasVisibleText } from '@deepseek-ai/dsh-llm';
import { isDeepStrictEqual } from 'node:util';
import {
  SESSION_FORMAT_VERSION,
  type SessionEvent,
} from '@deepseek-ai/dsh-session';
import type { PersonDisk } from '@allrice/person-vm';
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

import type { ThreadTrajectorySourcePort } from './http.js';

type ReadHot = (
  pin: ThreadJournalPin,
  focusAt: number,
  signal: AbortSignal,
) => Promise<ThreadJournalProjection | null>;

export function createThreadTrajectorySource(
  readHot: ReadHot,
  maintenance: ThreadTrajectoryDiskReader | undefined,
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
        !maintenance ||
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
      await assertSamePin();
      const bytes = await maintenance.inspectWorkDiskObject(
        { vmId: pin.vmId, tier: pin.diskTier },
        { journalPath, assertStopped: assertSamePin, signal },
      );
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
