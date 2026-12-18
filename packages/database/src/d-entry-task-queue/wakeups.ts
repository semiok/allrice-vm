import type { ISql, TransactionSql } from 'postgres';
import { UuidSchema } from '@allrice/contracts';
import { teamTaskPlugin } from '@allrice/contracts/team-task-plugin';
import { z } from 'zod';
import { getDatabase, registerDatabaseCloseHook } from '../core/client.ts';
import { openPostgresNotifications } from '../core/notification-client.ts';

export const dEntryTaskWakeChannel = 'allrice_d_entry_task_ready';
const channel = dEntryTaskWakeChannel;
const runChannel = 'allrice_run_events';
const maxTerminalLookups = 512;
const runEventSchema = z.object({ runId: UuidSchema });
const wakeSchema = z.strictObject({
  personId: UuidSchema,
  kind: z.enum(['ready', 'observe', 'receipt', 'settled', 'goal', 'retry']),
  taskId: UuidSchema.optional(),
  acceptedThreadId: UuidSchema.optional(),
});
export type DEntryTaskWake = z.infer<typeof wakeSchema>;

/** PostgreSQL delivers this hint only after the outer transaction commits.
 * The account, ticket and change category convey no authority or outcome. */
export async function stageDEntryTaskWake(
  tx: TransactionSql,
  wake: DEntryTaskWake,
) {
  await tx`select pg_notify(${channel}, ${JSON.stringify(wake)})`;
}

export function openDEntryTaskWakeFeed(
  databaseUrl: string,
  receive: (wake: DEntryTaskWake) => void,
  onListen: () => void,
  applicationName = 'allrice-d-entry-task-ready',
  runCommitted?: (runId: string) => void,
) {
  return openPostgresNotifications(
    { connectionString: databaseUrl, application_name: applicationName },
    runCommitted ? [channel, runChannel] : [channel],
    (name, payload) => {
      let value: unknown;
      try {
        value = JSON.parse(payload);
      } catch {
        return;
      }
      if (name === runChannel) {
        const run = runEventSchema.safeParse(value);
        if (run.success) runCommitted?.(run.data.runId);
        return;
      }
      const wake = wakeSchema.safeParse(value);
      if (wake.success) receive(wake.data);
    },
    onListen,
  );
}

type Subscription = {
  receive(wake: DEntryTaskWake): void;
  rescan(): void;
};

/** The existing Run-event trigger fires at commit, including A5's append-only
 * native terminal event. Resolve it to the precise 4.0 root and account; a
 * child Run can unblock its root's A4 task after the root Run has ended. */
function readTerminalRunWakes(
  ids: readonly string[],
  accounts: readonly string[],
) {
  return getDatabase().begin('read only', async (tx) => {
    await tx`set local statement_timeout = '1500ms'`;
    return tx<DEntryTaskWake[]>`
      select distinct q.person_id as "personId", q.id as "taskId",
        case when q.source='goal' then 'goal'
          when q.state='failed' then 'settled' else 'observe' end as kind
      from allrice_runs r
      join allrice_d_entry_business_run_origins o on o.run_id=r.id
      join allrice_d_entry_task_queue q on q.person_id=r.owner_id
        and q.organization_id=r.organization_id and q.workspace_id=r.workspace_id
        and q.vm_id::text=o.origin#>>'{employee,session,vmId}'
        and q.thread_id::text=o.origin#>>'{employee,session,threadId}'
        and q.native_session_id=o.origin#>>'{employee,rootNativeSessionId}'
      where r.id in ${tx(ids)} and r.owner_id in ${tx(accounts)}
        and r.state in ('succeeded','failed','canceled')
        and (q.state in ('dispatching','running','recovering','uncertain')
          or (q.id=r.id and q.state='failed' and q.source='prompt'))`;
  });
}

