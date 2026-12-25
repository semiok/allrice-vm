-- Deliver commit notifications for the exact bound viewer. Frame bytes
-- never enter PostgreSQL and periodic heartbeats do not emit hints.
create trigger allrice_sidebar_browser_fence_changed
  after update of state,control_fence,worker_id,expires_at or delete on allrice_browser_workspaces
  for each row execute function allrice_d_entry_authority_changed();

create trigger allrice_sidebar_browser_grant_changed
  after update of enabled,revoked_at,version,profile or delete on allrice_browser_control_grants
  for each row execute function allrice_d_entry_authority_changed();

create trigger allrice_sidebar_browser_target_changed
  after update of state,capabilities on allrice_execution_targets
  for each row when (old.state is distinct from new.state or old.capabilities is distinct from new.capabilities)
  execute function allrice_d_entry_authority_changed();
create trigger allrice_sidebar_browser_target_removed after delete on allrice_execution_targets
  for each row execute function allrice_d_entry_authority_changed();
