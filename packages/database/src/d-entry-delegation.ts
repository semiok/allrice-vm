import { createHash } from 'node:crypto';
import {
  DEntryDelegationOriginSchema,
  DEntryDelegationTeamSchema,
  hasDEntryPersonRelease,
  type DEntryAccountDirectory,
  type DEntryAccountHostKey,
  type DEntryDelegationOrigin,
  type DEntryDelegationTeam,
  type DEntryTaskQueueState,
  type RequestContext,
} from '@allrice/contracts';
import type { Sql, TransactionSql } from 'postgres';
import { readContentPrincipal } from './content-maintenance.ts';
import { getDatabase } from './core/client.ts';
import { DataAccessError } from './data.ts';
import { readTeamTaskPluginGrant } from './team-task-plugin.ts';
import {
  assertDEntryAccountHostWriter,
  withDEntryAccountReadPublication,
  type DEntryAccountReadBudget,
} from './d-entry-account-host.ts';
import { readDEntryEmployeeSessionOrigin } from './d-entry-employee-session.ts';
import { readDEntryReleasePolicy } from './d-entry-release-policy.ts';
import {
  EmployeeInstanceError,
  getEmployeeInstance,
} from './employees/employee-instances.ts';

/** Retries of one delivery can have different native call IDs. Both the
 * queue key and provisional thread identify the same task in the source Run. */
export function dEntryDelegationDeliveryIds(
  runId: string,
  employeeInstanceId: string,
  instructions: string,
) {
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        'allrice-delegation',
        runId,
        employeeInstanceId,
        instructions.trim(),
      ]),
    )
    .digest();
  const requestId = digest.toString('hex');
  digest[6] = (digest[6]! & 0x0f) | 0x80;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.toString('hex', 0, 16);
  const operationId = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
  return { requestId, operationId };
}

/** Only a genuine human turn on the issuing generation can submit work. The
 * accepted task subsequently lives under the recipient and the original login. */
export async function requireDEntryDelegationIssuer(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  input: DEntryDelegationOrigin,
) {
  const origin = DEntryDelegationOriginSchema.parse(input);
  const [row] = await tx<{ workspace_id: string; login_session_id: string }[]>`
    select q.workspace_id, q.login_session_id
    from allrice_d_entry_task_queue q
    join allrice_d_entry_business_run_origins b on b.run_id=q.id
    join allrice_runs r on r.id=q.id
    join allrice_chat_sessions s on s.id=q.thread_id
    join allrice_employee_instances i on i.id=q.employee_instance_id
    join allrice_employee_assignments a on a.id=i.assignment_id
    join allrice_employees e on e.id=a.employee_id
    where q.id=${origin.runId} and q.native_session_id=${origin.nativeSessionId}
      and q.person_id=${host.personId} and q.organization_id=${host.organizationId}
      and q.vm_id=${host.vmId} and q.source='prompt'
      and q.native_message_id is not null
      and q.state='running' and r.state='running'
        and q.claim_generation=${host.generation} and q.native_generation=${host.generation}
        and q.claim_instance_id=${host.instanceId} and q.claim_epoch=${host.leaseEpoch}
      and i.owner_id=q.person_id and i.organization_id=q.organization_id
      and i.workspace_id=q.workspace_id and i.archived_at is null
      and a.user_id=q.person_id and a.organization_id=q.organization_id
      and a.workspace_id=q.workspace_id and a.active
      and e.organization_id=q.organization_id and e.workspace_id=q.workspace_id and e.status='active'
      and r.organization_id=q.organization_id and r.owner_id=q.person_id
      and r.workspace_id=q.workspace_id
      and s.organization_id=q.organization_id and s.workspace_id=q.workspace_id
      and s.owner_id=q.person_id and s.employee_instance_id=q.employee_instance_id
      and s.archived_at is null and s.visibility='private' and s.execution_generation='4.0'
      and b.origin->'source'->>'kind'='human'
      and b.origin->'source'->>'loginSessionId'=q.login_session_id::text
      and b.origin->'employee'->>'rootNativeSessionId'=q.native_session_id
      and b.origin->'employee'->'session'->>'employeeInstanceId'=q.employee_instance_id::text
      and b.origin->'employee'->'session'->>'threadId'=q.thread_id::text
    for share of q,r,b,s,i,a,e`;
  if (!row) throw new DataAccessError('authorization_denied');
  const context: RequestContext = {
    actor: { type: 'user', id: host.personId },
    requestId: origin.runId,
    sessionId: row.login_session_id,
    organizationId: host.organizationId,
    workspaceId: row.workspace_id,
    memberships: [],
    authenticatedAt: new Date().toISOString(),
  };
  const native = await readDEntryEmployeeSessionOrigin(
    { ...host, nativeSessionId: origin.nativeSessionId },
    tx,
  );
  if (
    !native ||
    native.binding.parentNativeSessionId !== null ||
    native.binding.workspaceId !== row.workspace_id ||
    !(await readContentPrincipal(context, tx, true))?.writable
  )
    throw new DataAccessError('authorization_denied');
  await getEmployeeInstance(context, native.binding.employeeInstanceId, tx);
  return { context, binding: native.binding };
}

