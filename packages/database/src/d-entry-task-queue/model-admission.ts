import { randomUUID } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import { assertDEntryMemberDelegationGrant } from '../d-entry-delegation.ts';
import {
  DEntryTeamReturnAuthorizationSchema,
  D_ENTRY_DELEGATION_RESERVE_THRESHOLD,
  type DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
import { deny } from './errors.ts';
import { claim, scheduleTurnMessageIds } from './receipts.ts';
import {
  advance,
  assertModelScheduleReceipts,
  countsAgainstQuota,
  lockQuota,
} from './sql.ts';
import { active, queueTransitions } from './transitions.ts';
import type {
  DEntryTaskHost,
  DEntryTaskHostAuthority,
  DEntryTaskScheduleTurn,
  Row,
  Source,
} from './types.ts';

/** Exact account inbox acceptance and execution fence in the caller transaction. */
import { stageDEntryTaskWake } from './wakeups.ts';

export async function readLockedDEntryTaskModelAdmission(
  tx: Sql | TransactionSql,
  host: DEntryTaskHost,
  binding: DEntryEmployeeSessionBinding,
  source: Exclude<Source, 'goal'>,
  messageId: string,
  cursor: number,
) {
  const [row] = await tx<Row[]>`select q.* from allrice_d_entry_task_queue q
    join allrice_d_entry_account_execution_fences f
      on f.person_id=q.person_id and f.organization_id=q.organization_id
      and f.execution_id=q.id and f.generation=q.claim_generation
      and f.vm_id=q.vm_id and f.native_session_id=q.native_session_id
      and f.message_id=q.native_message_id and f.cursor=q.native_cursor
    where q.person_id=${host.personId} and q.organization_id=${host.organizationId}
      and q.vm_id=${host.vmId} and q.workspace_id=${binding.workspaceId}
      and q.employee_instance_id=${binding.employeeInstanceId}
      and q.thread_id=${binding.threadId} and q.native_session_id=${binding.nativeSessionId}
      and q.claim_generation=${host.generation} and q.claim_epoch=${host.leaseEpoch}
      and q.claim_instance_id=${host.instanceId} and q.native_generation=${host.generation}
      and q.native_epoch=${host.leaseEpoch} and q.native_instance_id=${host.instanceId}
      and q.state='running' and q.source=${source} and q.native_receipt_id is not null
      and q.native_message_id=${messageId} and q.native_cursor<=${cursor}
      and f.stage in ('accepted','streaming') and f.superseded_by is null
      for share of q,f`;
  if (row?.input.teamReturnToLead === true) {
    const proof = DEntryTeamReturnAuthorizationSchema.safeParse(
      row.input.teamReturnAuthorization,
    );
    if (!proof.success) return null;
    const { matchesDEntryTeamAuthorization } =
      await import('../team-task-plugin.ts');
    if (!(await matchesDEntryTeamAuthorization(tx, binding, proof.data)))
      return null;
  }
  if (row?.source === 'delegation')
    await assertDEntryMemberDelegationGrant(
      tx,
      binding,
      row.input,
      row.login_session_id,
    );
  return row ?? null;
}

/** Terminal delivery revalidation for an already-dispatched session-title call
 * whose sibling assistant turn may have already completed the parent task.
 * Strictly requires exact task/attempt/host/binding identity and only permits
 * either an active running claim or a cleanly succeeded task with finished fence. */
export async function readLockedDEntryTaskSucceededTerminal(
  tx: Sql | TransactionSql,
  host: DEntryTaskHost,
  binding: DEntryEmployeeSessionBinding,
  expected: {
    taskId: string;
    claimId: string;
    attemptId: string;
    source: 'prompt' | 'delegation';
    messageId: string;
    cursor: number;
  },
) {
  const [row] = await tx<Row[]>`select q.* from allrice_d_entry_task_queue q
    join allrice_d_entry_account_execution_fences f
      on f.person_id=q.person_id and f.organization_id=q.organization_id
      and f.execution_id=q.id and f.generation=q.native_generation
      and f.vm_id=q.vm_id and f.native_session_id=q.native_session_id
      and f.message_id=q.native_message_id and f.cursor=q.native_cursor
    where q.id=${expected.taskId}
      and q.person_id=${host.personId} and q.organization_id=${host.organizationId}
      and q.vm_id=${host.vmId} and q.workspace_id=${binding.workspaceId}
      and q.employee_instance_id=${binding.employeeInstanceId}
      and q.thread_id=${binding.threadId} and q.native_session_id=${binding.nativeSessionId}
      and q.native_attempt_id=${expected.attemptId}
      and q.native_generation=${host.generation}
      and q.native_epoch=${host.leaseEpoch} and q.native_instance_id=${host.instanceId}
      and q.source=${expected.source} and q.native_receipt_id is not null
      and q.native_message_id=${expected.messageId} and q.native_cursor<=${expected.cursor}
      and f.superseded_by is null
      and (
        (
          q.state='running'
          and q.claim_id=${expected.claimId}
          and q.claim_generation=${host.generation}
          and q.claim_epoch=${host.leaseEpoch}
          and q.claim_instance_id=${host.instanceId}
          and f.stage in ('accepted','streaming')
        )
        or (
          q.state='succeeded'
          and q.claim_id is null
          and f.stage='finished'
        )
      )
      for share of q,f`;
  if (!row) return null;
  if (row.input.teamReturnToLead === true) {
    const proof = DEntryTeamReturnAuthorizationSchema.safeParse(
      row.input.teamReturnAuthorization,
    );
    if (!proof.success) return null;
    const { matchesDEntryTeamAuthorization } =
      await import('../team-task-plugin.ts');
    if (!(await matchesDEntryTeamAuthorization(tx, binding, proof.data)))
      return null;
  }
  if (row.source === 'delegation')
    await assertDEntryMemberDelegationGrant(
      tx,
      binding,
      row.input,
      row.login_session_id,
    );
  return row;
}

export function createModelAdmissionMethods(
  db: Sql,
  authority: DEntryTaskHostAuthority | undefined,
  options: { requireCutover?: boolean },
) {
  return {
    /** Resolve a billable attempt only from the current A4 acceptance and its
     * matching A3 fence. A reservation, unacknowledged dispatch or recovered
     * old generation is not an admission. */
    async readModelAdmission(
      host: DEntryTaskHost,
      binding: DEntryEmployeeSessionBinding,
      source: Exclude<Source, 'goal'>,
      messageId: string,
      cursor: number,
      transaction?: TransactionSql,
      schedule?: DEntryTaskScheduleTurn,
    ) {
      if (!authority) throw Error('D_ENTRY_TASK_HOST_FENCE_REQUIRED');
      if (source === 'schedule' && !schedule) return deny();
      const scheduleIds = schedule
        ? scheduleTurnMessageIds(schedule, cursor)
        : undefined;
      if (scheduleIds === null) return deny();
      async function read(tx: TransactionSql) {
        const row = await readLockedDEntryTaskModelAdmission(
          tx,
          host,
          binding,
          source,
          messageId,
          cursor,
        );
        if (!row) return null;
        if (schedule && scheduleIds)
          await assertModelScheduleReceipts(tx, row, schedule, scheduleIds);
        return claim(row);
      }
      return transaction
        ? read(transaction)
        : db.begin(async (tx) => {
            await tx`select set_config('lock_timeout', '500ms', true),
              set_config('statement_timeout', '1500ms', true)`;
            const { assertDEntryAccountHostWriter } =
              await import('../d-entry-account-host.ts');
            await assertDEntryAccountHostWriter(
              tx,
              host,
              options.requireCutover,
            );
            return read(tx);
          });
    },

    async assertSessionTitleTerminalDelivery(
      host: DEntryTaskHost,
      binding: DEntryEmployeeSessionBinding,
      expected: {
        taskId: string;
        claimId: string;
        attemptId: string;
        source: 'prompt' | 'delegation';
        messageId: string;
        cursor: number;
      },
      transaction?: TransactionSql,
    ) {
      if (!authority) throw Error('D_ENTRY_TASK_HOST_FENCE_REQUIRED');
      async function verify(tx: TransactionSql) {
        const row = await readLockedDEntryTaskSucceededTerminal(
          tx,
          host,
          binding,
          expected,
        );
        if (!row) return deny();
      }
      if (transaction) {
        await verify(transaction);
        return;
      }
      await db.begin(async (tx) => {
        await tx`select set_config('lock_timeout', '500ms', true),
          set_config('statement_timeout', '1500ms', true)`;
        const { assertDEntryAccountHostWriter } =
          await import('../d-entry-account-host.ts');
        await assertDEntryAccountHostWriter(tx, host, options.requireCutover);
        await verify(tx);
      });
    },

    /** Stock rc.2 has already adopted this delivery. Atomically reserve its
     * model slot and mirror its authenticated acceptance, with no second inbox
     * dispatch. A busy account or an existing task on this Session denies the
     * model request. */
    async adoptDeliveredSchedule(
      host: DEntryTaskHost,
      binding: DEntryEmployeeSessionBinding,
      schedule: DEntryTaskScheduleTurn,
      modelCursor: number,
      authorize: (tx: TransactionSql) => Promise<void>,
      signal: AbortSignal,
    ) {
      signal.throwIfAborted();
      const ids = scheduleTurnMessageIds(schedule, modelCursor);
      if (ids === null) return deny();
      const acceptance = schedule.messages[0]!;
      if (
        !authority ||
        binding.personId !== host.personId ||
        binding.organizationId !== host.organizationId ||
        binding.vmId !== host.vmId ||
        binding.parentNativeSessionId !== null
      )
        return deny();
      return authority.withWriter(host, async (writer) => {
        const { tx } = writer;
        await authorize(tx);
        await tx`insert into allrice_d_entry_task_quotas(person_id)
          values (${host.personId}) on conflict (person_id) do nothing`;
        const limit = await lockQuota(tx, host.personId);
        if (limit === null) return deny();
        const [have] = await tx<Row[]>`select * from allrice_d_entry_task_queue
          where person_id=${host.personId} and organization_id=${host.organizationId}
            and source='schedule' and request_id=${acceptance.messageId} for share`;
        if (have) {
          if (
            have.claim_generation !== host.generation ||
            have.native_session_id !== binding.nativeSessionId ||
            have.state !== 'running'
          )
            return deny();
          return assertModelScheduleReceipts(tx, have, schedule, ids);
        }
        const [count] = await tx<{ used: number; busy: boolean }[]>`select
          count(*) filter (where ${limit < D_ENTRY_DELEGATION_RESERVE_THRESHOLD} or source<>'delegation')::integer as used,
          coalesce(bool_or(vm_id=${host.vmId}
            and native_session_id=${binding.nativeSessionId}),false) as busy
          from allrice_d_entry_task_queue where person_id=${host.personId}
            and state in ${tx(active)} and ${countsAgainstQuota(tx, host)}`;
        if (!count || count.used >= limit || count.busy) return deny();
        const [quota] = await tx<{ next_position: string }[]>`
          update allrice_d_entry_task_quotas set next_position=next_position+1
          where person_id=${host.personId} returning next_position`;
        if (!quota) return deny();
        const id = randomUUID();
        signal.throwIfAborted();
        const [row] = await tx<Row[]>`insert into allrice_d_entry_task_queue
          (person_id,position,dispatch_position,organization_id,workspace_id,employee_instance_id,thread_id,
            vm_id,native_session_id,source,request_id,input,state,claim_id,claim_instance_id,claim_epoch,claim_generation,
            native_attempt_id,native_operation,native_instance_id,native_epoch,native_generation,
            native_receipt_id,native_message_id,native_cursor)
          values (${host.personId},${quota.next_position},${quota.next_position},${host.organizationId},${binding.workspaceId},
            ${binding.employeeInstanceId},${binding.threadId},${host.vmId},${binding.nativeSessionId},'schedule',
            ${acceptance.messageId},'{"alreadyDelivered":true}'::jsonb,${queueTransitions.adoptSchedule.to},${id},${host.instanceId},${host.leaseEpoch},
            ${host.generation},${id},'dispatch',${host.instanceId},${host.leaseEpoch},${host.generation},
            ${acceptance.receiptId},${acceptance.messageId},${acceptance.cursor}) returning *`;
        if (!row) return deny();
        await assertModelScheduleReceipts(tx, row, schedule, ids);
        const armed = {
          ...row,
          state: queueTransitions.dispatch.to,
          native_receipt_id: null,
          native_message_id: null,
          native_cursor: null,
        };
        await advance(
          writer,
          { ...armed, state: queueTransitions.reserve.to },
          armed,
        );
        await advance(writer, armed, row, null, acceptance);
        await stageDEntryTaskWake(tx, {
          personId: host.personId,
          kind: 'observe',
          taskId: row.id,
        });
        signal.throwIfAborted();
        writer.touch();
      });
    },
  };
}
