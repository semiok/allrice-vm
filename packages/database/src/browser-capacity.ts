import type { TransactionSql } from 'postgres';

export function browserAccountCapacity() {
  const scope = process.env.ALLRICE_BROWSER_QUOTA_SCOPE ?? 'per_user';
  const limit = Number(process.env.ALLRICE_BROWSER_QUOTA_LIMIT ?? 1);
  if (
    (scope !== 'per_user' && scope !== 'per_employee') ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 32
  )
    throw Error('BROWSER_QUOTA_INVALID');
  return { scope, limit };
}

/** Acquire after upstream lease/target checks. The account key stays the same
 * in both configurations so a worker never waits here holding a Run lock. */
export async function tryBrowserAccountLock(
  tx: TransactionSql,
  personId: string,
) {
  const [result] = await tx<{ acquired: boolean }[]>`
    select pg_try_advisory_xact_lock(hashtextextended('allrice:browser-capacity:' || ${personId}, 0)) acquired
  `;
  return result?.acquired === true;
}

/** All browser tasks, including the legacy Job path, charge the same account.
 * Unknown physical stops leave their running task charged. Only live queued
 * calls ahead in the durable order can delay a new dispatch. */
export async function hasBrowserAccountSlot(
  tx: TransactionSql,
  personId: string,
  taskId: string,
  employee: string | null,
  observedFull?: () => void,
) {
  const capacity = browserAccountCapacity();
  if (!(await tryBrowserAccountLock(tx, personId))) return false;
  const [row] = await tx<{ used: number }[]>`
    select count(*)::int used from (
      select task.id
      from allrice_managed_browser_tasks task
      join allrice_managed_browser_tasks next on next.id=${taskId}
      join allrice_runs run on run.id=task.run_id and run.organization_id=task.organization_id
        and run.workspace_id=task.workspace_id and run.owner_id=${personId}
      join allrice_execution_targets target on target.id=task.target_id
      left join allrice_browser_workspaces w on w.a5_call_id=task.a5_call_id
      left join allrice_run_events e on e.id=task.a5_call_id
      left join allrice_employee_runs er on er.run_id=task.run_id and task.a5_call_id is null
      left join allrice_chat_sessions s on s.id=er.session_id
      where task.status in ('queued','running') and task.id<>next.id
        and (${capacity.scope === 'per_user' || !employee} or
          coalesce(e.payload#>>'{session,employeeInstanceId}',s.employee_instance_id::text,${employee})=${employee})
        and (task.status='running' or (
          task.cancel_requested_at is null and run.state='running'
          and (task.created_at,task.id)<(next.created_at,next.id)
          and (w.execution_context->>'kind'='d-entry-a5-browser-workspace' or
            task.created_at+target.timeout_seconds*interval '1 second'>clock_timestamp())
          and (
            (task.job_id is not null and exists(
              select 1 from allrice_jobs j where j.id=task.job_id and j.attempt=task.job_attempt
                and j.status='running' and j.cancel_requested_at is null and j.lease_expires_at>clock_timestamp()
            )) or
            (w.id is not null and w.state='starting' and w.expires_at>clock_timestamp() and exists(
              select 1 from allrice_runtime_operations o where o.id=(w.execution_context->>'operationId')::uuid
                and o.snapshot->>'cancelRequestId' is null
                and (
                  o.snapshot->>'status'='ready' or
                  (o.snapshot->>'status' in ('dispatched','running') and o.lease_expires_at>clock_timestamp())
                )
            ))
          )
        ))
      limit ${capacity.limit}
    ) occupied`;
  const available = (row?.used ?? 0) < capacity.limit;
  if (!available) observedFull?.();
  return available;
}
