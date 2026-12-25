import { isFixedSessionSchedule } from '../d-entry/schedule-snapshot.js';
import type {
  DEntryAccountDirectory,
  DEntryAccountHostKey,
  DEntryIdentity,
  RequestContext,
} from '@allrice/contracts';
import {
  accountDelegationPublished,
  assertDEntryAccountHostWriter,
  DataAccessError,
  isAccountBrandMediaAiRoot,
  readDEntryEmployeeSessionOrigin,
  readDEntryLoginDispatchDeadline,
  withDEntryEmployeeSessionAuthority,
} from '@allrice/database';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-schedule/remote';
import { z } from 'zod';
import { captureDEntryAccountPublicationSource } from '../d-entry/account-workbench-http.js';
import type { NativeScheduleAction } from '../d-entry/schedules.js';
import type { NativeWebOwner } from './owner.js';
import type { BusinessTransaction } from '../person-vm/production-dentry-business.js';

type Directory = Omit<DEntryAccountDirectory, 'revision'>;
const denied = () => new DataAccessError('authorization_denied');

function accountScheduleLockKey(
  host: Pick<DEntryAccountHostKey, 'organizationId' | 'personId' | 'vmId'>,
  sessionId: string,
  id: string,
) {
  return JSON.stringify([
    'account-schedule-dispatch',
    host.organizationId,
    host.personId,
    host.vmId,
    sessionId,
    id,
  ]);
}

/** Order native edits with the provider's first write. A tool can edit only
 * its own Agent's schedules and executes after that Agent's first write. */
