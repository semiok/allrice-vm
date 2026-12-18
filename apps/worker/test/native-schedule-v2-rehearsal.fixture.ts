import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll } from 'vitest';
import { createNativeScheduleV2Codec } from '../src/native-schedule-v2-storage.ts';
import type { NativeScheduleV2Descriptor } from '../src/native-schedule-v2-storage.ts';

export const scheduleV2Descriptor = {
  name: 'schedule',
  version: 2,
  compatibleVersions: [1],
  tables: ['tasks'],
  hasGlobal: false,
} satisfies NativeScheduleV2Descriptor;
class FixtureStorageError extends Error {
  constructor(
    readonly code: 'closed' | 'unknown-state',
    message: string,
  ) {
    super(message);
  }
}

const version = '0.3.0-rc.4';
const packages = [
  'dsh-schedule',
  'dsh-storage',
  'dsh-storage-domain',
  'dsh-util-time',
].map((name) => `@deepseek-ai/${name}`);
let release: string | undefined;
let installation: Promise<string> | undefined;
afterAll(async () => {
  if (release) await rm(release, { recursive: true, force: true });
});
async function installRelease() {
  const temporary = resolve('.local');
  await mkdir(temporary, { recursive: true });
  release = await mkdtemp(join(temporary, 'allrice-schedule-v2-'));
  // Each DB suite owns this external npm prefix. The workspace and its pnpm
  // lock stay pinned to rc.2. Imports start only after npm exits successfully.
  await promisify(execFile)(
    'npm',
    [
      'install',
      '--prefix',
      release,
      '--registry',
      'https://registry.npmjs.org',
      '--no-package-lock',
      '--ignore-scripts',
      '--no-fund',
      '--no-audit',
      '--prefer-offline',
      '--fetch-retries=3',
      '--fetch-retry-mintimeout=1000',
      '--fetch-retry-maxtimeout=5000',
      ...packages.map((name) => `${name}@${version}`),
    ],
    { cwd: release, timeout: 90_000 },
  );
  return join(release, 'package.json');
}

/** The optional static leg is for unit callers. Real database/driver cases pass
 * required=true, so CI acquires the RC or fails without a substitute. */
export async function scheduleV2Rehearsal(required = false) {
  const moduleBase =
    process.env.ALLRICE_SCHEDULE_V2_RC_MODULE_BASE ??
    (required ? await (installation ??= installRelease()) : undefined);
  if (moduleBase) {
    const require = createRequire(moduleBase);
    for (const name of packages) {
      const manifest = join(dirname(require.resolve(name)), '../package.json');
      if (JSON.parse(await readFile(manifest, 'utf8')).version !== version)
        throw Error('Wrong Schedule V2 rehearsal version');
    }
    const actual = await Promise.all(
      [...packages, '@deepseek-ai/cordis'].map(
        (name) => import(pathToFileURL(require.resolve(name)).href),
      ),
    );
    const [schedule, storage, domain, time, cordis] = actual;
    return {
      schedule,
      domain,
      time,
      cordis,
      codec: createNativeScheduleV2Codec({
        scheduleDomain: schedule.scheduleDomain,
        StorageError: storage.StorageError,
      }),
    };
  }
  const fixtureSchema = {
    parse(raw: {
      sessionId?: string;
      target?: { kind: string; sessionId?: string };
      involvedSessionIds?: string[];
      status: string;
      lastDelivery?: { targetSessionId?: string };
      deliveryHistory?: {
        records: { targetSessionId?: string }[];
        earlierRecordsUnavailable: boolean;
        earlierRecordsPruned?: boolean;
      };
    }) {
      const { sessionId, lastDelivery, deliveryHistory, ...task } =
        structuredClone(raw);
      const target = task.target ?? { kind: 'session', sessionId };
      const receipt = (r: { targetSessionId?: string }) => ({
        ...r,
        targetSessionId: r.targetSessionId ?? target.sessionId,
      });
      return {
        ...task,
        target,
        status: task.status === 'inactive' ? 'ended' : task.status,
        involvedSessionIds: task.involvedSessionIds ?? [target.sessionId],
        ...(lastDelivery ? { lastDelivery: receipt(lastDelivery) } : {}),
        deliveryHistory: {
          records: (
            deliveryHistory?.records ?? (lastDelivery ? [lastDelivery] : [])
          ).map(receipt),
          earlierRecordsUnavailable:
            deliveryHistory?.earlierRecordsUnavailable ?? true,
          earlierRecordsPruned: deliveryHistory?.earlierRecordsPruned ?? false,
        },
      };
    },
  };
  return {
    codec: createNativeScheduleV2Codec({
      scheduleDomain: {
        name: 'schedule',
        version: 2,
        compatibleVersions: [1],
        tables: {
          tasks: {
            valueSchema: {
              parse: (raw) =>
                fixtureSchema.parse(
                  raw as Parameters<typeof fixtureSchema.parse>[0],
                ),
            },
          },
        },
      },
      StorageError: FixtureStorageError,
    }),
  };
}
