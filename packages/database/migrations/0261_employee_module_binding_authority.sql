-- An employee plugin grant must be rechecked after its binding changes.
-- The existing D Entry feed publishes scope hints only and only at commit.
create trigger allrice_d_entry_employee_module_binding_changed
  after insert or update or delete on allrice_employee_module_bindings
  for each row execute function allrice_d_entry_authority_changed();
