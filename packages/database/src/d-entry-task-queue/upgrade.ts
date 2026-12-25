import type { DEntryAccountHostKey, DEntryAccountVm } from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { activeDEntryA2Write } from '../d-entry-a2-write-revocation.ts';
import { dEntryHostToolOperationOrigins } from '../d-entry-business-authority.ts';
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

/** Correlate with an exact VM/Host scope. This query never settles an outcome
 * or gives a successor authority to send the original attempt again. */
function classifyUpgradeQueue(tx: TransactionSql) {
  return tx`with tasks as (
      select q.* from allrice_d_entry_task_queue q
      where q.person_id=scope.person_id and q.organization_id=scope.organization_id
        and q.vm_id=scope.vm_id
        and q.state in ('queued','reserved','dispatching','running','recovering','uncertain')
    ), fences as (
      select f.* from allrice_d_entry_account_execution_fences f
      where f.person_id=scope.person_id and f.superseded_by is null and f.stage<>'finished'
        and ((f.organization_id=scope.organization_id and f.vm_id=scope.vm_id)
          or f.execution_id in (select id from tasks))
    )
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
          and (q.source<>'delegation' or (
            q.request_id ~ '^[a-f0-9]{64}$'
            and q.input#>>'{delegation,runId}' ~ '^[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$'
            and length(q.input#>>'{delegation,nativeSessionId}') between 1 and 256
            and length(q.input#>>'{delegation,callId}') between 1 and 256
            and (q.native_operation='resume' or not (q.input ? 'nativeDispatchScopeId')
              or q.input->>'nativeDispatchScopeId'=q.native_attempt_id::text)))
          and (q.native_operation='dispatch' or (
            q.checkpoint->>'checkpointId' ~ '^[a-f0-9]{64}$'
            and length(q.checkpoint->>'evidenceId')>0
            and length(q.checkpoint#>>'{source,messageId}')>0
            and q.checkpoint#>>'{source,cursor}' ~ '^[0-9]+$'))
          and f.message_id is not distinct from q.native_message_id
          and f.cursor is not distinct from q.native_cursor
          and exists (
            select 1 from allrice_d_entry_employee_sessions binding
            where binding.vm_id=q.vm_id and binding.native_session_id=q.native_session_id
              and binding.person_id=q.person_id and binding.organization_id=q.organization_id
              and binding.workspace_id=q.workspace_id and binding.employee_instance_id=q.employee_instance_id
              and binding.thread_id=q.thread_id and binding.parent_native_session_id is null)
          and (q.native_generation=f.generation or exists (
            with recursive lineage(generation, successor) as (
              select prior.generation,prior.superseded_by
              from allrice_d_entry_account_execution_fences prior
              where prior.person_id=f.person_id and prior.organization_id=f.organization_id
                and prior.vm_id=f.vm_id and prior.native_session_id=f.native_session_id
                and prior.execution_id=f.execution_id and prior.generation=q.native_generation
                and prior.recovery in ('needs-reconciliation','resume-native')
              union
              select prior.generation,prior.superseded_by
              from lineage
              join allrice_d_entry_account_execution_fences prior on prior.generation=lineage.successor
              where prior.person_id=f.person_id and prior.organization_id=f.organization_id
                and prior.vm_id=f.vm_id and prior.native_session_id=f.native_session_id
                and prior.execution_id=f.execution_id
                and prior.recovery in ('needs-reconciliation','resume-native')
            )
            select 1 from lineage where successor=f.generation
          ))
          and (
            (q.claim_generation=scope.generation and q.claim_instance_id=scope.instance_id
              and q.claim_epoch=scope.lease_epoch and (
                q.native_generation<>q.claim_generation
                or (scope.joined and q.native_instance_id=q.claim_instance_id and q.native_epoch=q.claim_epoch)))
            or (q.claim_generation<>scope.generation and f.recovery_generation=scope.generation
              and f.recovery='needs-reconciliation')
          )
        then 'confirmed-inactive'
        when q.state in ('reserved','dispatching','running','recovering') then 'active'
        when q.state='uncertain' and f.stage='effect-unknown'
          and q.claim_generation=scope.generation and not scope.joined
        then 'active'
        else 'unconfirmed'
      end as disposition
    from tasks q full join fences f on f.person_id=q.person_id
      and f.organization_id=q.organization_id and f.vm_id=q.vm_id
      and f.native_session_id=q.native_session_id and f.execution_id=q.id
      and f.generation=q.claim_generation`;
}

