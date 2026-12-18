import { readDEntryTeamAccess } from '@allrice/database/team-task-plugin';
import { readSubagentPluginGrant } from '@allrice/database/subagent-plugin';
import {
  vocationalManagedTools,
  accountVocationalToolRefs,
  employeeSkillAuthorRef,
  type DEntryAccountHostKey,
  type DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
import {
  assertDEntryA2WriteOpen,
  getDatabase,
  prepareActiveOfficialSkillRead,
  readActiveOfficialSkills,
  readDEntryReturnFileProofs,
  readCurrentPersonVmWakeEmployee,
  readDEntryActiveDelegationSessions,
  readDEntryEmployeeSessionOrigin,
  readDEntryEmployeeSessionRoot,
  vocationalToolFeatureEnabled,
  withDatabaseShortRead,
} from '@allrice/database';
import type { z } from 'zod';
import type { NativeWebModelAdapter } from '../launch.js';
import { denied, type Entry } from './state.js';
import type { AccountGuestReadSessionRequestSchema } from './wire.js';
type Transaction = Parameters<typeof readCurrentPersonVmWakeEmployee>[0];

export async function readCurrentAccountGuestSessionOrigin(
  host: DEntryAccountHostKey,
  nativeSessionId: string,
  signal?: AbortSignal,
  options?: { businessPool: true } | { transaction: Transaction },
) {
  signal?.throwIfAborted();
  const db = getDatabase();
  const read = async (tx?: Transaction) => {
    signal?.throwIfAborted();
    const sql = tx ?? db;
    const origin = await readDEntryEmployeeSessionOrigin(
      {
        organizationId: host.organizationId,
        personId: host.personId,
        vmId: host.vmId,
        nativeSessionId,
      },
      sql,
    );
    signal?.throwIfAborted();
    if (!origin) return null;
    const row = origin.binding;
    // The immutable A1 preset may be older than the employee's current
    // revision. Join current business ownership and the independent pin.
    const [current] = await sql<{ id: string }[]>`
      select id from allrice_chat_sessions s
      where s.id=${row.threadId} and s.organization_id=${row.organizationId}
        and s.workspace_id=${row.workspaceId} and s.owner_id=${row.personId}
        and s.employee_instance_id=${row.employeeInstanceId}
        and s.archived_at is null and s.visibility='private'
        and s.execution_generation='4.0'`;
    signal?.throwIfAborted();
    if (!current) return null;
    const readEmployee = (transaction: Transaction) => {
      signal?.throwIfAborted();
      return readCurrentPersonVmWakeEmployee(
        transaction,
        host,
        row.employeeInstanceId,
        false,
        signal,
      );
    };
    const employee = await (tx ? readEmployee(tx) : db.begin(readEmployee));
    return employee?.workspaceId === row.workspaceId ? origin : null;
  };
  if (options && 'transaction' in options) return read(options.transaction);
  return signal && !options?.businessPool
    ? withDatabaseShortRead(signal, read, db)
    : read();
}

export async function readActiveDelegationState(
  tx: Parameters<typeof assertDEntryA2WriteOpen>[0],
  session: DEntryEmployeeSessionBinding,
) {
  const [delegated] = await tx<
    { id: string; teamReturn: boolean }[]
  >`select id, coalesce(input->>'teamReturnToLead' = 'true', false) as "teamReturn"
      from allrice_d_entry_task_queue
      where person_id=${session.personId} and organization_id=${session.organizationId}
        and vm_id=${session.vmId} and native_session_id=${session.nativeSessionId}
        and source='delegation' and state in ('dispatching','running','recovering','uncertain')
      order by coalesce(input->>'teamReturnToLead' = 'true', false) asc, position asc
      limit 1`;
  return {
    taskId: delegated?.id,
    teamReturnOnly: Boolean(delegated?.teamReturn),
  };
}

export async function readActiveDelegationTask(
  tx: Parameters<typeof assertDEntryA2WriteOpen>[0],
  session: DEntryEmployeeSessionBinding,
) {
  return (await readActiveDelegationState(tx, session)).taskId;
}

export async function hasActiveDelegation(
  tx: Parameters<typeof readActiveDelegationTask>[0],
  session: DEntryEmployeeSessionBinding,
) {
  return (await readActiveDelegationTask(tx, session)) !== undefined;
}

export function readAccountGuestTeamGrant(
  session: DEntryEmployeeSessionBinding,
  forExecution?: true,
  transaction?: Parameters<typeof assertDEntryA2WriteOpen>[0],
  signal?: AbortSignal,
  withTeamAvailability?: true,
) {
  if (session.parentNativeSessionId !== null) throw denied();
  const read = async (tx: Parameters<typeof assertDEntryA2WriteOpen>[0]) => {
    await assertDEntryA2WriteOpen(
      tx,
      session,
      transaction && { pinRoot: true, signal },
    );
    // A receiving turn may still need to prove protected Team history.
    const blocked = forExecution && (await hasActiveDelegation(tx, session));
    signal?.throwIfAborted();
    const { epoch, available } = await readDEntryTeamAccess(
      tx,
      session,
      !!transaction,
    );
    return {
      epoch,
      ...(withTeamAvailability && { teamAvailable: available }),
      ...(epoch && blocked && { delegationActive: true as const }),
    };
  };
  return transaction ? read(transaction) : getDatabase().begin(read);
}

export function readAccountGuestSubagentGrant(
  session: DEntryEmployeeSessionBinding,
  transaction?: Parameters<typeof assertDEntryA2WriteOpen>[0],
  signal?: AbortSignal,
  returnProjection?: true,
) {
  const read = async (tx: Parameters<typeof assertDEntryA2WriteOpen>[0]) => {
    await assertDEntryA2WriteOpen(
      tx,
      session,
      transaction && { pinRoot: true, signal },
    );
    // An A4 Team delivery or return reserves a delegation Run. A native
    // subagent can wake the root after that Run's turn has ended. Only a
    // read-only teamReturn transcript projection may confirm whether the
    // root's subagent grant is still enabled; execution stays fenced.
    const delegation = await readActiveDelegationState(tx, session);
    if (delegation.taskId && !(returnProjection && delegation.teamReturnOnly))
      return { epoch: null };
    return {
      epoch: await readSubagentPluginGrant(
        tx,
        session,
        transaction ? 'bounded' : false,
        signal,
      ),
    };
  };
  return transaction ? read(transaction) : getDatabase().begin(read);
}

type SessionRead = {
  session: DEntryEmployeeSessionBinding;
  request: z.infer<typeof AccountGuestReadSessionRequestSchema>['args'];
  adapter?: Pick<NativeWebModelAdapter, 'vocationalTools'>;
  requestId: string;
  signal: AbortSignal;
  readVocational?: Awaited<ReturnType<typeof prepareActiveOfficialSkillRead>>;
};

export async function readAccountGuestSession(
  input: SessionRead,
  transaction?: Transaction,
) {
  const { session, request, signal } = input;
  if (session.nativeSessionId !== request.id) throw denied();
  const read = async (
    tx: Transaction,
    readVocational = input.readVocational,
  ) => {
    await assertDEntryA2WriteOpen(tx, session);
    const currentPeers = await Promise.all(
      [...new Set(request.peers)]
        .filter((id) => id !== session.employeeInstanceId)
        .map((id) => readCurrentPersonVmWakeEmployee(tx, session, id)),
    );
    const peerEmployeeIds = currentPeers.flatMap((peer) =>
      peer ? [peer.employeeInstanceId] : [],
    );
    const binding = session;
    let fileRoot = session;
    if (
      request.returnFileProofIds?.length &&
      session.parentNativeSessionId !== null
    ) {
      const root = (await readDEntryEmployeeSessionRoot(tx, session))?.binding;
      if (
        !root ||
        root.parentNativeSessionId !== null ||
        root.threadId !== session.threadId ||
        root.employeeInstanceId !== session.employeeInstanceId ||
        root.workspaceId !== session.workspaceId ||
        root.nativeWorkspaceId !== session.nativeWorkspaceId ||
        root.preset.agentPreset !== session.preset.agentPreset
      )
        throw denied();
      fileRoot = root;
    }
    const returnFiles = request.returnFileProofIds && {
      returnFileProofIds: await readDEntryReturnFileProofs(
        tx,
        fileRoot,
        request.returnFileProofIds,
      ),
    };
    const vocational = request.vocational && {
      vocational: await readAccountGuestVocational(
        {
          ...input,
          readVocational,
          projection: request.vocational === 'projection',
        },
        tx,
      ),
    };
    return { binding, peerEmployeeIds, ...returnFiles, ...vocational };
  };
  if (transaction) return read(transaction);
  // Load files before the SQL-only checkout. A catalog failure only matters
  // if the live binding is allowed to project vocational tools.
  const catalog =
    input.readVocational ??
    (request.vocational && session.parentNativeSessionId === null
      ? await prepareAccountGuestVocationalRead(input.adapter, signal)?.catch(
          (error: unknown) => {
            signal.throwIfAborted();
            return () => {
              throw error;
            };
          },
        )
      : undefined);
  // Standalone disclosure and multi-employee authorization keep their own
  // SQL budget. The cancellable read must use the same account database.
  const db = getDatabase();
  if (request.vocational === true || request.peers?.length)
    return db.begin((tx) => read(tx, catalog));
  return withDatabaseShortRead(signal, (tx) => read(tx, catalog), db);
}

export async function readAccountGuestVocational(
  input: Omit<SessionRead, 'request'> & { projection?: boolean },
  tx: Transaction,
) {
  const { session, adapter, signal, requestId } = input;
  if (
    !adapter?.vocationalTools?.length ||
    session.parentNativeSessionId !== null
  )
    return [];
  // A lead return can refresh the employee's full skill eligibility via
  // projection. The Guest exposes its restricted subset, and A5 independently
  // binds execution to the adopted return and rechecks it at publication.
  // A colleague's delegation cannot read this projection.
  const delegation = await readActiveDelegationState(tx, session);
  if (delegation.taskId && !(input.projection && delegation.teamReturnOnly))
    return [];
  const readVocational = input.readVocational ?? readActiveOfficialSkills;
  const { skills } = await readVocational(
    // The authenticated Host already proved the native session. Project
    // the owner's enabled tools without fabricating a browser login.
    {
      actor: { type: 'user', id: session.personId },
      organizationId: session.organizationId,
      workspaceId: session.workspaceId,
      requestId,
    },
    session.employeeInstanceId,
    signal,
    tx,
    vocationalManagedTools,
  );
  return [
    ...new Set(
      skills.flatMap(({ source }) =>
        accountVocationalToolRefs(source).filter(
          (ref) =>
            vocationalToolFeatureEnabled(ref) &&
            (ref !== employeeSkillAuthorRef ||
              adapter.vocationalTools?.some((tool) => tool.ref === ref)),
        ),
      ),
    ),
  ];
}

export function prepareAccountGuestVocationalRead(
  adapter: Pick<NativeWebModelAdapter, 'vocationalTools'> | undefined,
  signal: AbortSignal,
) {
  return adapter?.vocationalTools?.length
    ? prepareActiveOfficialSkillRead(signal, vocationalManagedTools)
    : undefined;
}

export async function readCurrentAccountGuestDelegationSessions(
  host: DEntryAccountHostKey,
  nativeSessionIds: readonly string[],
  signal: AbortSignal,
  transaction: Transaction,
) {
  signal.throwIfAborted();
  return readDEntryActiveDelegationSessions(
    transaction,
    host,
    nativeSessionIds,
    signal,
  );
}

export function currentOrigin(
  entry: Entry,
  nativeSessionId: string,
  signal?: AbortSignal,
  options?: { businessPool: true } | { transaction: Transaction },
) {
  return readCurrentAccountGuestSessionOrigin(
    entry.host,
    nativeSessionId,
    signal,
    options,
  );
}
