-- MET-299: immutable SaaS ownership and persona snapshots for the account Host.
-- The native session, Agent and lifecycle remain owned by DSH.
create table allrice_d_entry_employee_presets (
  id text primary key,
  organization_id uuid not null,
  workspace_id uuid not null,
  person_id uuid not null,
  employee_instance_id uuid not null,
  employee_revision integer not null check (employee_revision > 0),
  employee_version_id uuid not null,
  instructions text not null check (length(instructions) > 0),
  check (id = 'allrice-employee-' || employee_instance_id::text
    || '-r' || employee_revision::text || '-' || employee_version_id::text),
  unique (id, organization_id, workspace_id, person_id, employee_instance_id)
);

-- The committed claim authorizes exactly one native create dispatch. An
-- unknown ACK does not grant a retry and cannot identify an unbound session.
create table allrice_d_entry_employee_root_claims (
  thread_id uuid primary key references allrice_chat_sessions(id) on delete cascade,
  operation_id uuid not null,
  vm_id uuid not null,
  native_workspace_id text not null check (length(native_workspace_id) between 1 and 256),
  preset_id text not null references allrice_d_entry_employee_presets(id)
);

create table allrice_d_entry_employee_sessions (
  vm_id uuid not null,
  native_session_id text not null check (length(native_session_id) between 1 and 256),
  organization_id uuid not null,
  workspace_id uuid not null,
  person_id uuid not null,
  employee_instance_id uuid not null,
  thread_id uuid not null references allrice_chat_sessions(id) on delete cascade,
  native_workspace_id text not null check (length(native_workspace_id) between 1 and 256),
  cwd text not null check (cwd = '/work/employees/' || employee_instance_id::text),
  preset_id text not null,
  parent_native_session_id text,
  check (parent_native_session_id is distinct from native_session_id),
  primary key (vm_id, native_session_id),
  unique (vm_id, native_session_id, thread_id, native_workspace_id, preset_id),
  foreign key (preset_id, organization_id, workspace_id, person_id, employee_instance_id)
    references allrice_d_entry_employee_presets(id, organization_id, workspace_id, person_id, employee_instance_id),
  foreign key (vm_id, parent_native_session_id, thread_id, native_workspace_id, preset_id)
    references allrice_d_entry_employee_sessions(vm_id, native_session_id, thread_id, native_workspace_id, preset_id)
);

create unique index allrice_d_entry_employee_sessions_one_root
  on allrice_d_entry_employee_sessions (thread_id)
  where parent_native_session_id is null;

create index allrice_d_entry_employee_sessions_thread
  on allrice_d_entry_employee_sessions (thread_id);

create function allrice_d_entry_employee_origin_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' then
    if new is distinct from old then
      raise exception 'D entry employee origin is immutable' using errcode='23514';
    end if;
  elsif not exists (
    select 1 from allrice_chat_sessions s
    where s.id=new.thread_id and s.organization_id=new.organization_id
      and s.workspace_id=new.workspace_id and s.owner_id=new.person_id
      and s.employee_instance_id=new.employee_instance_id
      and s.execution_generation='4.0' and s.visibility='private' and s.archived_at is null
    for share
  ) then
    raise exception 'D entry employee session scope mismatch' using errcode='23514';
  elsif new.parent_native_session_id is null and not exists (
    select 1 from allrice_d_entry_employee_root_claims c where c.thread_id=new.thread_id
      and c.vm_id=new.vm_id and c.native_workspace_id=new.native_workspace_id and c.preset_id=new.preset_id
  ) then
    raise exception 'D entry employee session requires its creation claim' using errcode='23514';
  end if;
  return new;
end $$;

create trigger allrice_d_entry_employee_preset_immutable
  before update on allrice_d_entry_employee_presets
  for each row execute function allrice_d_entry_employee_origin_guard();

create trigger allrice_d_entry_employee_root_claim_immutable
  before update on allrice_d_entry_employee_root_claims
  for each row execute function allrice_d_entry_employee_origin_guard();

create trigger allrice_d_entry_employee_session_immutable
  before insert or update on allrice_d_entry_employee_sessions
  for each row execute function allrice_d_entry_employee_origin_guard();
