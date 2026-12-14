-- Existing browser tasks remain the durable queue. Saved login cookies have
-- a separate owner scope and ciphertext envelope with no task or model access.
create index allrice_browser_active_tasks_by_run
  on allrice_managed_browser_tasks (run_id,created_at,id)
  where status in ('queued','running');
create index allrice_sidebar_browser_thread
  on allrice_browser_workspaces (organization_id,workspace_id,owner_id,session_id,created_at desc,id)
  where execution_context->>'kind'='d-entry-a5-browser-workspace';
create table allrice_sidebar_browser_logins (
  organization_id uuid not null,
  workspace_id uuid not null,
  owner_id uuid not null references allrice_users(id) on delete cascade,
  origin text not null check (length(origin) <= 512),
  envelope jsonb not null,
  last_used_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  primary key (organization_id,workspace_id,owner_id,origin),
  foreign key (organization_id,workspace_id) references allrice_workspaces(organization_id,id) on delete cascade
);
