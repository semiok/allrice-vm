-- Allow a business thread whose prior VM was purged (completed purge-disk or
-- delete-disk audit) to claim and pin a new immutable native root on the
-- current replacement VM, preserving prior VMs' immutable origins and fences.
alter table allrice_d_entry_employee_root_claims
  drop constraint allrice_d_entry_employee_root_claims_pkey,
  add primary key (thread_id, vm_id);

drop index allrice_d_entry_employee_sessions_one_root;
create unique index allrice_d_entry_employee_sessions_one_root
  on allrice_d_entry_employee_sessions (thread_id, vm_id)
  where parent_native_session_id is null;

create index allrice_audit_events_person_vm_purge_succeeded
  on allrice_audit_events (organization_id, resource_id)
  where resource_type = 'person_vm'
    and action = 'person_vm.platform.purge-disk.succeeded';

create function allrice_d_entry_employee_root_claim_insert_guard()
returns trigger language plpgsql as $$
declare
  thread_scope record;
  vm_row record;
  vm_found boolean := false;
begin
  select s.organization_id, s.workspace_id, s.owner_id, s.employee_instance_id
    into thread_scope
  from allrice_chat_sessions s
  join allrice_d_entry_employee_presets p
    on p.id = new.preset_id
   and p.organization_id = s.organization_id
   and p.workspace_id = s.workspace_id
   and p.person_id = s.owner_id
   and p.employee_instance_id = s.employee_instance_id
  where s.id = new.thread_id
    and s.execution_generation = '4.0'
    and s.visibility = 'private'
    and s.archived_at is null;
  if not found then
    raise exception 'D entry employee root claim scope mismatch' using errcode = '23514';
  end if;

  -- Global lock order (D4.1): lock person_virtual_machines FOR SHARE before
  -- the per-thread advisory lock so direct SQL matches Worker outer authority.
  select vm.vm_id, vm.phase, vm.disk_retained
    into vm_row
  from person_virtual_machines vm
  where vm.person_id = thread_scope.owner_id
    and vm.organization_id = thread_scope.organization_id
  for share of vm;
  vm_found := found;

  perform pg_advisory_xact_lock(
    hashtextextended('d-entry-employee-root-claim:' || new.thread_id::text, 0)
  );

  if exists (
    select 1 from allrice_audit_events e
    where e.resource_type = 'person_vm'
      and e.action = 'person_vm.platform.purge-disk.succeeded'
      and e.organization_id = thread_scope.organization_id
      and e.resource_id = new.vm_id
      and e.metadata @> jsonb_build_object('personId', thread_scope.owner_id::text)
    union all
    select 1 from person_vm_audit a
    where a.vm_id = new.vm_id
      and a.person_id = thread_scope.owner_id
      and a.organization_id = thread_scope.organization_id
      and a.action = 'delete-disk'
      and a.result = 'succeeded'
  ) then
    raise exception 'D entry employee root claim cannot target a purged VM'
      using errcode = '23514';
  end if;

  if (
    not vm_found
    or vm_row.vm_id <> new.vm_id
    or not vm_row.disk_retained
    or vm_row.phase = 'deleted'
  ) then
    raise exception 'D entry employee root claim requires active retained-disk VM'
      using errcode = '23514';
  end if;

  if exists (
    select 1 from allrice_d_entry_employee_root_claims prev
    where prev.thread_id = new.thread_id and prev.vm_id <> new.vm_id
    union all
    select 1 from allrice_d_entry_employee_sessions prev
    where prev.thread_id = new.thread_id and prev.vm_id <> new.vm_id
  ) then
    if exists (
      select 1 from (
        select prev.vm_id from allrice_d_entry_employee_root_claims prev
        where prev.thread_id = new.thread_id and prev.vm_id <> new.vm_id
        union
        select prev.vm_id from allrice_d_entry_employee_sessions prev
        where prev.thread_id = new.thread_id and prev.vm_id <> new.vm_id
      ) prior
      where not exists (
        select 1 from allrice_audit_events e
        where e.resource_type = 'person_vm'
          and e.action = 'person_vm.platform.purge-disk.succeeded'
          and e.organization_id = thread_scope.organization_id
          and e.resource_id = prior.vm_id
          and e.metadata @> jsonb_build_object('personId', thread_scope.owner_id::text)
        union all
        select 1 from person_vm_audit a
        where a.vm_id = prior.vm_id
          and a.person_id = thread_scope.owner_id
          and a.organization_id = thread_scope.organization_id
          and a.action = 'delete-disk'
          and a.result = 'succeeded'
      )
    ) then
      raise exception 'D entry employee root claim requires prior VM purge proof'
        using errcode = '23514';
    end if;
  end if;
  return new;
