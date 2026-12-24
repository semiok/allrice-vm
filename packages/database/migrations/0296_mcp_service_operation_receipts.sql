-- A non-secret projection lets model and Web publishers recheck provider
-- scope after a token rotation without opening the credential envelope.
alter table allrice_user_mcp_connections
  add column feishu_tool_grants text[] not null default '{}';

-- The native call owns the only admission to an irreversible provider write.
-- Store unknown before dispatch so process death cannot authorize a replay.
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
  outcome text not null check (outcome in ('unknown','succeeded','rejected','user_checked')),
  provider_reference text check (length(provider_reference) between 1 and 256),
  created_at timestamptz not null default clock_timestamp(),
  settled_at timestamptz,
  acknowledged_at timestamptz,
  foreign key (organization_id, workspace_id, person_id, app_key)
    references allrice_user_mcp_connections(organization_id, workspace_id, person_id, app_key)
    on delete cascade,
  check ((outcome = 'unknown') = (settled_at is null)),
  check (acknowledged_at is null or outcome <> 'unknown')
);

create unique index allrice_user_mcp_receipts_unresolved
  on allrice_user_mcp_operation_receipts(organization_id, workspace_id, person_id, app_key)
  where acknowledged_at is null;