/** One set-based snapshot per wait probe and another before handing off. */
export async function readDEntryUpgradeBatch(
  tx: TransactionSql,
  running: readonly DEntryAccountVm[] | null,
) {
  const expected =
    running &&
    running.map((binding) => ({
      person_id: binding.personId,
      organization_id: binding.organizationId,
      vm_id: binding.vmId,
      instance_id: binding.instanceId,
      lease_epoch: binding.leaseEpoch,
    }));
  const scopes = expected
    ? tx`select expected.*, host.generation, host.job_id, false as joined,
          (host.phase is distinct from 'running') as unconfirmed
        from jsonb_to_recordset(${tx.json(expected)}) as expected(
          person_id uuid, organization_id uuid, vm_id uuid, instance_id uuid, lease_epoch bigint)
        left join allrice_d_entry_account_hosts host
          using (person_id,organization_id,vm_id,instance_id,lease_epoch)`
    : tx`select vm.person_id,vm.organization_id,vm.vm_id,vm.instance_id,vm.lease_epoch,
          host.generation,host.job_id,
          coalesce(host.phase='stopped' and host.stop_receipt is not null
            and vm.instance_id=host.instance_id and vm.lease_epoch=host.lease_epoch
            and vm.stopped_at is not null and vm.egress_receipt is null, false) as joined,
          false as unconfirmed
        from person_virtual_machines vm
        left join allrice_d_entry_account_hosts host using (person_id,organization_id,vm_id)
        where vm.phase in ('stopped','cold') and vm.lease_owner is null and vm.disk_retained`;
  const [sample] = await tx<
    {
      blocker: 'unconfirmed' | 'active' | null;
      hosts: DEntryAccountHostKey[];
    }[]
  >`
    with scopes as (${scopes}), results as (
      select item.disposition
      from scopes scope
      cross join lateral (
        select disposition from (${classifyUpgradeQueue(tx)}) tasks
        where tasks.disposition in ('unconfirmed','active')
        union all
        select 'unconfirmed' where scope.unconfirmed
        union all
        select case when ${running !== null} and writes.generation=scope.generation
            and writes.instance_id=scope.instance_id and writes.lease_epoch=scope.lease_epoch
            and writes.job_id=scope.job_id
          then 'active' else 'unconfirmed' end
        from allrice_d_entry_a2_write_operations writes
        where writes.person_id=scope.person_id and writes.organization_id=scope.organization_id
          and writes.vm_id=scope.vm_id and ${activeDEntryA2Write(tx, 'writes')}
        union all
        select case when ${running !== null}
            and o.origin#>>'{employee,session,instanceId}'=scope.instance_id::text
            and o.origin#>>'{employee,session,leaseEpoch}'=scope.lease_epoch::text
          then 'active' else 'unconfirmed' end
        ${dEntryHostToolOperationOrigins(tx, {
          organizationId: tx`scope.organization_id`,
          personId: tx`scope.person_id`,
          vmId: tx`scope.vm_id`,
        })}
      ) item
    )
    select (select case when ${running === null} then 'unconfirmed' else disposition end
      from results order by case disposition when 'unconfirmed' then 0 else 1 end limit 1) as blocker,
      case when ${running === null} then '[]'::jsonb else coalesce(
        (select jsonb_agg(jsonb_build_object(
          'personId',person_id,'organizationId',organization_id,'vmId',vm_id,
          'instanceId',instance_id,'leaseEpoch',lease_epoch,'generation',generation))
          from scopes where not unconfirmed), '[]'::jsonb) end as hosts`;
  return sample!;
}

export async function readDEntryUpgradeQueue(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  joinedHost = false,
) {
  const tasks = await readClassifiedUpgradeTasks(tx, host, joinedHost, false);
  const returns = await readDEntryTeamReturns(tx, host, undefined, {
    limit: 16,
  });
  return {
    tasks,
    pendingReturns: returns.map(({ runId, nativeSessionId, members }) => ({
      runId,
      nativeSessionId,
      members: members.map(({ id, requestId }) => ({ id, requestId })),
    })),
  };
}

export function readDEntryUpgradeQueueBlockers(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  joinedHost = false,
) {
  return readClassifiedUpgradeTasks(tx, host, joinedHost, true);
}

function readClassifiedUpgradeTasks(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  joinedHost: boolean,
  blockersOnly: boolean,
) {
  return tx<DEntryUpgradeQueueItem[]>`
    select classified.* from (
      select ${host.personId}::uuid as person_id, ${host.organizationId}::uuid as organization_id,
        ${host.vmId}::uuid as vm_id, ${host.instanceId}::uuid as instance_id,
        ${host.leaseEpoch}::bigint as lease_epoch, ${host.generation}::uuid as generation,
        ${joinedHost}::boolean as joined
    ) scope cross join lateral (${classifyUpgradeQueue(tx)}) classified
    ${blockersOnly ? tx`where disposition in ('active','unconfirmed')` : tx``}
    order by case disposition when 'unconfirmed' then 0 when 'active' then 1 else 2 end, "executionId", generation
    limit 50`;
}
