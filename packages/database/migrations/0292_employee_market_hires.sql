-- One immutable source record per recruited employee. A request is also the
-- batch identity. Revision 1 of the instance supplies the original receipt.
create table allrice_employee_market_hires (
  organization_id uuid not null,
  workspace_id uuid not null,
  owner_id uuid not null,
  request_id uuid not null,
  kind text not null check (kind in ('team','role')),
  template_id text not null,
  template_version integer not null check (template_version > 0),
  role_id text not null,
  ordinal integer not null check (ordinal > 0),
  position integer not null check (position between 1 and 2),
  employee_instance_id uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  check (kind = 'team' or position = 1),
  primary key (organization_id,workspace_id,owner_id,request_id,position),
  unique (organization_id,workspace_id,owner_id,role_id,ordinal),
  unique (organization_id,workspace_id,owner_id,employee_instance_id),
  foreign key (organization_id,workspace_id,owner_id,employee_instance_id)
    references allrice_employee_instances(organization_id,workspace_id,owner_id,id) on delete cascade
);
