-- MET-299 A3. Account-level DSH writer. A time-based lease cannot supersede it.
create table allrice_d_entry_account_hosts (
  person_id uuid primary key,
  organization_id uuid not null,
  vm_id uuid not null,
  instance_id uuid not null,
  lease_epoch bigint not null check (lease_epoch >= 0),
  generation uuid not null unique,
  phase text not null check (phase in ('starting','running','stopping','stopped')),
  job_id text check (length(job_id) between 1 and 256),
  last_activity_at timestamptz not null,
  stop_reason text check (stop_reason in ('idle','crash')),
  stop_id uuid,
  stop_freeze_owner uuid,
  stop_dispatched boolean not null default false,
  stop_receipt text check (length(stop_receipt) between 1 and 256),
  check (phase <> 'running' or job_id is not null),
  check ((phase in ('stopping','stopped')) = (stop_reason is not null)),
  check ((phase = 'stopped') = (stop_receipt is not null)),
  check ((stop_reason is not distinct from 'idle') = (stop_id is not null)),
  check ((stop_id is null) = (stop_freeze_owner is null)),
  check (not stop_dispatched or stop_id is not null)
);

-- Recovery evidence only. A4 owns the queue and A5 owns bills/side effects.
-- An execution keeps its original id and native session across Host attempts.
create table allrice_d_entry_account_execution_fences (
  person_id uuid not null,
  organization_id uuid not null,
  execution_id uuid not null,
  generation uuid not null,
  vm_id uuid not null,
  native_session_id text not null,
  stage text not null check (stage in (
    'claimed','dispatching','accepted','streaming','effect-unknown','finished'
  )),
  message_id text check (length(message_id) between 1 and 256),
  cursor bigint check (cursor >= 0),
  recovery text check (recovery in (
    'requeue','resume-native','needs-reconciliation','finished'
  )),
  recovery_generation uuid,
  recovery_cursor bigint check (recovery_cursor >= 0),
  superseded_by uuid,
  primary key (person_id, execution_id, generation),
  foreign key (vm_id, native_session_id)
    references allrice_d_entry_employee_sessions(vm_id, native_session_id) on delete cascade,
  check (stage not in ('accepted','streaming') or (message_id is not null and cursor is not null)),
  check ((recovery is null) = (recovery_generation is null)),
  check ((recovery is not distinct from 'resume-native') = (recovery_cursor is not null)),
  check (superseded_by is null or superseded_by = recovery_generation)
);

create index allrice_d_entry_account_execution_open
  on allrice_d_entry_account_execution_fences(person_id,generation)
  where stage <> 'finished' and superseded_by is null;