function createFeed(url: string) {
  const accounts = new Map<string, Set<Subscription>>();
  const runs = new Set<string>();
  let scan: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closing: Promise<void> | undefined;

  function deliver(wake: DEntryTaskWake) {
    for (const listener of accounts.get(wake.personId) ?? [])
      listener.receive(wake);
  }

  function scheduleRunScan() {
    if (!runs.size || timer || scan || closing) return;
    timer = setTimeout(() => {
      timer = undefined;
      const ids = [...runs];
      runs.clear();
      const owners = [...accounts.keys()];
      if (!owners.length) return;
      scan = readTerminalRunWakes(ids, owners)
        .then((wakes) => {
          if (!closing) for (const wake of wakes) deliver(wake);
        })
        // A gap in this hint is covered by the existing durable sweep.
        .catch(() => {})
        .finally(() => {
          scan = undefined;
          scheduleRunScan();
        });
    }, 15).unref();
  }

  const feed = openDEntryTaskWakeFeed(
    url,
    deliver,
    () => {
      // LISTEN is active before this scan, including after a connection gap.
      for (const listeners of accounts.values())
        for (const listener of listeners) listener.rescan();
    },
    undefined,
    (runId) => {
      if (runs.size < maxTerminalLookups) runs.add(runId);
      scheduleRunScan();
    },
  );
  const unregister = registerDatabaseCloseHook(close);

  function close() {
    if (closing) return closing;
    feeds.delete(url);
    accounts.clear();
    runs.clear();
    clearTimeout(timer);
    unregister();
    return (closing = Promise.all([feed.close(), scan]).then(() => {}));
  }

  return { accounts, close };
}

const feeds = new Map<string, ReturnType<typeof createFeed>>();

/** Share one listener across account generations in this Worker process. */
export function subscribeDEntryTaskWakeups(
  personId: string,
  subscription: Subscription,
) {
  const url = process.env.DATABASE_URL;
  if (!url) return () => Promise.resolve();
  const feed = feeds.get(url) ?? createFeed(url);
  feeds.set(url, feed);
  const listeners = feed.accounts.get(personId) ?? new Set<Subscription>();
  feed.accounts.set(personId, listeners);
  listeners.add(subscription);
  let closing: Promise<void> | undefined;
  return () =>
    (closing ??= (async () => {
      listeners.delete(subscription);
      if (listeners.size === 0) feed.accounts.delete(personId);
      if (feed.accounts.size === 0) await feed.close();
    })());
}

/** Durable demand for a retained VM, independent of browser subscriptions.
 * This returns a selector and the original login ID. Startup reauthorizes
 * both under the same Person VM entry path as an authenticated page. */
