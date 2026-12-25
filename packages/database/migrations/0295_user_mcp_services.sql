create table allrice_organization_oauth_apps (
  organization_id uuid not null references allrice_organizations(id) on delete cascade,
  provider text not null check (provider = 'feishu'),
  enabled boolean not null default false,
  app_id text check (btrim(app_id) <> ''),
  encrypted_app_secret jsonb check (jsonb_typeof(encrypted_app_secret) = 'object'),
  revision integer not null default 1 check (revision > 0),
  updated_by uuid references allrice_users(id) on delete set null,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (organization_id, provider)
);

create table allrice_user_mcp_connections (
  organization_id uuid not null,
  workspace_id uuid not null,
  person_id uuid not null references allrice_users(id) on delete cascade,
  app_key text not null check (app_key in ('feishu', 'notion', 'github', 'linear', 'gmail')),
  provider text not null check (provider in ('feishu', 'composio')),
  status text not null check (status in ('active', 'expired', 'revoked')),
  connection_generation integer not null default 0 check (connection_generation >= 0),
  credential_revision integer not null default 0 check (credential_revision >= 0),
  external_account_label text check (length(btrim(external_account_label)) between 1 and 256),
  composio_connected_account_id text check (composio_connected_account_id <> ''),
  composio_cleanup_account_ids text[] not null default '{}',
  oauth_app_id text check (oauth_app_id <> ''),
  oauth_app_revision integer check (oauth_app_revision >= 0),
  encrypted_credentials jsonb check (jsonb_typeof(encrypted_credentials) = 'object'),
  refresh_lease_id uuid,
  refresh_lease_until timestamptz,
  refresh_unconfirmed boolean not null default false,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (organization_id, workspace_id, person_id, app_key),
  foreign key (organization_id, workspace_id)
    references allrice_workspaces(organization_id, id) on delete cascade,
  check ((app_key = 'feishu') = (provider = 'feishu')),
  check ((oauth_app_id is null) = (oauth_app_revision is null)),
  check ((refresh_lease_id is null) = (refresh_lease_until is null)),
  check (refresh_lease_id is null or refresh_unconfirmed),
  check (not refresh_unconfirmed or (provider = 'feishu' and status <> 'revoked')),
  check (provider = 'feishu' or encrypted_credentials is null),
  check (provider = 'composio' or
    (composio_connected_account_id is null and cardinality(composio_cleanup_account_ids) = 0)),
  check (composio_connected_account_id is null or
    not (composio_connected_account_id = any(composio_cleanup_account_ids))),
  check (
    (status = 'revoked' and external_account_label is null and encrypted_credentials is null
      and composio_connected_account_id is null)
    or (status in ('active', 'expired') and connection_generation > 0
      and credential_revision > 0 and external_account_label is not null and oauth_app_id is not null
      and ((provider = 'feishu' and encrypted_credentials is not null)
        or (provider = 'composio' and composio_connected_account_id is not null)))
  )
);

create index allrice_user_mcp_connections_person
  on allrice_user_mcp_connections(person_id);

create table allrice_user_mcp_oauth_attempts (
  state_hash text primary key check (state_hash ~ '^[a-f0-9]{64}$'),
  organization_id uuid not null,
  workspace_id uuid not null,
  person_id uuid not null,
  login_session_id uuid not null references allrice_sessions(id) on delete cascade,
  app_key text not null,
  target_connection_generation integer not null check (target_connection_generation > 0),
  oauth_app_id text not null check (oauth_app_id <> ''),
  oauth_app_revision integer not null check (oauth_app_revision >= 0),
  redirect_origin text not null check (redirect_origin <> ''),
  callback_origin text not null check (callback_origin <> ''),
  encrypted_code_verifier jsonb check (jsonb_typeof(encrypted_code_verifier) = 'object'),
  composio_connected_account_id text check (composio_connected_account_id <> ''),
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  claim_id uuid,
  terminal_status text check (terminal_status in ('cancelled', 'failed')),
  hosted_cleanup_confirmed boolean not null default false,
  unique (organization_id, workspace_id, person_id, app_key),
  foreign key (organization_id, workspace_id, person_id, app_key)
    references allrice_user_mcp_connections(organization_id, workspace_id, person_id, app_key)
    on delete cascade,
  check (expires_at > created_at),
  check (terminal_status is null or claim_id is not null),
  check (not hosted_cleanup_confirmed or (terminal_status is not null and composio_connected_account_id is not null)),
  check ((app_key = 'feishu') = (encrypted_code_verifier is not null)),
  check (app_key <> 'feishu' or composio_connected_account_id is null)
);

create index allrice_user_mcp_attempts_login
  on allrice_user_mcp_oauth_attempts(login_session_id);

create table allrice_user_mcp_employee_exclusions (
  organization_id uuid not null,
  workspace_id uuid not null,
  person_id uuid not null,
  app_key text not null,
  employee_instance_id uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (organization_id, workspace_id, person_id, app_key, employee_instance_id),
  foreign key (organization_id, workspace_id, person_id, app_key)
    references allrice_user_mcp_connections(organization_id, workspace_id, person_id, app_key)
    on delete cascade,
  foreign key (organization_id, workspace_id, person_id, employee_instance_id)
    references allrice_employee_instances(organization_id, workspace_id, owner_id, id)
    on delete cascade
);

create index allrice_user_mcp_exclusions_employee
  on allrice_user_mcp_employee_exclusions
    (organization_id, workspace_id, person_id, employee_instance_id);
