-- A2 writable namespace admission outlives the original employee grant and Host.
-- Keep exact receipts for retry and recovery. Revoking or deleting business
-- records must not erase unresolved namespace work.
-- Allocate the registration number after acquiring all matching scope locks.
-- A backend must not retain sequence ranges that could cross a later cutoff.
create sequence allrice_d_entry_a2_write_registration_seq as bigint cache 1;

create table allrice_d_entry_a2_write_operations (
  operation_id uuid primary key,
  registration_seq bigint not null default nextval('allrice_d_entry_a2_write_registration_seq') check (registration_seq > 0),
  organization_id uuid not null,
  workspace_id uuid not null,
  person_id uuid not null,
  employee_instance_id uuid not null,
  employee_id uuid not null,
  vm_id uuid not null,
  instance_id uuid not null,
  lease_epoch bigint not null check (lease_epoch >= 0),
  generation uuid not null,
  job_id text not null check (length(job_id) between 1 and 256),
  native_session_id text not null check (length(native_session_id) between 1 and 256),
  registered_at timestamptz not null default clock_timestamp(),
  finished_at timestamptz,
  completion_kind text check (completion_kind in ('guest-joined', 'vm-stopped')),
  stop_receipt text check (length(stop_receipt) between 1 and 256),
  check ((finished_at is null) = (completion_kind is null)),
  check ((completion_kind is not distinct from 'vm-stopped') = (stop_receipt is not null))
);

alter sequence allrice_d_entry_a2_write_registration_seq owned by allrice_d_entry_a2_write_operations.registration_seq;

create index allrice_d_entry_a2_write_instance_open
  on allrice_d_entry_a2_write_operations (organization_id, workspace_id, employee_instance_id, registration_seq)
  where finished_at is null;
create index allrice_d_entry_a2_write_assignment_open
  on allrice_d_entry_a2_write_operations (organization_id, workspace_id, employee_id, registration_seq)
  where finished_at is null;
create index allrice_d_entry_a2_write_member_open
  on allrice_d_entry_a2_write_operations (organization_id, person_id, workspace_id, registration_seq)
  where finished_at is null;
create index allrice_d_entry_a2_write_physical_open
  on allrice_d_entry_a2_write_operations (organization_id, person_id, vm_id, instance_id, lease_epoch)
  where finished_at is null;

-- A null workspace is organization-wide and applies only to a member freeze.
create table allrice_d_entry_a2_revocation_freezes (
  organization_id uuid not null,
  scope_kind text not null check (scope_kind in ('instance', 'assignment', 'member')),
  workspace_id uuid,
  subject_id uuid not null,
  frozen_at timestamptz not null default clock_timestamp(),
  cutoff bigint not null check (cutoff > 0),
  retry_until timestamptz not null,
  unique nulls not distinct (organization_id, scope_kind, workspace_id, subject_id),
  check (workspace_id is not null or scope_kind = 'member')
);
