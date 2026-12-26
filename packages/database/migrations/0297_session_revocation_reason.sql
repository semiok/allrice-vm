alter table allrice_sessions add column if not exists revocation_reason text
  check (
    revocation_reason is null or
    (revocation_reason = 'account_disabled' and revoked_at is not null and revoked_at < expires_at)
  );

create index if not exists allrice_sessions_user_unrevoked
  on allrice_sessions(user_id, id) where revoked_at is null;

-- An account freeze also drains unfinished writes from former memberships.
create index if not exists allrice_d_entry_a2_write_account_open
  on allrice_d_entry_a2_write_operations(person_id, organization_id)
  where finished_at is null;

-- Rediscover account-wide freezes committed before a prior attempt timed out.
create index if not exists allrice_d_entry_a2_account_freeze_subject
  on allrice_d_entry_a2_revocation_freezes(subject_id, organization_id)
  where scope_kind = 'member' and workspace_id is null;

create index if not exists allrice_bridge_devices_active_account
  on allrice_bridge_devices(owner_id, id) where revoked_at is null;

create index if not exists allrice_jobs_active_account
  on allrice_jobs(owner_id, id) where cancel_requested_at is null
    and status in ('queued','claimed','running','retry_wait','waiting_approval');

-- An account freeze suspends wake admission. Other authority changes still
-- invalidate the original plan permanently.
drop trigger if exists person_vm_wake_user_changed on allrice_users;
drop trigger if exists person_vm_wake_user_deleted on allrice_users;
create trigger person_vm_wake_user_deleted after delete on allrice_users
  for each row execute function allrice_person_vm_wake_authority_changed();
create trigger person_vm_wake_user_changed after update of status on allrice_users
  for each row when (old.status is distinct from new.status and
    (old.status = 'invited' or new.status = 'invited'))
  execute function allrice_person_vm_wake_authority_changed();

create index if not exists person_vm_scheduled_wakes_account_claims
  on person_vm_scheduled_wakes(person_id,plan_id)
  where revoked_at is null and state='claimed';

-- An incumbent's claim cannot resume after an intervening freeze and thaw.
-- Preserve the plan so a fresh claim can use the same retained schedule.
create or replace function allrice_suspend_person_vm_wake_claim() returns trigger language plpgsql as $$
begin
  with claims as materialized (
    select plan_id from person_vm_scheduled_wakes
    where person_id=new.id and revoked_at is null and state='claimed'
    order by plan_id for no key update nowait
  )
  update person_vm_scheduled_wakes p set reason='ACCOUNT_DISABLED',updated_at=clock_timestamp()
  from claims where p.plan_id=claims.plan_id;
  return null;
end $$;

drop trigger if exists person_vm_wake_user_frozen on allrice_users;
create trigger person_vm_wake_user_frozen after update of status on allrice_users
  for each row when (old.status = 'active' and new.status = 'disabled')
  execute function allrice_suspend_person_vm_wake_claim();
