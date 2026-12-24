-- A non-secret projection lets model and Web publishers recheck provider
-- scope after a token rotation without opening the credential envelope.
alter table allrice_user_mcp_connections
  add column feishu_tool_grants text[] not null default '{}';

-- The native call owns the only admission to an irreversible provider write.
-- Reserve before dispatch so process death cannot authorize a replay.
create table allrice_user_mcp_operation_receipts (
  id uuid primary key,
  organization_id uuid not null,
  workspace_id uuid not null,
  person_id uuid not null,
  app_key text not null,
  employee_instance_id uuid not null,
  native_session_id text not null,
  task_id uuid not null,
  tool text not null,
  connection_generation integer not null check (connection_generation > 0),
  arguments_digest text not null check (arguments_digest ~ '^[0-9a-f]{64}$'),
  outcome text not null check (outcome in ('dispatching','unknown','succeeded','rejected','user_checked')),
  provider_reference text check (length(provider_reference) between 1 and 256),
  created_at timestamptz not null default clock_timestamp(),
  settled_at timestamptz,
  acknowledged_at timestamptz,
  foreign key (organization_id, workspace_id, person_id, app_key)
    references allrice_user_mcp_connections(organization_id, workspace_id, person_id, app_key)
    on delete cascade,
  check ((outcome in ('dispatching','unknown')) = (settled_at is null)),
  check (acknowledged_at is null or outcome in ('succeeded','rejected','user_checked'))
);

create index allrice_user_mcp_receipts_unresolved
  on allrice_user_mcp_operation_receipts(organization_id, workspace_id, person_id, app_key, created_at)
  where outcome in ('dispatching','unknown');

create index allrice_user_mcp_receipts_task_pending
  on allrice_user_mcp_operation_receipts(organization_id, workspace_id, task_id)
  where outcome in ('dispatching','unknown');

-- After commit, stop requests whose connection, app or employee grant changed.
-- The database check at each dispatch stage remains authoritative.
create function allrice_notify_mcp_runtime_grant() returns trigger
  language plpgsql as $$
declare
  event jsonb;
begin
  if tg_table_name = 'allrice_user_mcp_connections' then
    if old.status = new.status and old.connection_generation = new.connection_generation
       and old.feishu_tool_grants = new.feishu_tool_grants then
      return null;
    end if;
    event := jsonb_build_object('organizationId', new.organization_id,
      'workspaceId', new.workspace_id, 'personId', new.person_id, 'appKey', new.app_key);
  elsif tg_table_name = 'allrice_user_mcp_employee_exclusions' then
    event := jsonb_build_object('organizationId', new.organization_id,
      'workspaceId', new.workspace_id, 'personId', new.person_id, 'appKey', new.app_key,
      'employeeInstanceId', new.employee_instance_id);
  elsif tg_op = 'DELETE' then
    event := jsonb_build_object('organizationId', old.organization_id, 'appKey', 'feishu');
  else
    event := jsonb_build_object('organizationId', new.organization_id, 'appKey', 'feishu');
  end if;
  perform pg_notify('allrice_mcp_runtime_grant', event::text);
  return null;
end;
$$;

create trigger mcp_runtime_connection_grant
  after update of status, connection_generation, feishu_tool_grants on allrice_user_mcp_connections
  for each row execute function allrice_notify_mcp_runtime_grant();

create trigger mcp_runtime_employee_grant
  after insert on allrice_user_mcp_employee_exclusions
  for each row execute function allrice_notify_mcp_runtime_grant();

create trigger mcp_runtime_feishu_grant
  after insert or update or delete on allrice_organization_oauth_apps
  for each row execute function allrice_notify_mcp_runtime_grant();
