-- Only the authenticated page terminal admission identifies an interactive PTY.
-- Existing registrations remain unclassified and require their original join.
alter table allrice_d_entry_a2_write_operations
  add column page_terminal boolean not null default false;