export async function lockAccountSchedule(
  tx: BusinessTransaction,
  host: Pick<DEntryAccountHostKey, 'organizationId' | 'personId' | 'vmId'>,
  sessionId: string,
  id: string,
  mutate = false,
) {
  const key = accountScheduleLockKey(host, sessionId, id);
  if (mutate) {
    await tx`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    return true;
  }
  const [result] = await tx<{ held: boolean }[]>`
    select pg_try_advisory_xact_lock_shared(hashtextextended(${key}, 0)) as held`;
  return result?.held === true;
}

/** Acquire schedule advisory locks in one deterministic sorted unnest SQL RTT. */
export async function lockAccountSchedules(
  tx: BusinessTransaction,
  host: Pick<DEntryAccountHostKey, 'organizationId' | 'personId' | 'vmId'>,
  sessionId: string,
  ids: Iterable<string>,
  mutate = false,
) {
  const sorted = [...new Set(ids)].sort();
  if (sorted.length === 0) return true;
  if (sorted.length === 1)
    return lockAccountSchedule(tx, host, sessionId, sorted[0]!, mutate);
  const keys = sorted.map((id) => accountScheduleLockKey(host, sessionId, id));
  if (mutate) {
    await tx`
      with ordered as materialized (
        select k
        from unnest(${keys}::text[]) with ordinality as t(k, ord)
        order by ord
      ), acquired as (
        select pg_advisory_xact_lock(hashtextextended(k, 0))
        from ordered
      )
      select count(*)::int as locked from acquired`;
    return true;
  }
  const [result] = await tx<{ held: boolean }[]>`
    with ordered as materialized (
      select k
      from unnest(${keys}::text[]) with ordinality as t(k, ord)
      order by ord
    )
    select coalesce(
      bool_and(pg_try_advisory_xact_lock_shared(hashtextextended(k, 0))),
      true
    ) as held
    from ordered`;
  return result?.held === true;
}

export async function readProductionAccountSchedule(
  input: {
    host: DEntryAccountHostKey;
    owner: Pick<NativeWebOwner, 'resolveScheduleTarget' | 'runSchedule'>;
    context: RequestContext;
    directory(
      signal: AbortSignal,
      nativeSessionIds: readonly string[],
    ): Promise<Directory>;
    assertCurrent(signal: AbortSignal): Promise<void>;
  },
  endpoint: NativeScheduleAction,
  args: Record<string, unknown>,
  signal: AbortSignal,
) {
  const { owner, host, context, directory, assertCurrent } = input;
  // rc.2 identifiers already share one durable namespace on this Host.
  // Only A1 roots in the current business workspace are visible here.
  if (endpoint === 'schedule/catalog') {
    const { includeUnopened, ...nativeArgs } = args;
    z.literal(true).optional().parse(includeUnopened);
    const result = await owner.runSchedule(
      endpoint,
      nativeArgs,
      assertCurrent,
      signal,
    );
    if (!result.ok) return { result };
    const catalog = TYPERT_REMOTE.methods[endpoint].result
      .create()
      .parse(result.value)
      .filter(isFixedSessionSchedule);
    const visible = await directory(
      signal,
      catalog.map(({ target }) => target.sessionId),
    );
    const { workspace } = visible;
    const known = new Map(
      visible.roots.map((root) => [root.nativeSessionId, root]),
    );
    const titles = new Map(
      workspace.sessions.map(({ id, title }) => [id, title]),
    );
    const filtered = catalog.filter(({ target }) =>
      known.has(target.sessionId),
    );
    await assertCurrent(signal);
    return {
      result: { ok: true as const, value: filtered },
      scheduleDirectory: {
        employees: workspace.employees.map(
          ({ instanceId, currentVersion }) => ({
            id: instanceId,
            workspaceId: workspace.workspaceId,
            name: currentVersion.manifest.name,
            accentColor: currentVersion.manifest.appearance?.accentColor,
            available: true,
          }),
        ),
        tasks: filtered.map(({ id, target: { sessionId } }) => {
          const root = known.get(sessionId)!;
          return {
            id,
            sessionId,
            employeeId: root.employeeInstanceId,
            threadId: root.threadId,
            sessionTitle: titles.get(root.threadId),
          };
        }),
      },
    };
  }
  const parsed = TYPERT_REMOTE.methods[endpoint]
    .input({ strict: true })
    .create()
    .parse(args);
  const { id } = parsed.request;
  if (
    context.actor.type !== 'user' ||
    context.actor.id !== host.personId ||
    context.organizationId !== host.organizationId ||
    !context.workspaceId
  )
    throw denied();
  signal.throwIfAborted();
  const sessionId = await owner.resolveScheduleTarget(
    id,
    assertCurrent,
    signal,
  );
  if (!sessionId) throw denied();
  const origin = (
    await readDEntryEmployeeSessionOrigin({
      organizationId: host.organizationId,
      personId: host.personId,
      vmId: host.vmId,
      nativeSessionId: sessionId,
    })
  )?.binding;
  if (
    !origin ||
    origin.parentNativeSessionId !== null ||
    origin.workspaceId !== context.workspaceId
  )
    throw denied();

  let revision:
    Pick<DEntryIdentity, 'employeeRevision' | 'employeeVersionId'> | undefined;
  const prove = async (active: AbortSignal, offer?: () => void) => {
    await assertCurrent(active);
    return withDEntryEmployeeSessionAuthority(
      context,
      host,
      origin,
      active,
      async (tx, current, checking) => {
        if (
          revision &&
          (revision.employeeRevision !== current.employeeRevision ||
            revision.employeeVersionId !== current.employeeVersionId)
        )
          throw denied();
        await assertDEntryAccountHostWriter(tx, host, true);
        const [visible] = await tx`select 1
          from allrice_d_entry_employee_sessions n join allrice_chat_sessions s on s.id=n.thread_id
          where n.vm_id=${host.vmId} and n.native_session_id=${sessionId}
            and n.organization_id=${host.organizationId} and n.person_id=${host.personId}
            and n.workspace_id=${origin.workspaceId} and n.thread_id=${origin.threadId}
            and n.employee_instance_id=${origin.employeeInstanceId} and n.parent_native_session_id is null
            and ${accountDelegationPublished(tx)}`;
        if (!visible || (await isAccountBrandMediaAiRoot(tx, origin)))
          throw denied();
        // Join an earlier first write and hand off the local request while
        // authority is pinned. Only the owner awaits the Guest reply.
        if (offer) {
          await lockAccountSchedule(tx, host, sessionId, id, true);
          const deadline = await readDEntryLoginDispatchDeadline(tx, context);
          checking.throwIfAborted();
          if (performance.now() >= deadline) throw denied();
          offer();
        }
        checking.throwIfAborted();
        return current;
      },
    );
  };

  // Recheck the exact native task and Session immediately before operating.
  // An edit also verifies the observed version.
  // Pin the employee revision across admission and browser publication.
  const result = await owner.runSchedule(
    endpoint,
    { ...parsed, boundSessionId: sessionId },
    async (active) => {
      const current = await prove(active);
      revision ??= current;
    },
    signal,
    endpoint === 'schedule/history'
      ? undefined
      : async (active, offer) => {
          await prove(active, offer);
        },
  );
  if (!revision) throw denied();
  if (result.ok) {
    const reply = TYPERT_REMOTE.methods[endpoint].result
      .create()
      .parse(result.value);
    if ('code' in reply && reply.code === 'schedule_not_found') throw denied();
  }
  captureDEntryAccountPublicationSource(() => ({
    ...revision,
    employeeInstanceId: origin.employeeInstanceId,
    threadId: origin.threadId,
    nativeSessionId: origin.nativeSessionId,
    nativeWorkspaceId: origin.nativeWorkspaceId,
  }));
  return { result };
}
