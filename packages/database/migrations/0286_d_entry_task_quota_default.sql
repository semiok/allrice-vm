-- The original default also persists on accounts created before this release.
alter table allrice_d_entry_task_quotas alter column active_limit set default 16;
update allrice_d_entry_task_quotas set active_limit = 16 where active_limit = 4;
