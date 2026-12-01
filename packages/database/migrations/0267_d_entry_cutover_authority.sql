-- The operator owns the activation record. Application roles get SELECT only
-- on this table even when they write the ordinary platform settings table.
create table allrice_d_entry_cutover_gate (
  singleton boolean primary key default true check (singleton),
  value jsonb not null
);

-- Preserve an earlier cutover's state if the deployment used the first A8
-- adapter. Frozen also remains frozen. Duplicate authority refuses migration.
insert into allrice_d_entry_cutover_gate (value)
  select value from allrice_settings
  where scope_type='system' and scope_id is null and key='d_entry_account_cutover';

revoke all on allrice_d_entry_cutover_gate from public;
