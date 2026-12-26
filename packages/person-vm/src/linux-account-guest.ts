import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import type { PersonVmBinding } from './contract.ts';
import {
  createLinuxEmployeeIsolation,
  type LinuxEmployeeAuthority,
  type LinuxEmployeeRequest,
} from './linux-employee-isolation.ts';
import {
  employeeGuestDirectory,
  enrolledLinuxAccountEmployeeIds,
  linuxAccountWorkspaceUid,
  provisionLinuxEmployeeHostLayout,
  provisionLinuxEmployeeLayout,
  type LinuxEmployeeRuntimeSeal,
} from './linux-employee-layout.ts';

/** The roster supplies UUIDs from PG. Stable IDs keep retained workspace
 * ownership across new Guest boots; the isolation provider rejects collisions. */
export function linuxAccountEmployeeLayout(employeeId: string) {
  const id = employeeId.toLowerCase();
  if (
    id !== employeeId ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
  )
    throw Error('ACCOUNT_GUEST_EMPLOYEE_ID_INVALID');
  const uid =
    200_000 + (createHash('sha256').update(id).digest().readUInt32BE() >>> 2);
  return {
    employeeId: id,
    uid: linuxAccountWorkspaceUid,
    previousAccountUid: uid,
  };
}

/** Runs in the trusted Linux Guest boot path over the attached work volume. */
export async function provisionLinuxAccountGuest(
  employeeIds: readonly string[],
  signal?: AbortSignal,
  namespace = false,
) {
  const layouts = employeeIds.map(linuxAccountEmployeeLayout);
  if (!layouts.length)
    provisionLinuxEmployeeHostLayout(
      signal ?? new AbortController().signal,
      namespace,
    );
  if (
    new Set(layouts.map(({ previousAccountUid }) => previousAccountUid))
      .size !== layouts.length
  )
    throw Error('ACCOUNT_GUEST_EMPLOYEE_UID_CONFLICT');
  for (const layout of layouts)
    await provisionLinuxEmployeeLayout(layout, signal, namespace);
}

type CurrentSession = Readonly<{
  binding: DEntryEmployeeSessionBinding;
  revoked: AbortSignal;
  peerEmployeeIds?: readonly string[];
}>;
type AccountGuestAuthority = Readonly<{
  readSession(
    sessionId: string,
    signal: AbortSignal,
    peerEmployeeIds?: readonly string[],
  ): Promise<CurrentSession | null>;
  readCapabilityViews(
    origin: DEntryEmployeeSessionBinding,
    request: LinuxEmployeeRequest,
    signal: AbortSignal,
  ): ReturnType<LinuxEmployeeAuthority['readViews']>;
}>;

function scopeMatches(
  binding: PersonVmBinding,
  session: DEntryEmployeeSessionBinding,
) {
  return (
    binding.personId === session.personId &&
    binding.organizationId === session.organizationId &&
    binding.vmId === session.vmId &&
    session.cwd === employeeGuestDirectory(session.employeeInstanceId)
  );
}

async function confirmPageTerminalAuthority(
  assertCurrent: (signal: AbortSignal) => Promise<void>,
  watch: AbortSignal,
) {
  // The watch can live for hours. Release each read's abort listeners when
  // it settles, so one completed observation cannot retain the next one.
  async function read(deadline: AbortSignal) {
    watch.throwIfAborted();
    deadline.throwIfAborted();
    const active = new AbortController();
    const revoke = () => active.abort(watch.reason);
    const expire = () => active.abort(deadline.reason);
    watch.addEventListener('abort', revoke, { once: true });
    deadline.addEventListener('abort', expire, { once: true });
    try {
      await assertCurrent(active.signal);
    } finally {
      watch.removeEventListener('abort', revoke);
      deadline.removeEventListener('abort', expire);
    }
  }

  // Budget one retry for a slow Worker read during a tool turn.
  const budget = AbortSignal.timeout(3_000);
  const first = AbortSignal.timeout(1_000);
  try {
    await read(first);
  } catch (error) {
    watch.throwIfAborted();
    budget.throwIfAborted();
    const reason =
      error instanceof Error && error.name === 'AbortError'
        ? error.cause
        : error;
    if (!first.aborted || reason !== first.reason) throw error;
    await read(budget);
  }
}

/** A2 command/file/PTY entry driven by A1 facts. Each admitted operation owns
 * its principal revocation signal and namespace until actual join. */
