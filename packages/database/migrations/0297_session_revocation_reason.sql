alter table allrice_sessions add column revocation_reason text
  check (
    revocation_reason is null or
    (revocation_reason = 'account_disabled' and revoked_at is not null and revoked_at < expires_at)
  );

create index allrice_sessions_user_unrevoked
  on allrice_sessions(user_id, id) where revoked_at is null;

-- An account freeze also drains unfinished writes from former memberships.
create index allrice_d_entry_a2_write_account_open
  on allrice_d_entry_a2_write_operations(person_id, organization_id)
  where finished_at is null;

-- Rediscover account-wide freezes committed before a prior attempt timed out.
create index allrice_d_entry_a2_account_freeze_subject
  on allrice_d_entry_a2_revocation_freezes(subject_id, organization_id)
  where scope_kind = 'member' and workspace_id is null;
