import type { Context } from '@deepseek-ai/cordis';
import { ScheduleId } from '@deepseek-ai/dsh-schedule';
import { SessionId } from '@deepseek-ai/dsh-session/types';
import type { PersonVmBinding } from '@allrice/person-vm';
import { withDEntryScheduleRetirement } from '@allrice/database';

type ScheduleAddress = Readonly<{ id: string; sessionId: string }>;
type NativeScheduleRetirement = Readonly<{
  active(signal: AbortSignal): Promise<readonly ScheduleAddress[]>;
  delete(address: ScheduleAddress, signal: AbortSignal): Promise<void>;
}>;

export function createNativeScheduleRetirement(
  ctx: Pick<Context, 'schedule'>,
): NativeScheduleRetirement {
  return {
    async active(signal) {
      signal.throwIfAborted();
      const catalog = await ctx.schedule.catalog();
      signal.throwIfAborted();
      return catalog
        .filter((entry) => entry.status === 'active')
        .map(({ id, sessionId }) => ({ id, sessionId }));
    },
    async delete({ id, sessionId }, signal) {
      await ctx.schedule.delete(
        { id: ScheduleId(id), sessionId: SessionId(sessionId) },
        signal,
      );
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
    for (const nativeSessionId of sessionIds) {
      signal.throwIfAborted();
      await assertHostCurrent(signal);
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
    }
    return results;
  };
}
