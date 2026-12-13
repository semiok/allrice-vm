import type postgres from 'postgres';
import { projectTaskClock, type TaskClockRow } from './task-clock.ts';
type Tx = postgres.TransactionSql;
export class MemoryWorkerAuthorityError extends Error {
  readonly code = 'identity_denied';
  constructor() {
    super('identity_denied');
  }
}
const deny = (): never => {
  throw new MemoryWorkerAuthorityError();
};

export type MemoryRunScope = {
  organizationId: string;
  workspaceId: string;
  ownerId: string;
  sessionId: string;
  runId: string;
};
export type MemoryWorker = {
  workerId: string;
  jobId: string;
  leaseToken: string;
  attempt: number;
};
export async function assertMemoryWorker(
  tx: Tx,
  scope: MemoryRunScope,
  worker: MemoryWorker,
  lock: boolean,
) {
  const roots =
    await tx`select root_run_id,(cancel_requested_at is null and cancel_request_id is null and deadline_at>clock_timestamp()) live
    from allrice_runtime_roots where root_run_id=${scope.runId} ${lock ? tx`for share nowait` : tx``}`;
  if (roots.some((r) => !r.live)) return deny();
  // Roots may be absent; still take Job before Run and recheck the lease below.
  if (lock)
    await tx`select id from allrice_jobs
    where id=${worker.jobId} and run_id=${scope.runId} for share`;
  const [live] =
    await tx`select j.id ${lock ? tx`,er.memory_context_state` : tx``} from allrice_jobs j join allrice_runs r on r.id=j.run_id
    join allrice_employee_runs er on er.run_id=r.id
    where j.id=${worker.jobId} and j.run_id=${scope.runId} and j.organization_id=${scope.organizationId}
      and j.workspace_id=${scope.workspaceId} and j.owner_id=${scope.ownerId}
      and r.organization_id=j.organization_id and r.workspace_id=j.workspace_id and r.owner_id=j.owner_id
      and er.organization_id=r.organization_id and er.workspace_id=r.workspace_id and er.owner_id=r.owner_id and er.session_id=${scope.sessionId}
      and j.status='running' and r.state='running' and er.status='running'
      and j.worker_id=${worker.workerId} and j.attempt=${worker.attempt} and j.lease_token=${worker.leaseToken}
      and j.cancel_requested_at is null and j.timeout_at>clock_timestamp() and j.lease_expires_at>clock_timestamp()
      and not exists(select 1 from allrice_runtime_run_links l where l.run_id=r.id and l.root_run_id<>r.id)
    ${lock ? tx`for share of r,j for no key update of er` : tx``}`;
  if (!live) return deny();
  // Sample after the lease locks, and again at the end. Memory only needs
  // the deadline projection, not the timeline's model/tool call counts.
  const [row] = await tx<(TaskClockRow & { now: Date })[]>`
    select c.*,clock_timestamp() as now from allrice_task_clocks c where c.run_id=${scope.runId}`;
  const clock = row && projectTaskClock(row, row.now);
  if (
    clock &&
    (clock.deadlineAt.getTime() <= Date.now() ||
      (clock.remainingMs !== null && clock.remainingMs <= 0))
  )
    return deny();
  return live.memory_context_state;
}
