-- A5: immutable SaaS attribution for an existing native Run. Execution
-- lifecycle, delivery attempts and model charges retain their original owners.
create table allrice_d_entry_business_run_origins (
  run_id uuid primary key references allrice_runs(id) on delete cascade,
  origin jsonb not null check (jsonb_typeof(origin) = 'object')
);

create trigger allrice_d_entry_business_run_origin_immutable
  before update on allrice_d_entry_business_run_origins
  for each row execute function allrice_d_entry_employee_origin_guard();

-- A thread purge may cascade A1 origins before the account Host can retire its
-- schedules. Preserve just the native addresses needed for exact retirement.
create table allrice_d_entry_retired_session_addresses (
  vm_id uuid not null,
  native_session_id text not null,
  organization_id uuid not null,
  workspace_id uuid not null,
  person_id uuid not null,
  employee_instance_id uuid not null,
  primary key (vm_id, native_session_id)
);

create function allrice_d_entry_remember_retired_session_address()
returns trigger language plpgsql as $$
begin
  insert into allrice_d_entry_retired_session_addresses
    (vm_id,native_session_id,organization_id,workspace_id,person_id,employee_instance_id)
  values (old.vm_id,old.native_session_id,old.organization_id,old.workspace_id,
    old.person_id,old.employee_instance_id)
  on conflict (vm_id,native_session_id) do nothing;
  return old;
end $$;

create trigger allrice_d_entry_retired_session_address
  after delete on allrice_d_entry_employee_sessions
  for each row execute function allrice_d_entry_remember_retired_session_address();
