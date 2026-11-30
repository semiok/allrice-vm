-- MET-299 A4: the quota row serializes all root-task admissions for one person.
create table allrice_d_entry_task_quotas (
  person_id uuid primary key references allrice_users(id) on delete cascade,
  active_limit integer not null default 4 check (active_limit > 0),
  next_position bigint not null default 0 check (next_position >= 0)
);

create table allrice_d_entry_task_queue (
  id uuid primary key default gen_random_uuid(),
  position bigint not null check (position > 0),
  dispatch_position bigint not null check (dispatch_position >= position),
  person_id uuid not null references allrice_d_entry_task_quotas(person_id) on delete cascade,
  organization_id uuid not null,
  workspace_id uuid not null,
  employee_instance_id uuid not null,
  thread_id uuid not null,
  vm_id uuid not null,
  native_session_id text not null check (length(native_session_id) between 1 and 256),
  source text not null check (source in ('prompt','schedule')),
  request_id text not null check (length(request_id) between 1 and 256),
  login_session_id uuid,
  input jsonb not null check (jsonb_typeof(input) = 'object'),
  eligible_at timestamptz not null default '-infinity',
  state text not null default 'queued' check (state in (
    'queued','reserved','dispatching','running','recovering','uncertain','succeeded','failed','cancelled'
  )),
  claim_id uuid,
  claim_instance_id uuid,
  claim_epoch bigint,
  claim_generation uuid,
  native_attempt_id uuid,
  native_operation text check (native_operation in ('dispatch','resume')),
  native_instance_id uuid,
  native_epoch bigint,
  native_generation uuid,
  checkpoint jsonb check (checkpoint is null or jsonb_typeof(checkpoint) = 'object'),
  native_receipt_id text check (length(native_receipt_id) between 1 and 256),
  native_message_id text check (length(native_message_id) between 1 and 256),
  native_cursor bigint check (native_cursor >= 0),
  no_acceptance_retryable boolean,
  no_acceptance_receipt text check (length(no_acceptance_receipt) between 1 and 256),
  enqueued_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique (person_id, organization_id, source, request_id),
  unique (person_id, position),
  check ((source = 'prompt') = (login_session_id is not null)),
  check ((claim_id is null) = (claim_instance_id is null)),
  check ((claim_id is null) = (claim_epoch is null)),
  check ((claim_id is null) = (claim_generation is null)),
  check (claim_epoch > 0),
  check ((state in ('reserved','dispatching','running','recovering','uncertain')) = (claim_id is not null)),
  check ((native_attempt_id is null) = (native_instance_id is null)),
  check ((native_attempt_id is null) = (native_operation is null)),
  check ((native_attempt_id is null) = (native_epoch is null)),
  check ((native_attempt_id is null) = (native_generation is null)),
  check (checkpoint is null or native_operation = 'resume'),
  check (native_epoch > 0),
  check (native_receipt_id is null or native_attempt_id is not null),
  check (state not in ('dispatching','running','recovering','uncertain') or native_attempt_id is not null),
  check ((native_message_id is null) = (native_cursor is null)),
  check (no_acceptance_receipt is null or no_acceptance_retryable is not null),
  check (no_acceptance_retryable is null or (native_attempt_id is not null and native_message_id is null
    and state in ('dispatching','recovering','uncertain'))),
  check (state <> 'running' or (native_receipt_id is not null and native_message_id is not null)),
  check (state not in ('queued','reserved','cancelled') or native_attempt_id is null)
);

create index allrice_d_entry_task_queue_person_order
  on allrice_d_entry_task_queue (person_id, position)
  where state in ('queued','reserved','dispatching','running','recovering','uncertain');

-- One root task per native Session, even across lease changes. Unknown native
-- results remain active and retain both their account slot and Session slot.
create unique index allrice_d_entry_task_queue_one_active_session
  on allrice_d_entry_task_queue (vm_id, native_session_id)
  where state in ('reserved','dispatching','running','recovering','uncertain');
