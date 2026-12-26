import { sidebarBrowserEnabled } from '@allrice/contracts';
import type { Fragment, ISql } from 'postgres';
import type { DEntryToolOperationClaim } from './d-entry-tool-operation-claim.ts';
import { activeDEntryBrowserOpeningSkill } from './employees/development-cloud-grants.ts';

type Key = string | Fragment;
type Scope = {
  organizationId: Key;
  workspaceId: Key;
  runId?: Key;
  browserId?: Key;
  operationId?: Key;
  claim?: Pick<
    DEntryToolOperationClaim,
    'session' | 'loginSessionId' | 'generation' | 'instanceId' | 'leaseEpoch'
  >;
  workerId?: string;
};

/** Called under the caller's existing locks. In particular, a current Run
 * must never acquire an older Run's runtime root after locking its own. */
export function dEntryBrowserContinuations(
  sql: ISql,
  scope: Scope,
  purpose: 'success' | 'live',
) {
  const settle = purpose === 'success';
  const claim = scope.claim;
  const enabled = sidebarBrowserEnabled();
  if (!enabled)
    return sql`select null::uuid as id,null::uuid as operation_id,null::uuid as task_id,
      null::uuid as profile_id,null::int as control_fence,null::text as state where false`;
  // Keep planning bounded on the frame path by joining identity and Host
  // facts only for opening rows selected by the browser or Run key.
  return sql`
    with opening_browser as materialized (
      select bw.id,bw.task_id,bw.profile_id,bw.control_fence,bw.state,bw.a5_call_id,
        bw.organization_id,bw.workspace_id,bw.run_id,bw.owner_id,bw.session_id,
        bw.grant_id,bw.grant_version,bw.profile,
        task.target_id,task.started_at,op.id as operation_id,opening.payload as claim,
        input.binding,run.state as run_state,run.completed_at as run_completed_at
      from allrice_browser_workspaces bw
      join allrice_managed_browser_tasks task on task.id=bw.task_id and task.a5_call_id=bw.a5_call_id
        and task.run_id=bw.run_id and task.organization_id=bw.organization_id
        and task.workspace_id=bw.workspace_id and task.job_id is null
        and task.status='running' and task.started_at is not null and task.cancel_requested_at is null
      join allrice_run_events opening on opening.id=bw.a5_call_id and opening.run_id=bw.run_id
        and opening.organization_id=bw.organization_id and opening.workspace_id=bw.workspace_id
        and opening.event_type='harness.native'
        and opening.payload @> '{"source":"dsh-native-tool-operation-v1","kind":"claim","tool":"browser.workspace"}'::jsonb
        and opening.payload->>'teamReturn' is null
      join allrice_runs run on run.id=bw.run_id and run.owner_id=bw.owner_id
        and run.organization_id=bw.organization_id and run.workspace_id=bw.workspace_id
        and run.visibility='private' and run.execution_spec->>'generation'='4.0'
        and (run.state='succeeded' or (${settle} and run.state='running'))
      join allrice_runtime_operations op on op.id=(bw.execution_context->>'operationId')::uuid
        and op.id=(opening.payload->>'operationId')::uuid and op.target_id=task.target_id
        and op.run_id=bw.run_id and op.root_run_id=bw.run_id and op.lease_owner=bw.worker_id
        and op.organization_id=bw.organization_id and op.workspace_id=bw.workspace_id
        and op.snapshot->>'status'='running' and op.snapshot->>'cancelRequestId' is null
        and op.lease_expires_at>clock_timestamp()
      join allrice_runtime_roots root on root.root_run_id=op.root_run_id
        and root.organization_id=bw.organization_id and root.workspace_id=bw.workspace_id
        and root.cancel_request_id is null and root.deadline_at>clock_timestamp()
      join allrice_browser_operation_inputs input on input.operation_id=op.id and input.browser_workspace_id=bw.id
        and input.binding=op.snapshot->'binding' and input.result_observation_id is not null
        and input.result is null and input.receipt is null
        and op.lease_token_hash=encode(sha256(convert_to(input.lease_token,'UTF8')),'hex')
      where bw.organization_id=${scope.organizationId} and bw.workspace_id=${scope.workspaceId}
        ${scope.runId ? sql`and bw.run_id=${scope.runId}` : sql``}
        ${scope.browserId ? sql`and bw.id=${scope.browserId}` : sql``}
        ${scope.operationId ? sql`and op.id=${scope.operationId}` : sql``}
        ${scope.workerId ? sql`and bw.worker_id=${scope.workerId}` : sql``}
        ${
          claim
            ? sql`and bw.owner_id=${claim.session.personId} and bw.session_id=${claim.session.threadId}
              and opening.payload->'session'=${sql.json(claim.session)}`
            : sql``
        }
        and bw.job_id is null and bw.transport='cloud' and bw.stopped_at is null
        and bw.execution_context @> '{"kind":"d-entry-a5-browser-workspace","arguments":{"command":"open"}}'::jsonb
        and bw.expires_at>clock_timestamp() and (opening.payload->>'expiresAt')::timestamptz>clock_timestamp()
        and input.binding#>>'{policy,source}'='d-entry-a5'
        and input.binding#>>'{policy,snapshotId}'=opening.id::text
        and input.binding#>>'{requestedBy,id}'=bw.owner_id::text and input.binding#>>'{requestedBy,type}'='user'
        and input.binding->>'action'='cloud.browser.act'
        and input.binding->'task'=root.task and input.binding#>>'{task,chatSessionId}'=bw.session_id::text
        and input.binding#>>'{execution,grantId}'=bw.grant_id::text
        and input.binding#>>'{execution,grantVersion}'=bw.grant_version::text
        and input.binding#>>'{execution,scopeDigest}'='sha256:' || encode(sha256(convert_to((
          select '{' || string_agg(to_jsonb(field.key)::text || ':' ||
            case when field.key='origins' then (
              select '[' || coalesce(string_agg(origin.value::text,',' order by origin.ordinal), '') || ']'
              from jsonb_array_elements(field.value) with ordinality origin(value,ordinal)
            ) else field.value::text end,',' order by field.key collate "C") || '}'
          from jsonb_each(bw.profile) field
        ),'UTF8')),'hex')
        and input.binding#>>'{execution,workCopy,id}'=bw.profile_id::text
        and input.payload @> '{"actor":"agent","fence":1,"action":{"type":"navigate"}}'::jsonb
        and input.payload->>'workspaceId'=bw.id::text and input.payload->>'profileId'=bw.profile_id::text
        and input.payload#>>'{action,url}'=bw.execution_context#>>'{arguments,url}'
        and task.tool_call_id=opening.payload->>'callId'
        and not exists (select 1 from allrice_cloud_execution_attempts cloud
          where cloud.operation_id=op.id and cloud.cleanup_confirmed_at is null)
        and (
          (bw.state in ('agent','human') and bw.state=bw.desired_control and bw.acknowledged_fence=bw.control_fence)
          or (not ${settle} and bw.acknowledged_fence<bw.control_fence and (
            (bw.state='takeover_pending' and bw.desired_control='human')
            or (bw.state='resume_pending' and bw.desired_control='agent')
            or (bw.state='paused' and bw.desired_control='paused')
          ))
        )
    ), authorized_browser as materialized (
      select bw.*,session.vm_id,session.native_session_id,session.employee_instance_id,
        preset.employee_version_id,login.id as login_id
      from opening_browser bw
      join allrice_browser_control_grants grant_row on grant_row.id=bw.grant_id
        and grant_row.organization_id=bw.organization_id and grant_row.workspace_id=bw.workspace_id
        and grant_row.owner_id=bw.owner_id and grant_row.target_id=bw.target_id
        and grant_row.enabled and grant_row.revoked_at is null and grant_row.transport='cloud'
        and grant_row.version=bw.grant_version and grant_row.profile=bw.profile
      join allrice_execution_targets target on target.id=bw.target_id
        and target.organization_id=bw.organization_id and target.workspace_id=bw.workspace_id
        and target.kind='cloud_sandbox' and target.state='online' and target.capabilities ? 'browser.navigate'
        and (target.metadata->>'healthManaged' is distinct from 'true'
          or target.last_heartbeat_at between clock_timestamp()-interval '120 seconds' and clock_timestamp())
      join allrice_sessions login on login.id=(bw.claim->>'loginSessionId')::uuid
        and login.user_id=bw.owner_id and login.revoked_at is null and login.expires_at>clock_timestamp()
      join allrice_d_entry_employee_sessions session on session.thread_id=bw.session_id
        and session.organization_id=bw.organization_id and session.workspace_id=bw.workspace_id
        and session.person_id=bw.owner_id and session.parent_native_session_id is null
        and session.vm_id=(bw.claim#>>'{session,vmId}')::uuid
        and session.native_session_id=bw.claim#>>'{session,nativeSessionId}'
        and session.native_workspace_id=bw.claim#>>'{session,nativeWorkspaceId}'
        and session.employee_instance_id=(bw.claim#>>'{session,employeeInstanceId}')::uuid
        and session.preset_id=bw.claim#>>'{session,preset,agentPreset}'
      join allrice_chat_sessions chat on chat.id=session.thread_id and chat.owner_id=bw.owner_id
        and chat.organization_id=bw.organization_id and chat.workspace_id=bw.workspace_id
        and chat.employee_instance_id=session.employee_instance_id and chat.archived_at is null
        and chat.execution_generation='4.0' and chat.visibility='private'
      join allrice_d_entry_employee_presets preset on preset.id=session.preset_id
        and preset.employee_version_id=(bw.claim#>>'{session,preset,employeeVersionId}')::uuid
        and preset.employee_revision=(bw.claim#>>'{session,preset,employeeRevision}')::int
        where bw.profile->>'network' is distinct from 'local_sites'
        and bw.started_at+target.timeout_seconds*interval '1 second'>clock_timestamp()
        and bw.binding#>>'{task,frozenConfiguration,employeeVersionId}'=preset.employee_version_id::text
        and bw.binding#>>'{execution,targetId}'=target.id::text
    ), hosted_browser as materialized (
      select bw.*,host.instance_id,host.generation,host.lease_epoch,
        step.payload->'contributingRequestIds' as request_ids
      from authorized_browser bw
      join person_virtual_machines vm on vm.person_id=bw.owner_id and vm.organization_id=bw.organization_id
        and vm.vm_id=bw.vm_id and vm.instance_id=(bw.claim->>'instanceId')::uuid
        and vm.lease_epoch=(bw.claim->>'leaseEpoch')::bigint and vm.phase='running'
        and vm.disk_retained and vm.lease_owner is null
      join allrice_d_entry_account_hosts host on host.person_id=bw.owner_id
        and host.organization_id=bw.organization_id and host.vm_id=vm.vm_id
        and host.instance_id=vm.instance_id and host.lease_epoch=vm.lease_epoch
        and host.generation=(bw.claim->>'generation')::uuid and host.phase='running' and host.job_id is not null
      join allrice_d_entry_business_run_origins origin on origin.run_id=bw.run_id
        and origin.origin#>'{employee,session}'=bw.claim->'session'
        and origin.origin#>>'{employee,rootNativeSessionId}'=bw.claim#>>'{session,nativeSessionId}'
        and origin.origin#>>'{source,kind}'='human'
        and origin.origin#>>'{source,loginSessionId}'=bw.claim->>'loginSessionId'
      join allrice_run_events step on step.id=(bw.claim->>'executionId')::uuid and step.run_id=bw.run_id
        and step.event_type='step.started' and step.payload @> '{"source":"dsh-native-attempt","kind":"assistant"}'::jsonb
        and step.payload->>'sessionId'=bw.native_session_id
        and step.payload->>'attemptId'=bw.claim->>'attemptId'
        and step.payload->>'turn'=bw.claim->>'turn'
        and step.payload->>'cursor'=bw.claim->>'cursor'
        and step.payload->>'vmInstanceId'=host.instance_id::text and step.payload->>'leaseEpoch'=host.lease_epoch::text
        where bw.binding#>>'{attempt,generation}'=host.lease_epoch::text
        ${
          claim
            ? sql`and bw.login_id=${claim.loginSessionId} and host.generation=${claim.generation}
          and host.lease_epoch=${claim.leaseEpoch} and host.instance_id=${claim.instanceId}`
            : sql``
        }
    )
    select bw.id,bw.operation_id,bw.task_id,bw.profile_id,bw.control_fence,bw.state
    from hosted_browser bw
    join allrice_d_entry_task_queue queue on queue.id=(bw.claim->>'taskId')::uuid
      and queue.person_id=bw.owner_id and queue.organization_id=bw.organization_id
      and queue.workspace_id=bw.workspace_id and queue.employee_instance_id=bw.employee_instance_id
      and queue.thread_id=bw.session_id and queue.native_session_id=bw.native_session_id
      and queue.vm_id=bw.vm_id and queue.login_session_id=bw.login_id and queue.source='prompt'
      and queue.native_generation=bw.generation and queue.native_instance_id=bw.instance_id
      and queue.native_epoch=bw.lease_epoch and queue.native_receipt_id is not null
      and bw.request_ids ? queue.request_id
    join allrice_d_entry_account_execution_fences fence on fence.execution_id=queue.id
      and fence.person_id=bw.owner_id and fence.organization_id=bw.organization_id
      and fence.generation=bw.generation and fence.vm_id=bw.vm_id and fence.superseded_by is null
      and fence.native_session_id=bw.native_session_id and fence.message_id=queue.native_message_id
      and fence.cursor=queue.native_cursor
    where (
        (queue.state='running' and fence.stage in ('accepted','streaming')
          and queue.claim_id=(bw.claim->>'taskClaimId')::uuid and queue.claim_generation=bw.generation
          and queue.claim_instance_id=bw.instance_id and queue.claim_epoch=bw.lease_epoch)
        or (bw.run_state='succeeded' and queue.state='succeeded' and fence.stage='finished'
          and queue.native_attempt_id=(bw.claim->>'taskClaimId')::uuid
          and queue.claim_id is null and queue.claim_generation is null
          and queue.claim_instance_id is null and queue.claim_epoch is null)
      )
      and (
        (${settle} and bw.run_state='running')
        or (bw.run_state='succeeded' and bw.run_completed_at is not null and exists (
          select 1 from allrice_run_events terminal
          where terminal.run_id=bw.run_id and terminal.organization_id=bw.organization_id
            and terminal.workspace_id=bw.workspace_id and terminal.event_type='run.succeeded'
            and terminal.payload @> '{"source":"dsh-native-turn-end","reason":"completed"}'::jsonb
            and terminal.payload->>'sessionId'=bw.native_session_id
            and terminal.payload->>'turn'=bw.claim->>'turn'
            and (queue.state='running' or terminal.payload->'turn'=queue.input->'nativeTerminalTurn')
        ))
      )
      and exists (select 1 from allrice_settings cutover
        where cutover.scope_type='system' and cutover.key='d_entry_account_cutover'
          and cutover.value->>'state'='new-open')
      and ${activeDEntryBrowserOpeningSkill(sql, {
        organizationId: sql`bw.organization_id`,
        workspaceId: sql`bw.workspace_id`,
        ownerId: sql`bw.owner_id`,
        employeeInstanceId: sql`bw.employee_instance_id`,
        employeeVersionId: sql`bw.employee_version_id`,
        pins: sql`bw.claim->'skillPins'`,
      })}
      ${
        settle
          ? sql`
        and not exists (
          select 1 from allrice_browser_operation_inputs pending
          left join allrice_runtime_operations action on action.id=pending.operation_id
          where pending.browser_workspace_id=bw.id and pending.operation_id<>bw.operation_id
            and (action.id is null
              or action.snapshot->>'status' not in ('succeeded','failed','canceled','partial')
              or (action.snapshot->>'status'='succeeded' and (pending.result is null or pending.receipt is null))
              or (pending.receipt is null and exists (
                select 1 from allrice_runtime_operation_events started
                where started.operation_id=action.id and started.payload#>>'{signal,type}'='operation.started'
              )))
        )
        and not exists (select 1 from allrice_task_resource_waits wait
          where wait.a5_call_id=bw.a5_call_id and wait.state in ('waiting','executing','unknown'))
        and not exists (select 1 from allrice_static_browser_verifications verify
          where verify.a5_call_id=bw.a5_call_id and verify.state in ('admitted','running','unknown'))
      `
          : sql``
      }
  `;
}