/** The account directory uses alias s for its chat Session row. */
export function accountDelegationPrepared(sql: Sql | TransactionSql) {
  return sql`exists (
      select 1 from allrice_audit_events marker
      where marker.organization_id=s.organization_id and marker.workspace_id=s.workspace_id
        and marker.actor_id=s.owner_id and marker.resource_id=s.id
        and marker.action='session.delegation.prepare' and marker.resource_type='chat_session'
    )`;
}

/** The private provisional thread may be retried. Its A4 receipt publishes
 * it in the authoritative directory for explicit navigation. */
export function accountDelegationPublished(sql: Sql | TransactionSql) {
  return sql`(
    not ${accountDelegationPrepared(sql)} or exists (
      select 1 from allrice_d_entry_task_queue q
      where q.organization_id=s.organization_id and q.workspace_id=s.workspace_id
        and q.person_id=s.owner_id and q.thread_id=s.id
        and q.employee_instance_id=s.employee_instance_id and q.source='delegation'
    )
  )`;
}

export async function readDEntryDelegationEmployee(
  context: RequestContext,
  employeeInstanceId: string,
  sql: Sql | TransactionSql = getDatabase(),
) {
  const employee = await getEmployeeInstance(context, employeeInstanceId, sql);
  const version = employee.profile.name
    ? undefined
    : (
        await sql<{ name: string }[]>`select name from allrice_employee_versions
        where id=${employee.source.employeeVersionId}
          and organization_id=${employee.organizationId} and workspace_id=${employee.workspaceId}`
      )[0];
  const employeeName = employee.profile.name ?? version?.name;
  if (!employeeName) throw new DataAccessError('not_found');
  return {
    employeeName,
    accentColor: employee.profile.appearance?.accentColor,
  };
}

type HistoryRoot = Pick<
  DEntryAccountDirectory['roots'][number],
  'threadId' | 'nativeSessionId'
>;
type CheckHistoryDelivery = () => void;

type TeamRead = {
  budget?: DEntryAccountReadBudget;
  source?: Pick<
    DEntryAccountDirectory['roots'][number],
    'workspaceId' | 'employeeInstanceId' | 'nativeSessionId'
  >;
  targetThreadId?: string;
  directoryRoots?: DEntryAccountDirectory['roots'];
  write?(
    team: DEntryDelegationTeam,
    ordinaryRoots: ReadonlySet<string>,
    assertLive: CheckHistoryDelivery,
  ): void;
};

export class DEntryDelegationHistoryUnavailable extends DataAccessError {
  constructor() {
    super('authorization_denied');
  }
}

