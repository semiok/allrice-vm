import { dispatchReplayedKey, terminalTurnKey } from './types.ts';
import { isNativeContinuationRequest } from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import type { DEntryTaskQueueState, RequestContext } from '@allrice/contracts';
import { deny } from './errors.ts';
import {
  continuationResumeSource,
  matchesScheduleRootReceipt,
  nativeAttempt,
} from './receipts.ts';
import type {
  DEntryQueuedNativeAttempt,
  DEntryTaskCheckpoint,
  DEntryTaskClaim,
  DEntryTaskHost,
  DEntryTaskHostWriter,
  DEntryTaskNativeAcceptance,
  DEntryTaskScheduleTurn,
  Row,
} from './types.ts';

// Inline only these enum literals. PostgreSQL can still infer the existing
// partial index predicates when it chooses a generic prepared plan.
const stateLiteral = {
  queued: (tx: TransactionSql) => tx`'queued'`,
  reserved: (tx: TransactionSql) => tx`'reserved'`,
  dispatching: (tx: TransactionSql) => tx`'dispatching'`,
  running: (tx: TransactionSql) => tx`'running'`,
  recovering: (tx: TransactionSql) => tx`'recovering'`,
  uncertain: (tx: TransactionSql) => tx`'uncertain'`,
  succeeded: (tx: TransactionSql) => tx`'succeeded'`,
  failed: (tx: TransactionSql) => tx`'failed'`,
  cancelled: (tx: TransactionSql) => tx`'cancelled'`,
};

export function sqlState(tx: TransactionSql, state: DEntryTaskQueueState) {
  return stateLiteral[state](tx);
}

export function sqlStateList(
  tx: TransactionSql,
  [first, ...rest]: readonly [DEntryTaskQueueState, ...DEntryTaskQueueState[]],
) {
  const states = rest.reduce(
    (prior, state) => tx`${prior},${sqlState(tx, state)}`,
    sqlState(tx, first),
  );
  return tx`(${states})`;
}

export function advance(
  writer: DEntryTaskHostWriter,
  previous: Row,
  row: Row,
  notAcceptedReceiptId: string | null = null,
  acceptance: DEntryTaskNativeAcceptance | null = null,
  closeUnconfirmedDispatch?: true,
) {
  return writer.advance({
    source: row.source,
    executionId: row.id,
    nativeSessionId: row.native_session_id,
    previousGeneration: previous.claim_generation!,
    previousState: previous.state,
    previousAttempt: nativeAttempt(previous),
    priorNoAcceptance: previous.no_acceptance_retryable !== null,
    notAcceptedReceiptId,
    closeUnconfirmedDispatch,
    acceptance,
    state: row.state,
    attempt: nativeAttempt(row),
    checkpoint: row.checkpoint,
  });
}

/** Canonical A4 lock order: person_virtual_machines (FOR SHARE) ->
 * allrice_d_entry_account_hosts (FOR SHARE/UPDATE) ->
 * allrice_d_entry_task_quotas (FOR UPDATE via lockQuota) ->
 * allrice_d_entry_task_queue (FOR SHARE/UPDATE) ->
 * allrice_d_entry_account_execution_fences (FOR SHARE/UPDATE). */
export async function lockQuota(tx: TransactionSql, personId: string) {
  const [row] = await tx<{ active_limit: number }[]>`select active_limit
    from allrice_d_entry_task_quotas where person_id=${personId} for update`;
  return row?.active_limit ?? null;
}

/** Caller must already hold lockQuota(tx, personId) or follow the canonical
 * quotas -> queue lock order before touching allrice_d_entry_task_queue. */
export async function allocateQuotaPosition(
  tx: TransactionSql,
  personId: string,
) {
  const [row] = await tx<{ next_position: string }[]>`
    update allrice_d_entry_task_quotas set next_position=next_position+1
    where person_id=${personId} returning next_position`;
  return row?.next_position ?? null;
}