export function readDEntryBacklogWakeBatch(
  after: { personId: string; position: string } | null,
  sql: ISql = getDatabase(),
) {
  return sql<
    {
      personId: string;
      organizationId: string;
      vmId: string;
      leaseEpoch: number;
      position: string;
      workspaceId: string;
      employeeInstanceId: string;
      threadId: string;
      loginSessionId: string;
    }[]
  >`
    select vm.person_id as "personId", vm.organization_id as "organizationId",
      vm.vm_id as "vmId", vm.lease_epoch as "leaseEpoch", demand.*
    from person_virtual_machines vm
    join allrice_d_entry_account_hosts host using (person_id, organization_id, vm_id)
    cross join lateral (
      select q.position, q.workspace_id as "workspaceId", q.employee_instance_id as "employeeInstanceId",
        q.thread_id as "threadId", q.login_session_id as "loginSessionId"
      from allrice_d_entry_task_queue q
      join allrice_sessions login on login.id=q.login_session_id and login.user_id=q.person_id
        and login.revoked_at is null and login.expires_at>statement_timestamp()
      join allrice_chat_sessions thread on thread.id=q.thread_id and thread.owner_id=q.person_id
        and thread.workspace_id=q.workspace_id and thread.organization_id=q.organization_id
        and thread.employee_instance_id=q.employee_instance_id and thread.archived_at is null
        and thread.execution_generation='4.0' and thread.visibility='private'
      join allrice_employee_instances employee on employee.id=q.employee_instance_id
        and employee.owner_id=q.person_id and employee.organization_id=q.organization_id
        and employee.workspace_id=q.workspace_id and employee.archived_at is null
      join allrice_employee_assignments assignment on assignment.id=employee.assignment_id and assignment.active
      join allrice_users owner on owner.id=q.person_id and owner.status='active'
      join allrice_organizations org on org.id=q.organization_id and org.archived_at is null
      join allrice_workspaces workspace on workspace.id=q.workspace_id
        and workspace.organization_id=q.organization_id and workspace.archived_at is null
      where q.person_id=vm.person_id and q.organization_id=vm.organization_id and q.vm_id=vm.vm_id
        and q.source in ('prompt','delegation')
        and (${after?.personId ?? null}::uuid is null or
          (q.person_id,q.position)>(${after?.personId ?? null}::uuid,${after?.position ?? null}::bigint))
        and exists (select 1 from allrice_memberships membership
          where membership.user_id=q.person_id and membership.organization_id=q.organization_id
            and membership.active and membership.role in ('admin','member')
            and (membership.workspace_id is null or membership.workspace_id=q.workspace_id))
        and ((q.state='queued' and q.eligible_at<=statement_timestamp())
          or q.state in ('reserved','dispatching','running','recovering','uncertain')
          or (q.source='prompt' and (q.state='succeeded' or (q.state='failed' and exists (
              select 1 from allrice_runs r where r.id=q.id and r.state='failed'
                and r.owner_id=q.person_id and r.organization_id=q.organization_id
                and r.workspace_id=q.workspace_id)))
            and q.native_message_id is not null
            and q.input->>'teamReturnDismissed' is distinct from 'true'
            and exists (select 1 from allrice_d_entry_task_queue member
              where member.person_id=q.person_id and member.organization_id=q.organization_id
                and member.vm_id=q.vm_id and member.source='delegation'
                and member.employee_instance_id<>q.employee_instance_id
                and member.login_session_id=q.login_session_id
                and member.state in ('succeeded','failed','cancelled')
                and member.input->'delegation'->>'runId'=q.id::text
                and member.input->'delegation'->>'nativeSessionId'=q.native_session_id
                and member.input ? 'teamReturnAuthorization'
                and member.input->>'teamReturnToLead' is distinct from 'true'
                and (
                  (member.input->'teamReturnAuthorization'->>'kind'='built-in'
                    and not (q.input ? 'admittedTeamIntent')
                    and q.input->'builtInDelegation' @> jsonb_build_object(
                      'kind','built-in','taskId',q.id,'requestId',q.request_id,
                      'loginSessionId',q.login_session_id,'binding',jsonb_build_object(
                        'personId',q.person_id,'organizationId',q.organization_id,
                        'workspaceId',q.workspace_id,'employeeInstanceId',q.employee_instance_id,
                        'threadId',q.thread_id,'vmId',q.vm_id,
                        'nativeSessionId',q.native_session_id,'parentNativeSessionId',null)))
                  or (not (q.input ? 'builtInDelegation')
                    and member.input->'teamReturnAuthorization'->>'kind' is distinct from 'built-in'
                    and (not (q.input ? 'admittedTeamIntent') or (
                      q.input->'admittedTeamIntent'->>'enabled'='true'
                      and q.input->'admittedTeamIntent'->>'rootSessionId'=q.native_session_id
                      and q.input->'admittedTeamIntent'->>'grantEpoch'=member.input->'teamReturnAuthorization'->>'grantEpoch'
                      and q.input->'admittedTeamIntent'->>'preferenceRevision'=member.input->'teamReturnAuthorization'->>'preferenceRevision'))
                    and exists (select 1 from allrice_settings plugin
                      where plugin.scope_type='user' and plugin.scope_id=q.person_id
                        and plugin.key=${'vocational.plugin.' + teamTaskPlugin.id + ':'} || q.organization_id::text
                        and plugin.value->>'installed'='true'
                        and plugin.value->'grants' @> jsonb_build_array(jsonb_build_object(
                          'workspaceId',q.workspace_id,'employeeInstanceId',q.employee_instance_id,
                          'epoch',member.input->'teamReturnAuthorization'->>'grantEpoch'))))
                ))
            and not exists (select 1 from allrice_d_entry_task_queue delivered
              where delivered.person_id=q.person_id and delivered.organization_id=q.organization_id
                and delivered.vm_id=q.vm_id and delivered.source='delegation'
                and delivered.input->'delegation'->>'runId'=q.id::text
                and delivered.input->>'teamReturnToLead'='true')))
      order by q.position limit 16
    ) demand
    where (${after?.personId ?? null}::uuid is null or vm.person_id>=${after?.personId ?? null}::uuid)
      and vm.phase in ('stopped','cold') and vm.lease_owner is null and vm.disk_retained
      and vm.egress_receipt is null and host.phase='stopped' and host.stop_receipt is not null
    order by vm.person_id, demand.position limit 16`;
}
