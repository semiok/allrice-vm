import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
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

/** CI is pinned to V1. The fixture describes the public V2 wire projection.
 * For the isolated RC leg use a package.json from a disposable rc.4 install.
 * Setting the path is fail-loud: a missing or wrong RC never uses the fixture. */
export async function scheduleV2Rehearsal() {
  const moduleBase = process.env.ALLRICE_SCHEDULE_V2_RC_MODULE_BASE;
  if (moduleBase) {
    const require = createRequire(moduleBase);
    const packages = [
      'dsh-schedule',
      'dsh-storage',
      'dsh-storage-domain',
      'dsh-util-time',
    ].map((name) => `@deepseek-ai/${name}`);
    const actual = await Promise.all(
      packages.map((name) => import(pathToFileURL(require.resolve(name)).href)),
    );
    for (const name of ['dsh-schedule', 'dsh-util-time'])
      if (require(`@deepseek-ai/${name}/package.json`).version !== '0.3.0-rc.4')
        throw Error('Wrong Schedule V2 rehearsal version');
    const [schedule, storage, domain, time] = actual;
    return {
      schedule,
      domain,
      time,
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
