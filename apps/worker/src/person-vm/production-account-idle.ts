import { performance } from 'node:perf_hooks';
import {
  sameDEntryAccountHost,
  sameDEntryAccountVm,
  type DEntryAccountHostKey,
} from '@allrice/contracts';
import {
  createDEntryTaskQueue,
  hasUnfinishedDEntryA2Writes,
  hasUnfinishedDEntryHostToolOperations,
  runDEntryCutoverWrite,
  type DEntryAccountHostStore,
} from '@allrice/database';
import {
  PersonVmError,
  type PersonVmService,
  type PersonVmStore,
} from '@allrice/person-vm';
import type { DEntryAccountHostProcessPort } from '../native-web/account-host-supervisor.js';
import type { StageAAccountControlPort } from '../native-web/account-runtime.js';

const unavailable = () => new PersonVmError('ACTIVITY_UNKNOWN');
const quietQueue = (activity: { active: number; queued: number } | null) =>
  activity !== null && !activity.active && !activity.queued;

/** The account supervisor already samples all locally owned generations.
 * Keep CPU and calendar activity authority in the authenticated Native Host,
 * and let the physical lease exclude browser writers and A4 submissions. */
export function createProductionAccountIdle(input: {
  native: Pick<
    StageAAccountControlPort,
    'readIdleSample' | 'idleSampleCurrent'
  >;
  store: PersonVmStore;
  account: DEntryAccountHostStore;
  service(): Pick<PersonVmService, 'stopIdleAccount'>;
  enabled(host: DEntryAccountHostKey): boolean;
  idleMs: number;
  sampleIntervalMs: number;
  leaseTtlMs: number;
  now?: () => Date;
  monotonic?: () => number;
}) {
  const { native } = input;
  const readNative = native.readIdleSample;
  const now = input.now ?? (() => new Date());
  const monotonic = input.monotonic ?? (() => performance.now());
  const clock = new Map<
    string,
    {
      host: DEntryAccountHostKey;
      revision: number;
      physicalActivity: string;
      since: Date;
      sinceMono: number;
      sampled: number;
    }
  >();
  const transitions = new Set<string>();
  const queue = createDEntryTaskQueue(undefined, input.account, {
    requireCutover: true,
  });
  const withIdleFence: DEntryAccountHostProcessPort['withIdleFence'] = async (
    host,
    signal,
    operation,
  ) => {
    const { personId } = host;
    if (!readNative || !input.enabled(host) || transitions.has(personId)) {
      clock.delete(personId);
      return operation(null);
    }

    let offered = false;
    try {
      const started = monotonic();
      const [scope, physical] = await Promise.all([
        input.account.read(personId),
        input.store.read(personId),
      ]);
      if (
        !scope ||
        scope.phase !== 'running' ||
        !sameDEntryAccountHost(scope.key, host) ||
        !physical?.instanceId ||
        physical.phase !== 'running' ||
        physical.leaseOwner ||
        physical.holds.length ||
        !sameDEntryAccountVm(host, {
          ...physical,
          instanceId: physical.instanceId,
        })
      )
        throw unavailable();
      // An open A2 operation already disproves idle. Don't request native
      // terminal or session inventories while a live page PTY owns a permit.
      if (await hasUnfinishedDEntryA2Writes(host)) {
        clock.delete(personId);
        return operation(null);
      }
      const sample = await readNative(host, signal);
      if (
        !sample.quiet ||
        !quietQueue(await queue.readHostActivity(host)) ||
        (await hasUnfinishedDEntryA2Writes(host)) ||
        (await hasUnfinishedDEntryHostToolOperations(host))
      ) {
        clock.delete(personId);
        return operation(null);
      }
      signal.throwIfAborted();
      const sampled = monotonic();
      if (sampled - started > input.sampleIntervalMs) {
        clock.delete(personId);
        return operation(null);
      }
      const before = clock.get(personId);
      const continuous =
        before &&
        sameDEntryAccountHost(before.host, host) &&
        before.revision === sample.revision &&
        before.physicalActivity === physical.lastActivityAt &&
        sampled - before.sampled <= input.sampleIntervalMs * 2 &&
        scope.lastActivityAt.getTime() <= before.since.getTime();
      const window = continuous
        ? { ...before, sampled }
        : {
            host,
            revision: sample.revision,
            physicalActivity: physical.lastActivityAt,
            since: now(),
            sinceMono: sampled,
            sampled,
          };
      clock.set(personId, window);
      if (sampled - window.sinceMono < input.idleMs) return operation(null);

      transitions.add(personId);
      try {
        return await runDEntryCutoverWrite('account', signal, (assertRelease) =>
          input.store.withLease(
            personId,
            { now, ttlMs: input.leaseTtlMs },
            async (lease) => {
              const owner = lease.ownerToken;
              const row = lease.row;
              if (
                !owner ||
                !row?.instanceId ||
                row.holds.length ||
                row.lastActivityAt !== window.physicalActivity ||
                !sameDEntryAccountVm(host, {
                  ...row,
                  instanceId: row.instanceId,
                })
              )
                return operation(null);
              const active = AbortSignal.any([signal, lease.signal]);
              const verify = async (probe: AbortSignal, stopId?: string) => {
                const checking = AbortSignal.any([probe, active]);
                if (!input.enabled(host)) throw unavailable();
                await assertRelease(checking);
                await lease.guard();
                const sample = await readNative(host, checking, {
                  owner,
                  stopId,
                });
                if (
                  !sample.quiet ||
                  sample.revision !== window.revision ||
                  !quietQueue(await queue.readHostActivity(host, owner)) ||
                  (await hasUnfinishedDEntryA2Writes(host)) ||
                  (await hasUnfinishedDEntryHostToolOperations(host))
                )
                  throw unavailable();
                checking.throwIfAborted();
                if (!native.idleSampleCurrent?.(host, window.revision))
                  throw unavailable();
              };
              await verify(active);
              offered = true;
              return operation({
                sample: {
                  host,
                  continuousIdleSince: window.since,
                  continuousIdleMs: monotonic() - window.sinceMono,
                  nextWakeAt: null,
                  queued: 0,
                  active: 0,
                  activePtys: 0,
                  activeSchedules: 0,
                  cleanup: 'joined',
                },
                freezeOwner: owner,
                async stop(stopId, lifetime) {
                  const result = await input
                    .service()
                    .stopIdleAccount(
                      host,
                      lease,
                      stopId,
                      lifetime,
                      (checking) => verify(checking, stopId),
                    );
                  return result === 'undispatched'
                    ? { kind: 'undispatched' }
                    : {
                        kind: 'stopped',
                        proof: { kind: 'vm-stopped', host, receiptId: stopId },
                      };
                },
              });
            },
          ),
        );
      } finally {
        transitions.delete(personId);
        clock.delete(personId);
      }
    } catch (error) {
      clock.delete(personId);
      if (
        !offered &&
        error instanceof PersonVmError &&
        error.code === 'ACTIVITY_UNKNOWN'
      )
        return operation(null);
      throw error;
    }
  };
  return {
    withIdleFence,
    stopping: () => transitions.size > 0,
    forget: (personId: string) => clock.delete(personId),
  };
}
