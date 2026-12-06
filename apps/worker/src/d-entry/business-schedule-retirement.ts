import {
  sameDEntryAccountHost,
  type DEntryAccountHostKey,
} from '@allrice/contracts';
import {
  createLinkedAbortSignal,
  type PersonVmBinding,
} from '@allrice/person-vm';
import {
  subscribeDEntryEmployeeArchive,
  withDEntryScheduleRetirement,
  type DEntryAccountHostStore,
} from '@allrice/database';

type ScheduleAddress = Readonly<{ id: string; sessionId: string }>;
export type NativeScheduleRetirement = Readonly<{
  active(signal: AbortSignal): Promise<readonly ScheduleAddress[]>;
  delete(address: ScheduleAddress, signal: AbortSignal): Promise<void>;
}>;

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
          async (active, beforeDelete) => {
            const live = exact(await native.active(active)).filter(
              (task) => task.sessionId === nativeSessionId,
            );
            let failure: unknown;
            for (const task of live) {
              await assertHostCurrent(active);
              await beforeDelete();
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
  host: DEntryAccountHostKey;
  native: NativeScheduleRetirement;
  lifetime: AbortSignal;
  assertHostCurrent(signal: AbortSignal): Promise<void>;
  reportFailure(error: unknown): void;
}) {
  const stopped = new AbortController();
  const subscription = createLinkedAbortSignal([
    stopped.signal,
    input.lifetime,
  ]);
  const signal = subscription.signal;
  const sweep = createDEntryBusinessScheduleRetirement({
    host: input.host,
    native: input.native,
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
  ).catch((error: unknown) => {
    subscription.dispose();
    throw error;
  });
  async function close() {
    stopped.abort();
    clearTimeout(retry);
    await unsubscribe();
    await running?.catch(() => undefined);
  }
  try {
    await notify();
    signal.throwIfAborted();
    return close;
  } catch (error) {
    try {
      await close();
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        'D_ENTRY_SCHEDULE_RETIREMENT_CLOSE_FAILED',
      );
    }
    throw error;
  }
}

/** Retire schedules only from a published A3 generation, with the transport
 * lifetime belonging to that same managed job. It does not depend on a page. */
export function createAccountScheduleRetirementOwner(input: {
  store: Pick<DEntryAccountHostStore, 'read'>;
  lifetime: AbortSignal;
  reportFailure(error: unknown): void;
}) {
  const closing = new AbortController();
  const lifetime = AbortSignal.any([input.lifetime, closing.signal]);
  type Source = {
    host: DEntryAccountHostKey;
    jobId: string;
    revoked: AbortSignal;
    native: NativeScheduleRetirement;
  };
  type Installed = {
    source: Source;
    ready: Promise<() => Promise<void>>;
    disconnect(): void;
    close(): Promise<void>;
  };
  const owners = new Map<string, Installed>();
  const drains = new Set<Promise<void>>();

  function retire(entry: Installed) {
    const { personId } = entry.source.host;
    if (owners.get(personId) === entry) owners.delete(personId);
    const joined = entry.close();
    if (drains.has(joined)) return joined;
    drains.add(joined);
    void joined.then(() => drains.delete(joined), input.reportFailure);
    return joined;
  }

  return {
    async ready(source: Source, signal: AbortSignal) {
      const { host, jobId, revoked, native } = source;
      using access = createLinkedAbortSignal([lifetime, revoked, signal]);
      const caller = access.signal;
      caller.throwIfAborted();
      const row = await input.store.read(host.personId);
      caller.throwIfAborted();
      if (
        row?.phase !== 'running' ||
        row.jobId !== jobId ||
        !sameDEntryAccountHost(row.key, host)
      )
        throw Error('D_ENTRY_SCHEDULE_RETIREMENT_HOST_REPLACED');
      const previous = owners.get(host.personId);
      if (
        previous &&
        sameDEntryAccountHost(previous.source.host, host) &&
        previous.source.jobId === jobId &&
        previous.source.revoked === revoked
      ) {
        await previous.ready;
        signal.throwIfAborted();
        return;
      }
      const predecessor = previous && retire(previous);
      const stop = new AbortController();
      const active = createLinkedAbortSignal([
        lifetime,
        revoked,
        stop.signal,
      ]).signal;
      async function assertHostCurrent(signal: AbortSignal) {
        using proof = createLinkedAbortSignal([active, signal]);
        const checking = proof.signal;
        checking.throwIfAborted();
        const row = await input.store.read(host.personId);
        if (
          row?.phase !== 'running' ||
          row.jobId !== jobId ||
          !sameDEntryAccountHost(row.key, host)
        )
          throw Error('D_ENTRY_SCHEDULE_RETIREMENT_HOST_REPLACED');
        checking.throwIfAborted();
      }
      const ready = (async () => {
        await predecessor;
        await assertHostCurrent(active);
        return installDEntryBusinessScheduleRetirement({
          host,
          native,
          lifetime: active,
          assertHostCurrent,
          reportFailure: input.reportFailure,
        });
      })();
      let close: Promise<void> | undefined;
      const disconnect = () => void retire(entry).catch(() => {});
      const entry: Installed = {
        source,
        ready,
        disconnect,
        close() {
          stop.abort();
          revoked.removeEventListener('abort', disconnect);
          return (close ??= ready.then(
            (dispose) => dispose(),
            // The installer owns and joins failed startup; the ready caller
            // receives that same failure before the entry is discarded.
            () => {},
          ));
        },
      };
      owners.set(host.personId, entry);
      revoked.addEventListener('abort', entry.disconnect, { once: true });
      if (revoked.aborted) entry.disconnect();
      try {
        await ready;
      } catch (error) {
        await retire(entry);
        throw error;
      }
      caller.throwIfAborted();
    },
    async close() {
      closing.abort();
      for (const entry of [...owners.values()]) retire(entry);
      const results = await Promise.allSettled(drains);
      const errors = results.flatMap((r) =>
        r.status === 'rejected' ? [r.reason] : [],
      );
      if (errors.length)
        throw new AggregateError(
          errors,
          'D_ENTRY_SCHEDULE_RETIREMENT_CLOSE_FAILED',
        );
    },
  };
}
