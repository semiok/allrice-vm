import type { PersonVmBinding } from '@allrice/person-vm';
import {
  subscribeDEntryEmployeeArchive,
  withDEntryScheduleRetirement,
} from '@allrice/database';
import type { NativeWebOwner } from '../native-web/owner.js';

type ScheduleAddress = Readonly<{ id: string; sessionId: string }>;
type NativeScheduleRetirement = Readonly<{
  active(signal: AbortSignal): Promise<readonly ScheduleAddress[]>;
  delete(address: ScheduleAddress, signal: AbortSignal): Promise<void>;
}>;

export function createNativeScheduleRetirement(
  owner: Pick<NativeWebOwner, 'readScheduleCatalog' | 'runSchedule'>,
  assertHostCurrent: (signal: AbortSignal) => Promise<void>,
): NativeScheduleRetirement {
  return {
    async active(signal) {
      const catalog = await owner.readScheduleCatalog(
        assertHostCurrent,
        signal,
      );
      return catalog
        .filter((entry) => entry.status === 'active')
        .map(({ id, sessionId }) => ({ id, sessionId }));
    },
    async delete(address, signal) {
      const result = await owner.runSchedule(
        'schedule/delete',
        {
          request: address,
        },
        assertHostCurrent,
        signal,
      );
      if (!result.ok) throw Error('D_ENTRY_SCHEDULE_RETIREMENT_UNCONFIRMED');
    },
  };
}

/** Run on initial Host adoption and whenever an authoritative revocation is
 * observed. The native catalog is the queue of outstanding retirement work.
 * A committed-but-unacknowledged delete is resolved by catalog readback. */
export function createDEntryBusinessScheduleRetirement(input: {
  host: PersonVmBinding;
  native: NativeScheduleRetirement;
  assertHostCurrent(signal: AbortSignal): Promise<void>;
}) {
  const { host, native, assertHostCurrent } = input;
  const exact = (tasks: readonly ScheduleAddress[]) => {
    if (
      new Set(tasks.map(({ id }) => id)).size !== tasks.length ||
      tasks.some(({ id, sessionId }) => !id || !sessionId)
    )
      throw Error('D_ENTRY_SCHEDULE_CATALOG_INVALID');
    return tasks;
  };
  return async (signal: AbortSignal) => {
    await assertHostCurrent(signal);
    const snapshot = exact(await native.active(signal));
    const sessionIds = new Set(snapshot.map(({ sessionId }) => sessionId));
    const results = [];
    const failures: unknown[] = [];
    for (const nativeSessionId of sessionIds) {
      signal.throwIfAborted();
      await assertHostCurrent(signal);
      try {
        const result = await withDEntryScheduleRetirement(
          {
            organizationId: host.organizationId,
            personId: host.personId,
            vmId: host.vmId,
            nativeSessionId,
          },
          host,
          signal,
          async (active) => {
            const live = exact(await native.active(active)).filter(
              (task) => task.sessionId === nativeSessionId,
            );
            let failure: unknown;
            for (const task of live) {
              await assertHostCurrent(active);
              try {
                await native.delete(task, active);
              } catch (error) {
                failure = error;
              }
            }
            await assertHostCurrent(active);
            if (
              exact(await native.active(active)).some(
                (entry) => entry.sessionId === nativeSessionId,
              )
            )
              throw failure ?? Error('D_ENTRY_SCHEDULE_RETIREMENT_UNCONFIRMED');
            active.throwIfAborted();
            return live.length;
          },
        );
        results.push({ nativeSessionId, ...result });
      } catch (error) {
        signal.throwIfAborted();
        failures.push(error);
      }
    }
    if (failures.length)
      throw new AggregateError(
        failures,
        'D_ENTRY_SCHEDULE_RETIREMENT_UNCONFIRMED',
      );
    return results;
  };
}

/** Account Host installation for A8. Subscribe before the initial scan so an
 * archive or withdrawal racing adoption schedules a second pass. The shared
 * notification owner reconnects and reconciles missed commits. */
export async function installDEntryBusinessScheduleRetirement(input: {
  host: PersonVmBinding;
  owner: Pick<NativeWebOwner, 'readScheduleCatalog' | 'runSchedule'>;
  lifetime: AbortSignal;
  assertHostCurrent(signal: AbortSignal): Promise<void>;
  reportFailure(error: unknown): void;
}) {
  const stopped = new AbortController();
  const signal = AbortSignal.any([stopped.signal, input.lifetime]);
  const sweep = createDEntryBusinessScheduleRetirement({
    host: input.host,
    native: createNativeScheduleRetirement(
      input.owner,
      input.assertHostCurrent,
    ),
    assertHostCurrent: input.assertHostCurrent,
  });
  let retry: NodeJS.Timeout | undefined;
  let dirty = false;
  let running: Promise<void> | undefined;
  function refresh() {
    signal.throwIfAborted();
    dirty = true;
    return (running ??= Promise.resolve().then(async () => {
      try {
        while (dirty && !signal.aborted) {
          dirty = false;
          await sweep(signal);
        }
      } finally {
        running = undefined;
      }
    }));
  }
  async function notify() {
    if (signal.aborted) return;
    try {
      await refresh();
    } catch (error) {
      if (signal.aborted) return;
      input.reportFailure(error);
      if (retry === undefined) {
        retry = setTimeout(() => {
          retry = undefined;
          void notify();
        }, 2000);
        retry.unref();
      }
    }
  }
  const unsubscribe = await subscribeDEntryEmployeeArchive(
    input.host,
    async (employeeId) => {
      // Ordinary instance notifications already reach the roster callback.
      if (employeeId === null) await notify();
    },
    signal,
    notify,
  );
  async function close() {
    stopped.abort();
    clearTimeout(retry);
    await unsubscribe();
    await running?.catch(() => undefined);
  }
  await notify();
  return close;
}
