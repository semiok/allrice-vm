import type {
  DEntryAccountDirectory,
  DEntryAccountHostKey,
  RequestContext,
} from '@allrice/contracts';
import {
  assertDEntryAccountHostWriter,
  DataAccessError,
  readDEntryEmployeeSessionOrigin,
  withDEntryEmployeeSessionAuthority,
} from '@allrice/database';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-schedule/remote';
import { z } from 'zod';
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
  const findRoot = async (active: AbortSignal) => {
    const visible = await directory(active);
    const root = visible.roots.find(
      ({ nativeSessionId }) => nativeSessionId === sessionId,
    );
    if (!root) throw denied();
    return root;
  };
  const root = await findRoot(signal);
  const origin = (await readDEntryEmployeeSessionOrigin(root))?.binding;
  if (
    !origin ||
    origin.parentNativeSessionId !== null ||
    origin.threadId !== root.threadId ||
    origin.workspaceId !== root.workspaceId ||
    origin.employeeInstanceId !== root.employeeInstanceId
  )
    throw denied();
  const result = await withDEntryEmployeeSessionAuthority(
    context,
    host,
    origin,
    signal,
    async (tx, _revision, active) => {
      await assertDEntryAccountHostWriter(tx, host, true);
      if (endpoint === 'schedule/delete' || endpoint === 'schedule/update')
        await lockAccountSchedule(tx, host, sessionId, id, true);
      const current = async (caller: AbortSignal) => {
        caller.throwIfAborted();
        await tx`select 1`;
        caller.throwIfAborted();
      };
      const catalog = await owner.runSchedule(
        'schedule/catalog',
        {},
        current,
        active,
      );
      if (
        !catalog.ok ||
        !TYPERT_REMOTE.methods['schedule/catalog'].result
          .create()
          .parse(catalog.value)
          .some((record) => record.sessionId === sessionId && record.id === id)
      )
        throw denied();
      return owner.runSchedule(endpoint, parsed, current, active);
    },
  );
  await findRoot(signal);
  await assertCurrent(signal);
  return { result };
}
