-- PG-PR6 (PG-E01 / PG-E03): composite and partial indexes for high-frequency
-- 4.2 task queue, team-return, model-gateway, business run-origin, and
-- scheduled-turn receipt queries.

-- 1. #357 P2-1: read-only delegation link verification and team history list
-- ordered by position desc (with optional thread_id filter).
create index if not exists allrice_d_entry_task_queue_delegation_lead
  on allrice_d_entry_task_queue (
    person_id,
    organization_id,
    vm_id,
    (input->'delegation'->>'nativeSessionId'),
    position desc,
    thread_id
  )
  where source = 'delegation'
    and input->>'teamReturnToLead' is distinct from 'true';

-- 2. Team return member join, returned anti-join, and delegation dedup lookup.
-- Requiring (input->'delegation'->>'runId') is not null restricts eligibility to
-- queries that actually constrain delegation runId, so non-runId batch status
-- lookups (id = any($1::uuid[])) are never hijacked into scanning this index.
create index if not exists allrice_d_entry_task_queue_delegation_run
  on allrice_d_entry_task_queue (
    person_id,
    organization_id,
    (input->'delegation'->>'runId'),
    vm_id
  )
  where source = 'delegation'
    and (input->'delegation'->>'runId') is not null;

-- 3. Team return lead join probe on lead.id::text = member.input->'delegation'->>'runId'
-- so accounts with large completed prompt histories avoid scanning all prompt rows.
create index if not exists allrice_d_entry_task_queue_team_return_lead
  on allrice_d_entry_task_queue (
    person_id,
    organization_id,
    vm_id,
    (id::text)
  )
  where source = 'prompt'
    and state in ('succeeded', 'failed')
    and native_message_id is not null
    and input->>'teamReturnDismissed' is distinct from 'true';

-- 4. Queue dispatch claim (ordered by dispatch_position) and next-retry scan.
create index if not exists allrice_d_entry_task_queue_queued_dispatch
  on allrice_d_entry_task_queue (
    person_id,
    organization_id,
    vm_id,
    dispatch_position
  )
  where state = 'queued'
    and source <> 'goal';

-- 5. Reserve anti-join for same-session queued predecessor check (paired with
-- allrice_d_entry_task_queue_one_active_session via BitmapOr across tenants).
create index if not exists allrice_d_entry_task_queue_session_queued
  on allrice_d_entry_task_queue (
    vm_id,
    native_session_id,
    position
  )
  where state = 'queued';

-- 6. Schedule receipt dedup lookup by native_message_id.
create index if not exists allrice_d_entry_task_queue_native_message
  on allrice_d_entry_task_queue (
    person_id,
    organization_id,
    native_message_id
  )
  where native_message_id is not null;

-- 7. Model gateway unsettled-attempt lookup by execution runId.
create index if not exists allrice_model_gateway_calls_run
  on allrice_model_gateway_calls (
    person_id,
    organization_id,
    (binding->'execution'->>'runId')
  );

-- 8. Business run origins lookup by vmId / threadId / rootNativeSessionId
-- (matching d-entry-business-authority.ts -> jsonb predicate) with run_id
-- included for index-only join to allrice_runs.
create index if not exists allrice_d_entry_business_run_origins_vm
  on allrice_d_entry_business_run_origins (
    (origin->'employee'->'session'->>'vmId'),
    (origin->'employee'->'session'->>'threadId'),
    (origin->'employee'->'rootNativeSessionId')
  )
  include (run_id);

-- 9. PG-E03: partial GIN index for scheduled step.started receipt overlap (?|),
-- excluding NULL scheduledMessageIds so ordinary step.started rows incur zero GIN bloat.
create index if not exists allrice_run_events_scheduled_message_ids
  on allrice_run_events using gin ((payload->'scheduledMessageIds'))
  where event_type = 'step.started'
    and (payload->'scheduledMessageIds') is not null;