function assertAccountHistoryContext(
  context: RequestContext,
  host: DEntryAccountHostKey,
) {
  if (
    context.actor.type !== 'user' ||
    context.actor.id !== host.personId ||
    context.organizationId !== host.organizationId ||
    !context.sessionId
  )
    throw new DataAccessError('authorization_denied');
}

async function lockAccountHistoryRoots(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  roots: readonly HistoryRoot[],
) {
  const ids = [...new Set(roots.map(({ threadId }) => threadId))];
  const rows = await tx<
    { thread_id: string; native_session_id: string }[]
  >`select n.thread_id,n.native_session_id
    from allrice_d_entry_employee_sessions n
    join allrice_chat_sessions s on s.id=n.thread_id and s.owner_id=n.person_id
      and s.organization_id=n.organization_id and s.workspace_id=n.workspace_id
      and s.employee_instance_id=n.employee_instance_id and s.archived_at is null
      and s.visibility='private' and s.execution_generation='4.0'
    join allrice_employee_instances i on i.id=n.employee_instance_id
      and i.owner_id=n.person_id and i.organization_id=n.organization_id and i.workspace_id=n.workspace_id
      and i.archived_at is null
    join allrice_employee_assignments a on a.id=i.assignment_id
      and a.active and a.user_id=n.person_id
      and a.organization_id=n.organization_id and a.workspace_id=n.workspace_id
    join allrice_employees e on e.id=a.employee_id and e.status='active'
      and e.organization_id=n.organization_id and e.workspace_id=n.workspace_id
    where n.person_id=${host.personId} and n.organization_id=${host.organizationId}
      and n.vm_id=${host.vmId} and n.parent_native_session_id is null
      and n.thread_id=any(${ids}::uuid[])
    order by n.thread_id for share of n,s,i,a,e`;
  const locked = new Map(
    rows.map((row) => [row.thread_id, row.native_session_id]),
  );
  return (root: HistoryRoot) =>
    locked.get(root.threadId) === root.nativeSessionId;
}

async function historyDeliveryCheck(
  tx: TransactionSql,
  context: RequestContext,
  host: DEntryAccountHostKey,
  check: () => void,
) {
  // The login row is held by readContentPrincipal. The monotonic deadline
  // conservatively includes transit from the database and serialization work.
  const checkedAt = performance.now();
  const [login] = await tx<{ remaining: number }[]>`select
    (1000 * extract(epoch from (expires_at - clock_timestamp())))::double precision as remaining
    from allrice_sessions where id=${context.sessionId} and user_id=${host.personId}
      and revoked_at is null`;
  return () => {
    check();
    if (!login || performance.now() - checkedAt >= login.remaining)
      throw new DataAccessError('authorization_denied');
  };
}

export async function publishDEntryAccountHistoryCatalog(
  context: RequestContext,
  host: DEntryAccountHostKey,
  directory: DEntryAccountDirectory['roots'],
  signal: AbortSignal,
  write: (roots: ReadonlySet<string>, assertLive: CheckHistoryDelivery) => void,
  budget?: DEntryAccountReadBudget,
) {
  assertAccountHistoryContext(context, host);
  return withDEntryAccountReadPublication(
    getDatabase(),
    signal,
    async (tx, { check, publish }) => {
      await assertDEntryAccountHostWriter(tx, host, true);
      if (
        !(await readContentPrincipal(context, tx, true))?.writable ||
        !hasDEntryPersonRelease(await readDEntryReleasePolicy(tx, true), host)
      )
        throw new DataAccessError('authorization_denied');
      const inScope = directory.filter(
        (root) => root.workspaceId === context.workspaceId,
      );
      const isLocked = await lockAccountHistoryRoots(tx, host, inScope);
      const assertLive = await historyDeliveryCheck(tx, context, host, check);
      const roots = new Set(
        inScope.filter(isLocked).map(({ threadId }) => threadId),
      );
      publish(() => {
        assertLive();
        write(roots, assertLive);
      });
    },
    { repeatableRead: true, budget },
  );
}

