-- A5 reuses native Run events for the immutable call claim. A physical
-- operation still uses the existing runtime ledger and backend receipts.
alter table allrice_run_events
  add constraint allrice_run_events_call_scope_key
    unique (organization_id, workspace_id, run_id, id),
  add constraint allrice_run_events_a5_call_key_check
    check (
      (event_type = 'harness.native'
        and payload->>'source' = 'dsh-native-tool-operation-v1'
        and payload->>'kind' = 'claim') is not true
      or coalesce(
        payload->>'callKey' ~ '^sha256:[a-f0-9]{64}$'
        and payload->>'operationId' ~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$',
        false
      )
    );

create unique index allrice_run_events_a5_call_once
  on allrice_run_events (run_id, (payload->>'callKey'))
  where event_type = 'harness.native'
    and payload->>'source' = 'dsh-native-tool-operation-v1'
    and payload->>'kind' = 'claim';

create index allrice_runtime_operations_a5_run
  on allrice_runtime_operations (organization_id, workspace_id, run_id)
  where snapshot#>>'{binding,policy,source}' = 'd-entry-a5';

create unique index allrice_runtime_operations_a5_call_once
  on allrice_runtime_operations ((initial_snapshot#>>'{binding,policy,snapshotId}'))
  where initial_snapshot#>>'{binding,policy,source}' = 'd-entry-a5';

create function allrice_a5_tool_call_immutable()
returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    if old.event_type = 'harness.native'
      and old.payload->>'source' = 'dsh-native-tool-operation-v1'
      and old.payload->>'kind' = 'claim'
      and exists (
        select 1 from allrice_runtime_operations operation
        where operation.initial_snapshot#>>'{binding,policy,source}' = 'd-entry-a5'
          and operation.initial_snapshot#>>'{binding,policy,snapshotId}' = old.id::text
      )
    then
      raise exception 'A5 native tool claim is referenced by an operation' using errcode = '23503';
    end if;
    if old.event_type = 'harness.native'
      and old.payload->>'source' = 'dsh-native-tool-operation-v1'
      and old.payload->>'kind' = 'witness'
      and exists (
        select 1 from allrice_run_events claim where claim.run_id = old.run_id
          and claim.event_type = 'harness.native'
          and claim.payload->>'source' = 'dsh-native-tool-operation-v1'
          and claim.payload->>'kind' = 'claim'
          and claim.payload->>'witnessId' = old.id::text
      )
    then
      raise exception 'A5 native tool witness is referenced by a claim' using errcode = '23503';
    end if;
    return old;
  end if;
  if (old.event_type = 'harness.native'
      and old.payload->>'source' = 'dsh-native-tool-operation-v1'
      and old.payload->>'kind' in ('claim', 'witness'))
    or (new.event_type = 'harness.native'
      and new.payload->>'source' = 'dsh-native-tool-operation-v1'
      and new.payload->>'kind' in ('claim', 'witness'))
  then
    raise exception 'A5 native tool claims are insert-only';
  end if;
  return new;
end;
$$;

create trigger allrice_a5_tool_call_immutable
  before update or delete on allrice_run_events for each row
  execute function allrice_a5_tool_call_immutable();

alter table allrice_cloud_execution_inputs
  add column a5_call_id uuid,
  alter column job_id drop not null,
  alter column job_lease_token drop not null,
  add constraint allrice_cloud_inputs_a5_call_fk
    foreign key (organization_id, workspace_id, run_id, a5_call_id)
    references allrice_run_events (organization_id, workspace_id, run_id, id),
  add constraint allrice_cloud_inputs_a5_call_key unique (a5_call_id),
  add constraint allrice_cloud_inputs_one_source check (
    (a5_call_id is null and job_id is not null and job_lease_token is not null)
    or (a5_call_id is not null and job_id is null and job_lease_token is null)
  );

alter table allrice_managed_browser_tasks
  add column a5_call_id uuid,
  alter column job_id drop not null,
  alter column job_attempt drop not null,
  add constraint allrice_browser_tasks_a5_call_fk
    foreign key (organization_id, workspace_id, run_id, a5_call_id)
    references allrice_run_events (organization_id, workspace_id, run_id, id),
  add constraint allrice_browser_tasks_a5_call_key unique (a5_call_id),
  add constraint allrice_browser_tasks_one_source check (
    (a5_call_id is null and job_id is not null and job_attempt is not null)
    or (a5_call_id is not null and job_id is null and job_attempt is null)
  );

alter table allrice_browser_workspaces
  add column a5_call_id uuid,
  alter column job_id drop not null,
  alter column job_attempt drop not null,
  alter column job_lease_token drop not null,
  add constraint allrice_browser_workspaces_a5_call_fk
    foreign key (organization_id, workspace_id, run_id, a5_call_id)
    references allrice_run_events (organization_id, workspace_id, run_id, id),
  add constraint allrice_browser_workspaces_a5_call_key unique (a5_call_id),
  add constraint allrice_browser_workspaces_one_source check (
    (a5_call_id is null and job_id is not null
      and job_attempt is not null and job_lease_token is not null)
    or (a5_call_id is not null and job_id is null
      and job_attempt is null and job_lease_token is null)
  );

alter table allrice_task_resource_waits
  add column a5_call_id uuid,
  alter column job_id drop not null,
  alter column lease_token drop not null,
  add constraint allrice_resource_waits_a5_call_fk
    foreign key (organization_id, workspace_id, run_id, a5_call_id)
    references allrice_run_events (organization_id, workspace_id, run_id, id),
  add constraint allrice_resource_waits_a5_call_key unique (a5_call_id),
  add constraint allrice_resource_waits_one_source check (
    (a5_call_id is null and job_id is not null and lease_token is not null)
    or (a5_call_id is not null and job_id is null and lease_token is null)
  );

alter table allrice_static_browser_verifications
  add column a5_call_id uuid,
  alter column job_id drop not null,
  alter column job_attempt drop not null,
  alter column job_lease_token drop not null,
  add constraint allrice_static_browser_a5_call_fk
    foreign key (organization_id, workspace_id, run_id, a5_call_id)
    references allrice_run_events (organization_id, workspace_id, run_id, id),
  add constraint allrice_static_browser_a5_call_key unique (a5_call_id),
  add constraint allrice_static_browser_one_source check (
    (a5_call_id is null and job_id is not null
      and job_attempt is not null and job_lease_token is not null)
    or (a5_call_id is not null and job_id is null
      and job_attempt is null and job_lease_token is null)
  );

create function allrice_require_a5_tool_operation_source()
returns trigger language plpgsql as $$
declare
  owner uuid := (to_jsonb(new)->>'owner_id')::uuid;
  operation uuid := (to_jsonb(new)->>'operation_id')::uuid;
begin
  if tg_op = 'UPDATE' and (old.a5_call_id is not null or new.a5_call_id is not null) then
    if row(old.organization_id, old.workspace_id, old.run_id, old.a5_call_id)
      is distinct from row(new.organization_id, new.workspace_id, new.run_id, new.a5_call_id)
      or to_jsonb(old)->>'owner_id' is distinct from to_jsonb(new)->>'owner_id'
      or to_jsonb(old)->>'operation_id' is distinct from to_jsonb(new)->>'operation_id'
    then
      raise exception 'A5 native tool operation source is immutable';
    end if;
    return new;
  end if;
  if new.a5_call_id is null then
    return new;
  end if;
  -- Serialize initial physical registration with Run terminal publication.
  -- Updates to existing resources can still report cleanup after the Run ends.
  perform run.id from allrice_run_events receipt
  join allrice_runs run on run.id = receipt.run_id
  join allrice_d_entry_business_run_origins origin on origin.run_id = receipt.run_id
  where receipt.id = new.a5_call_id
    and receipt.organization_id = new.organization_id
    and receipt.workspace_id = new.workspace_id and receipt.run_id = new.run_id
    and (owner is null or run.owner_id = owner)
    and (operation is null or receipt.payload->>'operationId' = operation::text)
    and run.execution_spec->>'generation' = '4.0' and run.state = 'running'
    and receipt.event_type = 'harness.native'
    and receipt.payload->>'source' = 'dsh-native-tool-operation-v1'
    and receipt.payload->>'kind' = 'claim'
  for no key update of run;
  if not found then
    raise exception 'A5 native tool operation claim is missing or Run has ended' using errcode = '23503';
  end if;
  if tg_table_name in ('allrice_cloud_execution_inputs', 'allrice_task_resource_waits')
    and operation is null
  then
    raise exception 'A5 physical input requires an operation ID' using errcode = '23503';
  end if;
  return new;
end;
$$;

create trigger allrice_cloud_inputs_require_a5_source
  before insert or update of organization_id, workspace_id, run_id, a5_call_id, owner_id
  on allrice_cloud_execution_inputs for each row
  execute function allrice_require_a5_tool_operation_source();

create trigger allrice_browser_tasks_require_a5_source
  before insert or update of organization_id, workspace_id, run_id, a5_call_id
  on allrice_managed_browser_tasks for each row
  execute function allrice_require_a5_tool_operation_source();

create trigger allrice_browser_workspaces_require_a5_source
  before insert or update of organization_id, workspace_id, run_id, a5_call_id, owner_id
  on allrice_browser_workspaces for each row
  execute function allrice_require_a5_tool_operation_source();

create trigger allrice_resource_waits_require_a5_source
  before insert or update of organization_id, workspace_id, run_id, a5_call_id, operation_id
  on allrice_task_resource_waits for each row
  execute function allrice_require_a5_tool_operation_source();

create trigger allrice_static_browser_require_a5_source
  before insert or update of organization_id, workspace_id, run_id, a5_call_id, owner_id
  on allrice_static_browser_verifications for each row
  execute function allrice_require_a5_tool_operation_source();
