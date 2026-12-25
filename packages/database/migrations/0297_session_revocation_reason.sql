alter table allrice_sessions add column revocation_reason text
  check (
    revocation_reason is null or
    (revocation_reason = 'account_disabled' and revoked_at is not null and revoked_at < expires_at)
  );

-- An account freeze also drains unfinished writes from former memberships.
create index allrice_d_entry_a2_write_account_open
  on allrice_d_entry_a2_write_operations(person_id, organization_id)
  where finished_at is null;