/** Read account delegation roots without opening a native scope. A delivery
 * callback runs synchronously while its source and recipient are still pinned. */
export async function readDEntryDelegationTeam(
  context: RequestContext,
  host: DEntryAccountHostKey,
  threadId: string,
  signal: AbortSignal,
  read?: TeamRead,
) {
  const deny = () => new DEntryDelegationHistoryUnavailable();
  assertAccountHistoryContext(context, host);
  return withDEntryAccountReadPublication(
    getDatabase(),
    signal,
    async (tx, { check, publish }) => {
      await assertDEntryAccountHostWriter(tx, host, true);
      type Root = {
        workspaceId: string;
        employeeInstanceId: string;
        threadId: string;
        nativeSessionId: string;
      };
      const roots = tx`select n.workspace_id as "workspaceId", n.employee_instance_id as "employeeInstanceId",
      n.thread_id as "threadId", n.native_session_id as "nativeSessionId"
      from allrice_d_entry_employee_sessions n
      join allrice_chat_sessions s on s.id=n.thread_id and s.owner_id=n.person_id
        and s.organization_id=n.organization_id and s.workspace_id=n.workspace_id
        and s.employee_instance_id=n.employee_instance_id and s.archived_at is null
        and s.visibility='private' and s.execution_generation='4.0'
      where n.person_id=${host.personId} and n.organization_id=${host.organizationId}
        and n.vm_id=${host.vmId} and n.parent_native_session_id is null`;
      const [selected] = await tx<Root[]>`${roots}
      and n.thread_id=${threadId} and n.workspace_id=${context.workspaceId}`;
      if (
        !selected ||
        (read?.source &&
          (selected.workspaceId !== read.source.workspaceId ||
            selected.employeeInstanceId !== read.source.employeeInstanceId ||
            selected.nativeSessionId !== read.source.nativeSessionId))
      )
        throw deny();
      const scopes = new Map<string, boolean>();
      const employees = new Map<
        string,
        Awaited<ReturnType<typeof readDEntryDelegationEmployee>>
      >();
      async function participant(root: Root) {
        const scope = { ...context, workspaceId: root.workspaceId };
        if (!scopes.has(root.workspaceId))
          scopes.set(
            root.workspaceId,
            !!(await readContentPrincipal(scope, tx, true))?.writable,
          );
        if (!scopes.get(root.workspaceId)) return null;
        let employee = employees.get(root.employeeInstanceId);
        if (!employee) {
          try {
            employee = await readDEntryDelegationEmployee(
              scope,
              root.employeeInstanceId,
              tx,
            );
          } catch (error) {
            if (
              (error instanceof DataAccessError &&
                (error.code === 'authorization_denied' ||
                  error.code === 'not_found')) ||
              (error instanceof EmployeeInstanceError &&
                error.code === 'instance_archived')
            )
              return null;
            throw error;
          }
          employees.set(root.employeeInstanceId, employee);
        }
        return {
          workspaceId: root.workspaceId,
          employeeInstanceId: root.employeeInstanceId,
          threadId: root.threadId,
          nativeSessionId: root.nativeSessionId,
          ...employee,
        };
      }
      if (!(await participant(selected))) throw deny();
      const [delegated] = await tx<{ issuer: unknown }[]>`
      select input->'delegation' as issuer from allrice_d_entry_task_queue
      where source='delegation' and thread_id=${selected.threadId}
        and native_session_id=${selected.nativeSessionId}
        and vm_id=${host.vmId} and person_id=${host.personId} and organization_id=${host.organizationId}
        and input->>'teamReturnToLead' is distinct from 'true'
      order by position limit 1`;
      // Published delegation roots retain a history link. The ordinary source
      // root requires the employee's current application plugin grant.
      if (
        !delegated &&
        !(await readTeamTaskPluginGrant(
          tx,
          {
            ...selected,
            organizationId: host.organizationId,
            personId: host.personId,
          },
          read?.write !== undefined,
        ))
      )
        throw deny();
      const [upstream] = delegated
        ? await tx<
            Root[]
          >`${roots} and n.native_session_id=${DEntryDelegationOriginSchema.parse(delegated.issuer).nativeSessionId}`
        : [];
      const leadRoot = delegated ? upstream : selected;
      const lead = leadRoot && (await participant(leadRoot));
      if (!lead || !leadRoot) throw deny();
      const [activity] = read?.targetThreadId
        ? []
        : await tx<{ running: boolean }[]>`
      select exists (
        select 1 from allrice_d_entry_task_queue
        where person_id=${host.personId} and organization_id=${host.organizationId}
          and vm_id=${host.vmId} and native_session_id=${leadRoot.nativeSessionId}
          and state in ('dispatching','running','recovering')
      ) as running`;
      const members = await tx<
        (Root & {
          id: string;
          state: DEntryTaskQueueState;
          description: string;
        })[]
      >`select q.id,q.state,q.workspace_id as "workspaceId",
      q.employee_instance_id as "employeeInstanceId",q.thread_id as "threadId",
      q.native_session_id as "nativeSessionId",q.input->'request'->'content'->0->>'text' as description
      from allrice_d_entry_task_queue q
      join allrice_d_entry_employee_sessions n on n.thread_id=q.thread_id
        and n.native_session_id=q.native_session_id and n.vm_id=q.vm_id
        and n.employee_instance_id=q.employee_instance_id and n.parent_native_session_id is null
        and n.person_id=q.person_id and n.organization_id=q.organization_id and n.workspace_id=q.workspace_id
      join allrice_chat_sessions s on s.id=q.thread_id and s.owner_id=q.person_id
        and s.organization_id=q.organization_id and s.workspace_id=q.workspace_id
        and s.employee_instance_id=q.employee_instance_id and s.archived_at is null
        and s.visibility='private' and s.execution_generation='4.0'
      join allrice_employee_instances i on i.id=q.employee_instance_id
        and i.owner_id=q.person_id and i.organization_id=q.organization_id
        and i.workspace_id=q.workspace_id and i.archived_at is null
      where q.person_id=${host.personId} and q.organization_id=${host.organizationId} and q.vm_id=${host.vmId}
        and q.source='delegation' and q.input->>'teamReturnToLead' is distinct from 'true'
        and q.input->'delegation'->>'nativeSessionId'=${leadRoot.nativeSessionId}
        ${read?.targetThreadId ? tx`and q.thread_id=${read.targetThreadId}` : tx``}
      order by q.position desc`;
      const tasks = [];
      for (const member of members) {
        check();
        const person = await participant(member);
        if (person)
          tasks.push({
            ...person,
            id: member.id,
            state: member.state,
            description: (member.description ?? '').slice(0, 1000),
          });
      }
      const board = DEntryDelegationTeamSchema.parse({
        lead,
        leadRunning: activity?.running === true,
        tasks,
      });
      const write = read?.write;
      if (write) {
        if (
          !hasDEntryPersonRelease(await readDEntryReleasePolicy(tx, true), host)
        )
          throw new DataAccessError('authorization_denied');

        // Both team roots and ordinary roots must still exist at write time.
        const required = [selected, lead, ...tasks];
        const ordinary = (read.directoryRoots ?? []).filter(
          (root) => root.workspaceId === context.workspaceId,
        );
        const isLocked = await lockAccountHistoryRoots(tx, host, [
          ...required,
          ...ordinary,
        ]);
        if (!required.every(isLocked)) throw deny();
        const assertLive = await historyDeliveryCheck(tx, context, host, check);
        const roots = new Set(
          ordinary.filter(isLocked).map(({ threadId }) => threadId),
        );
        publish(() => {
          assertLive();
          write(board, roots, assertLive);
        });
      } else (await historyDeliveryCheck(tx, context, host, check))();
      return board;
    },
    { repeatableRead: true, budget: read?.budget },
  );
}