// After replacement, an unarmed old-VM reservation in this organization
// can never write. Keep the record for the eventual Goal owner to reconcile.
export function countsAgainstQuota(tx: TransactionSql, host: DEntryTaskHost) {
  return tx`not (source='goal' and state='reserved'
    and native_attempt_id is null and native_message_id is null and checkpoint is null
    and organization_id=${host.organizationId} and vm_id<>${host.vmId})`;
}

export async function currentStopLease(
  tx: TransactionSql,
  host: DEntryTaskHost,
  ownerToken: string,
) {
  const [row] = await tx`select vm_id from person_virtual_machines
    where person_id=${host.personId} and organization_id=${host.organizationId}
      and vm_id=${host.vmId} and instance_id=${host.instanceId}
      and lease_epoch=${host.leaseEpoch} and phase='running'
      and disk_retained and lease_owner=${ownerToken} and lease_expires_at>clock_timestamp() for share`;
  return Boolean(row);
}

export function visible(
  tx: TransactionSql,
  context: Pick<RequestContext, 'actor' | 'organizationId' | 'workspaceId'>,
  lockSession = false,
) {
  return tx`q.source<>'goal' and not (q.input ? 'brandMediaAi')
    and q.person_id=${context.actor.id} and q.organization_id=${context.organizationId}
    and (${context.workspaceId}::uuid is null or q.workspace_id=${context.workspaceId})
    and ${authorizedQueueThread(tx, context, undefined, lockSession)}`;
}

export function authorizedQueueThread(
  tx: TransactionSql,
  context: Pick<RequestContext, 'actor' | 'organizationId' | 'workspaceId'>,
  threadId?: string,
  lockSession = false,
) {
  return tx`exists (select 1 from allrice_workspaces w
      join allrice_employee_instances e on e.workspace_id=w.id and e.organization_id=w.organization_id
      join allrice_employee_assignments a on a.id=e.assignment_id and a.active
      join allrice_employees employee on employee.id=a.employee_id and employee.status='active'
      join allrice_chat_sessions s on s.employee_instance_id=e.id and s.workspace_id=w.id
      where w.organization_id=${context.organizationId} and w.archived_at is null
        and (${context.workspaceId}::uuid is null or w.id=${context.workspaceId})
        and e.owner_id=${context.actor.id} and e.archived_at is null
        and exists(select 1 from allrice_memberships m
          where m.user_id=e.owner_id and m.organization_id=w.organization_id and m.active
            and (m.workspace_id is null or m.workspace_id=w.id))
        and not exists(select 1 from allrice_platform_employee_tenant_assignments withdrawn
          where withdrawn.organization_id=a.organization_id and withdrawn.workspace_id=a.workspace_id
            and withdrawn.tenant_employee_id=a.employee_id and not withdrawn.active)
        and s.organization_id=w.organization_id and s.owner_id=e.owner_id
        and s.archived_at is null and s.visibility='private' and s.execution_generation='4.0'
        ${
          threadId
            ? tx`and s.id=${threadId}`
            : tx`and s.id=q.thread_id and w.id=q.workspace_id and e.id=q.employee_instance_id`
        }
      ${lockSession ? tx`for share of s,e,a,employee` : tx``})`;
}

/** The A4 quota and task row are already locked. A recovery decision is
 * written only by a replacement Host after joining its predecessor. An
 * uncertain attempt on the live generation alone does not prove that. */
export async function lockJoinedUncertainFence(tx: TransactionSql, task: Row) {
  const original = continuationResumeSource(task);
  const unoffered =
    original &&
    task.no_acceptance_retryable === false &&
    task.no_acceptance_receipt === task.checkpoint?.checkpointId;
  const [fence] = await tx<{ generation: string }[]>`
    select f.generation from allrice_d_entry_account_execution_fences f
    where f.person_id=${task.person_id} and f.organization_id=${task.organization_id}
      and f.execution_id=${task.id} and f.vm_id=${task.vm_id}
      and f.native_session_id=${task.native_session_id}
      and f.generation=${task.claim_generation} and f.stage='effect-unknown'
      and f.superseded_by is null
      and ((${task.native_generation}::uuid <> f.generation and exists (
          select 1 from allrice_d_entry_account_execution_fences prior
          where prior.person_id=f.person_id and prior.organization_id=f.organization_id
            and prior.vm_id=f.vm_id and prior.native_session_id=f.native_session_id
            and prior.execution_id=f.execution_id and prior.superseded_by=f.generation
            and prior.recovery in ('needs-reconciliation','resume-native')
      )) ${
        unoffered
          ? tx`or (${task.native_generation}::uuid=f.generation
            and f.message_id=${original.messageId} and f.cursor=${original.cursor})`
          : tx``
      })
    for update of f`;
  return fence;
}

