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

/** Order native edits with the provider's first write. A tool can edit only
 * its own Agent's schedules and executes after that Agent's first write. */
export async function lockAccountSchedule(
  tx: BusinessTransaction,
  host: Pick<DEntryAccountHostKey, 'organizationId' | 'personId' | 'vmId'>,
  sessionId: string,
  id: string,
  mutate = false,
) {
  const key = JSON.stringify([
    'account-schedule-dispatch',
    host.organizationId,
    host.personId,
    host.vmId,
    sessionId,
    id,
  ]);
  if (mutate) {
    await tx`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    return true;
  }
  const [result] = await tx<{ held: boolean }[]>`
    select pg_try_advisory_xact_lock_shared(hashtextextended(${key}, 0)) as held`;
  return result?.held === true;
}

export async function readProductionAccountSchedule(
  input: {
    host: DEntryAccountHostKey;
    owner: Pick<NativeWebOwner, 'runSchedule'>;
    context: RequestContext;
    directory(signal: AbortSignal): Promise<Directory>;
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
    const visible = await directory(signal);
    const { workspace } = visible;
    const known = new Map(
      visible.roots.map((root) => [root.nativeSessionId, root]),
    );
    const titles = new Map(
      workspace.sessions.map(({ id, title }) => [id, title]),
    );
    const catalog = TYPERT_REMOTE.methods[endpoint].result
      .create()
      .parse(result.value);
    const filtered = catalog.filter(({ sessionId }) => known.has(sessionId));
    await assertCurrent(signal);
    return {
      result: { ok: true as const, value: filtered },
      scheduleDirectory: {
        employees: workspace.employees.map(
          ({ instanceId, currentVersion }) => ({
            id: instanceId,
            workspaceId: workspace.workspaceId,
            name: currentVersion.manifest.name,
            available: true,
          }),
        ),
        tasks: filtered.map(({ id, sessionId }) => {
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
  const { sessionId, id } = parsed.request;
  if (
    context.actor.type !== 'user' ||
    context.actor.id !== host.personId ||
    context.organizationId !== host.organizationId ||
    !context.workspaceId
  )
    throw denied();
  signal.throwIfAborted();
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
  const prove = async (active: AbortSignal, write = false) => {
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
        // The local and Guest write markers are already live. Join an earlier
        // provider first write, then release all PG locks before the native RPC.
        let deadline: number | undefined;
        if (write) {
          await lockAccountSchedule(tx, host, sessionId, id, true);
          deadline = await readDEntryLoginDispatchDeadline(tx, context);
        }
        checking.throwIfAborted();
        return { current, deadline };
      },
    );
  };

  // rc.2 history and mutation RPCs address the exact record, verifying its
  // Session in the native store. Update also verifies the observed version.
  // Pin the employee revision across admission and browser publication.
  const result = await owner.runSchedule(
    endpoint,
    parsed,
    async (active) => {
      const { current } = await prove(active);
      revision ??= current;
    },
    signal,
    endpoint === 'schedule/history'
      ? undefined
      : async (active) => {
          const { deadline } = await prove(active, true);
          return () => {
            if (deadline === undefined || performance.now() >= deadline)
              throw denied();
          };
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
