-- Existing policies are treated as explicit when their origin is unknown.
alter table allrice_employee_model_policies
  add column implicit_default boolean not null default false;

create table allrice_d_entry_account_model_selections (
  organization_id uuid not null,
  workspace_id uuid not null,
  person_id uuid not null,
  employee_instance_id uuid primary key,
  connection_id uuid not null references allrice_model_connections(id) on delete cascade,
  model text not null check (model <> ''),
  effort text not null check (effort in ('low', 'medium', 'high', 'xhigh')),
  revision integer not null check (revision > 0),
  foreign key (organization_id, workspace_id, person_id, employee_instance_id)
    references allrice_employee_instances (organization_id, workspace_id, owner_id, id)
    on delete cascade
);
