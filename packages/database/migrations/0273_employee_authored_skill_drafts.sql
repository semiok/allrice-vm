-- A private pending draft is created by a witnessed native call. Only the
-- cookie-authorized personal Skill writer may turn it into an installation.
alter table allrice_personal_skill_versions add column card jsonb
  check (card is null or jsonb_typeof(card) = 'object');

create table allrice_employee_authored_skill_drafts (
  id uuid primary key,
  organization_id uuid not null,
  workspace_id uuid not null,
  owner_id uuid not null,
  employee_instance_id uuid not null,
  employee_version_id uuid not null,
  employee_revision integer not null check (employee_revision > 0),
  thread_id uuid not null references allrice_chat_sessions(id) on delete cascade,
  login_session_id uuid not null references allrice_sessions(id) on delete cascade,
  run_id uuid not null references allrice_runs(id) on delete cascade,
  witness_id uuid not null references allrice_run_events(id) on delete cascade,
  native_call_id text not null check (char_length(native_call_id) between 1 and 256),
  archive bytea check (octet_length(archive) between 1 and 8000000),
  digest text not null check (digest ~ '^sha256:[0-9a-f]{64}$'),
  preview jsonb not null check (jsonb_typeof(preview) = 'object'),
  expires_at timestamptz not null default clock_timestamp() + interval '24 hours',
  unique (run_id, native_call_id),
  unique (witness_id),
  foreign key (organization_id, workspace_id, owner_id, employee_instance_id)
    references allrice_employee_instances(organization_id,workspace_id,owner_id,id)
    on delete cascade
);

create index allrice_employee_authored_skill_drafts_owner
  on allrice_employee_authored_skill_drafts(organization_id,owner_id,expires_at)
  where archive is not null;