export type TransitionOptions = {
  input?: Row['input'];
  markDispatchReplayed?: true;
  arm?: DEntryQueuedNativeAttempt['operation'];
  resetAttempt?: true;
  receiptId?: string;
  checkpoint?: DEntryTaskCheckpoint;
  acceptance?: DEntryTaskNativeAcceptance;
  missingAcceptance?: true;
  delegationAcceptance?: true;
  notAcceptedReceiptId?: string;
  clearCheckpoint?: true;
  matchAttemptOnly?: true;
  confirmExternalEffects?: true;
  unconfirmedDispatch?: true;
  closeUnconfirmedDispatch?: true;
  promptNotAccepted?: true;
  terminalTurn?: number | null;
  postpone?: true;
};

/** Caller must acquire lockQuota(tx, host.personId) first and pass its
 * returned active_limit so quotas -> queue ordering is structurally enforced
 * before locking allrice_d_entry_task_queue (including postpone: true). */
export async function lockTransitionRow(
  tx: TransactionSql,
  host: DEntryTaskHost,
  ticket: DEntryTaskClaim,
  from: readonly DEntryTaskQueueState[],
  options: TransitionOptions,
  quotaLimit: number,
) {
  if (!Number.isInteger(quotaLimit) || quotaLimit <= 0)
    throw Error('D_ENTRY_TASK_QUOTA_LOCK_REQUIRED');
  const [previous] = await tx<Row[]>`select * from allrice_d_entry_task_queue
    where id=${ticket.id} and person_id=${host.personId} and organization_id=${host.organizationId}
      and vm_id=${host.vmId} and claim_instance_id=${host.instanceId} and claim_epoch=${host.leaseEpoch}
      and claim_generation=${host.generation} and state in ${tx(from)}
      and source<>'goal'
      ${options.matchAttemptOnly ? tx`` : tx`and claim_id=${ticket.claimId}`}
      and native_attempt_id is not distinct from ${ticket.attempt?.attemptId ?? null}::uuid
      ${options.missingAcceptance ? tx`and native_message_id is null` : tx``}
    for update`;
  return previous;
}