end $$;

create trigger allrice_d_entry_employee_root_claim_insert_guard
  before insert on allrice_d_entry_employee_root_claims
  for each row execute function allrice_d_entry_employee_root_claim_insert_guard();

-- Guard fresh root session pins against delayed writes for a purged VM or
-- cross-VM pins whose prior VMs are not purged, while preserving idempotent
-- ON CONFLICT DO NOTHING readbacks for already-pinned historical rows.
create function allrice_d_entry_employee_session_root_vm_guard()
returns trigger language plpgsql as $$
declare
  vm_row record;
  vm_found boolean := false;
begin
  if exists (
    select 1 from allrice_d_entry_employee_sessions existing
    where existing.vm_id = new.vm_id
      and existing.native_session_id = new.native_session_id
  ) then
    return new;
  end if;

  -- Global lock order (D4.1): lock person_virtual_machines FOR SHARE before
  -- the per-thread advisory lock so direct SQL matches Worker outer authority.
  select vm.vm_id, vm.phase, vm.disk_retained
    into vm_row
  from person_virtual_machines vm
  where vm.person_id = new.person_id
    and vm.organization_id = new.organization_id
  for share of vm;
  vm_found := found;

  perform pg_advisory_xact_lock(
    hashtextextended('d-entry-employee-root-claim:' || new.thread_id::text, 0)
  );

  if exists (
    select 1 from allrice_audit_events e
    where e.resource_type = 'person_vm'
      and e.action = 'person_vm.platform.purge-disk.succeeded'
      and e.organization_id = new.organization_id
      and e.resource_id = new.vm_id
      and e.metadata @> jsonb_build_object('personId', new.person_id::text)
    union all
    select 1 from person_vm_audit a
    where a.vm_id = new.vm_id
      and a.person_id = new.person_id
      and a.organization_id = new.organization_id
      and a.action = 'delete-disk'
      and a.result = 'succeeded'
  ) then
    raise exception 'D entry employee root session cannot pin to a purged VM'
      using errcode = '23514';
  end if;

  if (
    not vm_found
    or vm_row.vm_id <> new.vm_id
    or not vm_row.disk_retained
    or vm_row.phase = 'deleted'
  ) then
    raise exception 'D entry employee root session requires active retained-disk VM'
      using errcode = '23514';
  end if;

  if exists (
    select 1 from allrice_d_entry_employee_root_claims prev
    where prev.thread_id = new.thread_id and prev.vm_id <> new.vm_id
    union all
    select 1 from allrice_d_entry_employee_sessions prev
    where prev.thread_id = new.thread_id and prev.vm_id <> new.vm_id
  ) then
    if exists (
      select 1 from (
        select prev.vm_id from allrice_d_entry_employee_root_claims prev
        where prev.thread_id = new.thread_id and prev.vm_id <> new.vm_id
        union
        select prev.vm_id from allrice_d_entry_employee_sessions prev
        where prev.thread_id = new.thread_id and prev.vm_id <> new.vm_id
      ) prior
      where not exists (
        select 1 from allrice_audit_events e
        where e.resource_type = 'person_vm'
          and e.action = 'person_vm.platform.purge-disk.succeeded'
          and e.organization_id = new.organization_id
          and e.resource_id = prior.vm_id
          and e.metadata @> jsonb_build_object('personId', new.person_id::text)
        union all
        select 1 from person_vm_audit a
        where a.vm_id = prior.vm_id
          and a.person_id = new.person_id
          and a.organization_id = new.organization_id
          and a.action = 'delete-disk'
          and a.result = 'succeeded'
      )
    ) then
      raise exception 'D entry employee root session requires prior VM purge proof'
        using errcode = '23514';
    end if;
  end if;
  return new;
end $$;

-- Name sorts alphabetically before allrice_d_entry_employee_session_immutable
-- so PostgreSQL always locks person_virtual_machines FOR SHARE and the thread
-- advisory lock BEFORE immutable locks allrice_chat_sessions (AGENTS.md D4.1).
create trigger allrice_d_entry_employee_session_00_root_vm_guard
  before insert on allrice_d_entry_employee_sessions
  for each row
  when (new.parent_native_session_id is null)
  execute function allrice_d_entry_employee_session_root_vm_guard();
