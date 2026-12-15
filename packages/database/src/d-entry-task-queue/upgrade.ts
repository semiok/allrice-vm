import type { DEntryAccountHostKey } from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { readDEntryTeamReturns } from '../d-entry-team-returns.ts';
import { steerAttemptKey } from './steer.ts';

export type DEntryUpgradeQueueItem = {
  executionId: string;
  generation: string | null;
  nativeSessionId: string;
  attemptId: string | null;
  source: string;
  state: string;
  fenceStage: string | null;
  recovery: string | null;
  disposition: 'active' | 'unconfirmed' | 'retained' | 'confirmed-inactive';
};

/** Read while claim/dispatch admission is fenced. The decision never changes
 * a claim, settles an unknown outcome or grants permission to send it again. */
export async function readDEntryUpgradeQueue(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  joinedHost = false,
) {
  const rows = await tx<DEntryUpgradeQueueItem[]>`
    with tasks as (
      select q.* from allrice_d_entry_task_queue q
      where q.person_id=${host.personId} and q.organization_id=${host.organizationId}
        and q.vm_id=${host.vmId}
        and q.state in ('queued','reserved','dispatching','running','recovering','uncertain')
    ), fences as (
      select f.* from allrice_d_entry_account_execution_fences f
      where f.person_id=${host.personId} and f.superseded_by is null and f.stage<>'finished'
        and ((f.organization_id=${host.organizationId} and f.vm_id=${host.vmId})
          or f.execution_id in (select id from tasks))
    ), classified as (
      select coalesce(q.id,f.execution_id) as "executionId",
        coalesce(q.claim_generation,f.generation) as generation,
        coalesce(q.native_session_id,f.native_session_id) as "nativeSessionId",
        q.native_attempt_id as "attemptId", coalesce(q.source,'fence') as source,
        coalesce(q.state,'orphan') as state, f.stage as "fenceStage", f.recovery,
        case
          when q.state in ('queued','reserved') and q.native_attempt_id is null
            and q.native_message_id is null and q.checkpoint is null
            and not (q.input ? ${steerAttemptKey}) and f.execution_id is null
          then 'retained'
          when q.state in ('uncertain','recovering') and f.stage='effect-unknown'
            and q.source in ('prompt','delegation') and q.native_attempt_id is not null
            and q.request_id<>''
            and (q.source<>'delegation' or (
              jsonb_typeof(q.input->'delegation')='object'
              and length(q.input->'delegation'->>'runId')>0
              and length(q.input->'delegation'->>'nativeSessionId')>0))
            and f.message_id is not distinct from q.native_message_id
            and f.cursor is not distinct from q.native_cursor
            and (
              (${joinedHost} and q.claim_generation=${host.generation}
                and q.claim_instance_id=${host.instanceId} and q.claim_epoch=${host.leaseEpoch}
                and q.native_generation=q.claim_generation
                and q.native_instance_id=q.claim_instance_id and q.native_epoch=q.claim_epoch)
              or (q.claim_generation=${host.generation}
                and q.claim_instance_id=${host.instanceId} and q.claim_epoch=${host.leaseEpoch}
                and q.native_generation<>q.claim_generation and exists (
                  select 1 from allrice_d_entry_account_execution_fences prior
                  where prior.person_id=f.person_id and prior.organization_id=f.organization_id
                    and prior.vm_id=f.vm_id and prior.native_session_id=f.native_session_id
                    and prior.execution_id=f.execution_id and prior.superseded_by=f.generation
                    and prior.recovery in ('needs-reconciliation','resume-native')))
              or (q.claim_generation<>${host.generation} and f.recovery_generation=${host.generation}
                and f.recovery='needs-reconciliation')
            )
          then 'confirmed-inactive'
          when q.state in ('reserved','dispatching','running','recovering') then 'active'
          when q.state='uncertain' and f.stage='effect-unknown'
            and q.claim_generation=${host.generation} and not ${joinedHost}
          then 'active'
          else 'unconfirmed'
        end as disposition
      from tasks q full join fences f on f.person_id=q.person_id
        and f.organization_id=q.organization_id and f.vm_id=q.vm_id
        and f.native_session_id=q.native_session_id and f.execution_id=q.id
        and f.generation=q.claim_generation
    )
    select * from classified
    order by case disposition when 'unconfirmed' then 0 when 'active' then 1 else 2 end, "executionId", generation
    limit 50`;
  const returns = await readDEntryTeamReturns(tx, host, undefined, {
    limit: 16,
  });
  return {
    tasks: rows,
    pendingReturns: returns.map(({ runId, nativeSessionId, members }) => ({
      runId,
      nativeSessionId,
      members: members.map(({ id, requestId }) => ({ id, requestId })),
    })),
  };
}