export async function writeTransitionRow(
  tx: TransactionSql,
  host: DEntryTaskHost,
  previous: Row,
  to: DEntryTaskQueueState,
  options: TransitionOptions,
  release: boolean,
) {
  if (previous.person_id !== host.personId)
    throw Error('D_ENTRY_TASK_QUEUE_LOST_TRANSITION');
  let postponedPosition: string | null = null;
  if (options.postpone) {
    postponedPosition = await allocateQuotaPosition(tx, host.personId);
    if (postponedPosition === null)
      throw Error('D_ENTRY_TASK_QUEUE_LOST_TRANSITION');
  }
  const continuation =
    previous.source === 'prompt' &&
    isNativeContinuationRequest(previous.input.request);
  const resumed =
    options.arm === 'resume' && continuation
      ? options.checkpoint?.source
      : undefined;
  const originalScope = resumed?.operation === 'dispatch' && resumed.attemptId;
  const [row] = await tx<Row[]>`
    update allrice_d_entry_task_queue set
      ${
        options.arm
          ? tx`native_attempt_id=claim_id,native_instance_id=claim_instance_id,
            native_epoch=claim_epoch,native_generation=claim_generation,
            native_operation=${options.arm},native_receipt_id=null,native_message_id=null,native_cursor=null,`
          : options.resetAttempt
            ? tx`native_attempt_id=null,native_instance_id=null,native_epoch=null,native_generation=null,native_operation=null,native_receipt_id=null,native_message_id=null,native_cursor=null,`
            : options.receiptId !== undefined
              ? tx`native_receipt_id=${options.receiptId},`
              : tx``
      }
      ${
        options.acceptance
          ? tx`native_message_id=${options.acceptance.messageId},native_cursor=${options.acceptance.cursor},`
          : tx``
      }
      ${
        options.arm || options.acceptance || release
          ? tx`no_acceptance_retryable=null,no_acceptance_receipt=null,`
          : tx``
      }
      ${
        to === 'failed' &&
        previous.source === 'prompt' &&
        previous.native_operation !== 'resume' &&
        previous.native_message_id === null &&
        (options.promptNotAccepted ||
          (previous.native_operation === 'dispatch' &&
            previous.no_acceptance_retryable === false &&
            previous.no_acceptance_receipt &&
            previous.no_acceptance_receipt === options.receiptId))
          ? tx`native_prompt_not_accepted=true,`
          : tx``
      }
      ${release ? tx`claim_id=null,claim_instance_id=null,claim_epoch=null,claim_generation=null,` : tx``}
      ${
        options.checkpoint
          ? tx`checkpoint=${tx.json(options.checkpoint)},`
          : options.clearCheckpoint || options.resetAttempt
            ? tx`checkpoint=null,`
            : tx``
      }
      ${
        originalScope
          ? tx`input=jsonb_set(input,'{nativeDispatchScopeId}',to_jsonb(${originalScope}::text)),`
          : options.arm === 'dispatch' &&
              (previous.source === 'delegation' || continuation)
            ? tx`input=jsonb_set(input,'{nativeDispatchScopeId}',to_jsonb(claim_id::text)),`
            : options.input
              ? tx`input=${tx.json(options.input)},`
              : options.markDispatchReplayed
                ? tx`input=jsonb_set(input, array[${dispatchReplayedKey}]::text[], 'true'::jsonb),`
                : options.terminalTurn !== undefined
                  ? tx`input=jsonb_set(input, array[${terminalTurnKey}]::text[],
                  coalesce(to_jsonb(${options.terminalTurn}::bigint), 'null'::jsonb)),`
                  : tx``
      }
      ${postponedPosition !== null ? tx`dispatch_position=${postponedPosition},eligible_at=clock_timestamp()+interval '1 second',` : tx``}
      state=${to}, updated_at=clock_timestamp()
    where id=${previous.id}
    returning *`;
  if (!row) throw Error('D_ENTRY_TASK_QUEUE_LOST_TRANSITION');
  return row;
}

/** Each accepted schedule shares the existing A4 root slot. The original
 * step ledger prevents a receipt from moving to a different task or turn. */
export async function assertModelScheduleReceipts(
  tx: TransactionSql,
  root: Row,
  schedule: DEntryTaskScheduleTurn,
  ids: string[],
) {
  if (!matchesScheduleRootReceipt(root, schedule, ids)) return deny();
  const [claimedElsewhere] = await tx`select id from allrice_d_entry_task_queue
    where person_id=${root.person_id} and organization_id=${root.organization_id}
      and id<>${root.id} and (native_message_id=any(${ids}::text[])
        or (source='schedule' and request_id=any(${ids}::text[])))
    limit 1 for share`;
  if (claimedElsewhere) return deny();
  const [recordedElsewhere] = await tx`select e.id
    from allrice_run_events e join allrice_runs r on r.id=e.run_id
    cross join lateral jsonb_array_elements(e.payload->'accountScheduleContributors') recorded(receipt)
    join jsonb_array_elements(${tx.json(schedule.messages)}) wanted(receipt)
      on wanted.receipt->>'messageId'=recorded.receipt->>'messageId'
    where e.organization_id=${root.organization_id} and r.owner_id=${root.person_id}
      and e.event_type='step.started' and e.payload->'scheduledMessageIds' ?| ${ids}::text[]
      and (e.run_id<>${root.id} or e.payload->>'accountScheduleTurn' is distinct from ${String(schedule.turn)}
        or recorded.receipt<>wanted.receipt)
    limit 1`;
  if (recordedElsewhere) return deny();
}
