-- The diagnostics ledger does not take locks on tenant, session or VM rows.
-- A missing tenant is permitted only for unattributed entry denials.
create table allrice_thread_diagnostics (
  id text primary key check (id ~ '^[0-9a-f]{64}$'),
  organization_id uuid,
  workspace_id uuid,
  person_id uuid,
  thread_id uuid,
  vm_id uuid,
  source text not null check (source in ('startup','entry','model','mcp','browser','cancel','ws')),
  occurred_at timestamptz not null,
  category text check (category in ('platform','external','latency','authorization')),
  status text not null check (status in ('observed','failed','unknown','canceled','recovered')),
  code text not null check (code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  stage text check (stage ~ '^[a-zA-Z][a-zA-Z0-9-]{0,63}$'),
  duration_ms integer check (duration_ms >= 0),
  phases jsonb not null default '{}' check (jsonb_typeof(phases) = 'object'),
  check ((status = 'observed') = (category is null)),
  check (organization_id is not null or
    (source = 'entry' and workspace_id is null and person_id is null and thread_id is null and vm_id is null)),
  check (thread_id is null or (workspace_id is not null and person_id is not null))
);

create index allrice_thread_diagnostics_problems_time
  on allrice_thread_diagnostics (occurred_at desc, id desc) where category is not null;
create index allrice_thread_diagnostics_problems_org_time
  on allrice_thread_diagnostics (organization_id, occurred_at desc, id desc) where category is not null;
create index allrice_thread_diagnostics_problems_category_time
  on allrice_thread_diagnostics (category, occurred_at desc, id desc) where category is not null;
create index allrice_thread_diagnostics_problems_org_category_time
  on allrice_thread_diagnostics (organization_id, category, occurred_at desc, id desc) where category is not null;
create index allrice_thread_diagnostics_thread_time
  on allrice_thread_diagnostics (organization_id, workspace_id, person_id, thread_id, occurred_at desc, id desc)
  where thread_id is not null;
-- Pruning by the operator's retention cutoff must also find observed events.
create index allrice_thread_diagnostics_retention_time
  on allrice_thread_diagnostics using brin (occurred_at);
