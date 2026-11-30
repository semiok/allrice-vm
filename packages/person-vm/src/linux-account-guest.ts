import { createHash } from 'node:crypto';
import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import type { PersonVmBinding } from './contract.ts';
import {
  createLinuxEmployeeIsolation,
  type LinuxEmployeeAuthority,
  type LinuxEmployeeRequest,
} from './linux-employee-isolation.ts';
import {
  employeeGuestDirectory,
  provisionLinuxEmployeeLayout,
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
  return { employeeId: id, uid };
}

/** Runs in the trusted Linux Guest boot path over the attached work volume. */
export function provisionLinuxAccountGuest(employeeIds: readonly string[]) {
  const layouts = employeeIds.map(linuxAccountEmployeeLayout);
  if (new Set(layouts.map(({ uid }) => uid)).size !== layouts.length)
    throw Error('ACCOUNT_GUEST_EMPLOYEE_UID_CONFLICT');
  for (const layout of layouts) provisionLinuxEmployeeLayout(layout);
}

type CurrentSession = Readonly<{
  binding: DEntryEmployeeSessionBinding;
  revoked: AbortSignal;
}>;
type AccountGuestAuthority = Readonly<{
  readSession(
    sessionId: string,
    signal: AbortSignal,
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

/** A2 command/file/PTY entry driven by A1 facts. Each admitted operation owns
 * its principal revocation signal and namespace until actual join. */
export function createLinuxAccountGuest(input: {
  binding: PersonVmBinding;
  seal: { runtimeDigest: string; bwrapSha256: string };
  authority: AccountGuestAuthority;
  lifetime: AbortSignal;
}) {
  const closing = new AbortController();
  const workers = new Set<ReturnType<typeof createLinuxEmployeeIsolation>>();
  let pendingClose: Promise<void> | undefined;
  return {
    async run(
      sessionId: string,
      request: LinuxEmployeeRequest,
      caller: AbortSignal,
    ) {
      const signal = AbortSignal.any([input.lifetime, closing.signal, caller]);
      signal.throwIfAborted();
      if ('view' in request && request.view === 'shared')
        throw Error('ACCOUNT_GUEST_SESSION_DENIED');
      const current = await input.authority.readSession(sessionId, signal);
      if (
        !current ||
        current.revoked.aborted ||
        current.binding.nativeSessionId !== sessionId ||
        !scopeMatches(input.binding, current.binding)
      )
        throw Error('ACCOUNT_GUEST_SESSION_DENIED');
      const origin = current.binding;
      signal.throwIfAborted();
      const worker = createLinuxEmployeeIsolation(
        {
          binding: input.binding,
          layout: linuxAccountEmployeeLayout(origin.employeeInstanceId),
          revoked: AbortSignal.any([
            input.lifetime,
            closing.signal,
            current.revoked,
          ]),
          async assertCurrent(_request, active) {
            const live = await input.authority.readSession(sessionId, active);
            if (
              !live ||
              live.revoked.aborted ||
              !scopeMatches(input.binding, live.binding) ||
              live.binding.nativeSessionId !== sessionId ||
              live.binding.employeeInstanceId !== origin.employeeInstanceId ||
              live.binding.threadId !== origin.threadId ||
              live.binding.preset.agentPreset !== origin.preset.agentPreset
            )
              throw Error('ACCOUNT_GUEST_SESSION_DENIED');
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
      workers.add(worker);
      async function release() {
        await worker.close();
        workers.delete(worker);
      }
      try {
        const execution = await worker.start(request, signal);
        // Report completion only after A2 also releases the pinned directory.
        const done = execution.done.finally(release);
        void done.catch(() => {});
        return { ...execution, done };
      } catch (error) {
        await release();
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