export function createLinuxAccountGuest(input: {
  binding: PersonVmBinding;
  seal: LinuxEmployeeRuntimeSeal;
  authority: AccountGuestAuthority;
  lifetime: AbortSignal;
}) {
  const closing = new AbortController();
  const workers = new Set<ReturnType<typeof createLinuxEmployeeIsolation>>();
  let pendingClose: Promise<void> | undefined;
  async function release(
    worker: ReturnType<typeof createLinuxEmployeeIsolation>,
  ) {
    await worker.close();
    workers.delete(worker);
  }
  return {
    async run(
      sessionId: string,
      request: LinuxEmployeeRequest,
      caller: AbortSignal,
      onStartupFailureJoined?: () => Promise<void>,
    ) {
      const signal = AbortSignal.any([input.lifetime, closing.signal, caller]);
      let worker: ReturnType<typeof createLinuxEmployeeIsolation> | undefined;
      const peersLost = new AbortController();
      const stopWatching = new AbortController();
      let supervision: Promise<void> | undefined;
      try {
        signal.throwIfAborted();
        if ('view' in request && request.view === 'shared')
          throw Error('ACCOUNT_GUEST_SESSION_DENIED');
        const enrolled = new Set(enrolledLinuxAccountEmployeeIds());
        const current = await input.authority.readSession(sessionId, signal, [
          ...enrolled,
        ]);
        if (
          !current ||
          current.revoked.aborted ||
          current.binding.nativeSessionId !== sessionId ||
          !scopeMatches(input.binding, current.binding)
        )
          throw Error('ACCOUNT_GUEST_SESSION_DENIED');
        const origin = current.binding;
        const peers = Object.freeze(
          (current.peerEmployeeIds ?? []).filter(
            (id) => enrolled.has(id) && id !== origin.employeeInstanceId,
          ),
        );
        const access = AbortSignal.any([
          signal,
          current.revoked,
          peersLost.signal,
        ]);
        access.throwIfAborted();
        async function assertCurrent(active: AbortSignal) {
          const live = await input.authority.readSession(
            sessionId,
            active,
            peers,
          );
          active.throwIfAborted();
          if (
            !live ||
            live.revoked.aborted ||
            !scopeMatches(input.binding, live.binding) ||
            live.binding.nativeSessionId !== sessionId ||
            live.binding.employeeInstanceId !== origin.employeeInstanceId ||
            live.binding.threadId !== origin.threadId ||
            live.binding.preset.agentPreset !== origin.preset.agentPreset ||
            peers.some((id) => !live.peerEmployeeIds?.includes(id))
          )
            throw Error('ACCOUNT_GUEST_SESSION_DENIED');
        }
        const admitted = createLinuxEmployeeIsolation(
          {
            binding: input.binding,
            layout: linuxAccountEmployeeLayout(origin.employeeInstanceId),
            accountAttachments: true,
            peerEmployeeIds: peers,
            revoked: access,
            assertCurrent(_request, active) {
              return assertCurrent(active);
            },
            async readViews(operation, active) {
              const snapshots = await input.authority.readCapabilityViews(
                origin,
                operation,
                active,
              );
              // Stage A only mounts capabilities authorized for the current employee.
              if (snapshots.some(({ view }) => view !== 'capabilities'))
                throw Error('ACCOUNT_GUEST_SESSION_DENIED');
              return snapshots;
            },
          },
          input.seal,
        );
        worker = admitted;
        workers.add(admitted);
        const execution = await admitted.start(request, access);
        if (peers.length || request.entry === 'pty') {
          const watch = AbortSignal.any([access, stopWatching.signal]);
          supervision = (async () => {
            try {
              while (!watch.aborted) {
                await delay(1_000, undefined, { signal: watch, ref: false });
                if (request.entry === 'pty')
                  await confirmPageTerminalAuthority(assertCurrent, watch);
                else
                  await assertCurrent(
                    AbortSignal.any([watch, AbortSignal.timeout(1_000)]),
                  );
              }
            } catch (cause) {
              if (!watch.aborted) peersLost.abort(cause);
            }
          })();
        }
        // Report completion only after the lease watch and pinned directory join.
        const done = execution.done.finally(async () => {
          stopWatching.abort();
          await supervision;
          await release(admitted);
        });
        void done.catch(() => {});
        return { ...execution, done };
      } catch (error) {
        try {
          if (worker) await release(worker);
          // No worker was opened, or its actual close confirmed the join.
          // A failed close cannot acknowledge the outstanding write.
          await onStartupFailureJoined?.();
        } catch (cleanup) {
          throw new AggregateError(
            [error, cleanup],
            'ACCOUNT_GUEST_RUN_SETTLEMENT_UNCONFIRMED',
          );
        }
        throw error;
      }
    },
    close() {
      closing.abort();
      return (pendingClose ??= (async () => {
        const settled = await Promise.allSettled(
          [...workers].map((worker) => worker.close()),
        );
        const failures = settled.flatMap((outcome) =>
          outcome.status === 'rejected' ? [outcome.reason] : [],
        );
        if (failures.length)
          throw new AggregateError(failures, 'ACCOUNT_GUEST_NOT_JOINED');
      })());
    },
  };
}
