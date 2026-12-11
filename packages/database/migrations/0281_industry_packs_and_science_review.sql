-- 4.2.5 Materials Science Industry Pack (Phase 1):
-- 1. Company-level industry pack enablement gate (configuration gatekeeper, not a run state machine)
-- 2. Immutable append-only science delivery quality-gate receipts (pre-reserved for PR-2)
-- 3. Immutable append-only L1 warning human override audit ledger (pre-reserved for PR-2)
-- Note: Migration 0280 is reserved by PR #388 (0280_d_entry_default_4_0.sql); this migration uses 0281.

create table if not exists allrice_organization_industry_packs (
  organization_id uuid not null references allrice_organizations(id),
  pack_id text not null check (pack_id in ('allrice.materials-science')),
  pack_version text not null check (pack_version ~ '^[0-9]+\.[0-9]+\.[0-9]+$'),
  release_digest text not null check (release_digest ~ '^sha256:[a-f0-9]{64}$'),
  enabled boolean not null default true,
  memory_tier_mib integer not null default 4096 check (memory_tier_mib in (2048, 4096, 8192)),
  revision integer not null default 1 check (revision > 0),
  updated_by uuid not null references allrice_users(id),
  reason text not null check (char_length(reason) between 5 and 500),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (organization_id, pack_id)
);

-- Publish D-Entry authority hints on commit so Web/Worker invalidate cached pack views immediately.
drop trigger if exists allrice_d_entry_org_industry_pack_changed on allrice_organization_industry_packs;
create trigger allrice_d_entry_org_industry_pack_changed
  after insert or update or delete on allrice_organization_industry_packs
  for each row execute function allrice_d_entry_authority_changed();

-- Partial index for O(1) org-level opt-out summary counts without affecting active PK probes.
create index if not exists allrice_employee_module_bindings_org_revoked_idx
  on allrice_employee_module_bindings (organization_id, module_id, instance_id)
  where revoked_at is not null;

-- Immutable append-only science delivery & L1 citation gate receipt ledger.
create table if not exists allrice_science_delivery_receipts (
  id uuid primary key,
  organization_id uuid not null,
  workspace_id uuid not null,
  owner_id uuid not null references allrice_users(id),
  thread_id uuid not null,
  run_id uuid not null,
  request_id text not null check (char_length(request_id) between 1 and 255),
  pack_id text not null check (pack_id in ('allrice.materials-science')),
  pack_version text not null check (pack_version ~ '^[0-9]+\.[0-9]+\.[0-9]+$'),
  manifest_type text not null check (manifest_type in (
    'research-figure-bundle',
    'research-computation-bundle',
    'research-characterization-bundle',
    'research-report-delivery'
  )),
  candidate_digest text not null check (candidate_digest ~ '^sha256:[a-f0-9]{64}$'),
  input_tree_digest text not null check (input_tree_digest ~ '^sha256:[a-f0-9]{64}$'),
  output_tree_digest text not null check (output_tree_digest ~ '^sha256:[a-f0-9]{64}$'),
  deliverable_version_id uuid,
  draft_object_id uuid,
  citation_verdict text not null check (citation_verdict in ('not_applicable', 'pass', 'warn', 'blocked')),
  citation_summary jsonb not null default '{}'::jsonb,
  env_lock jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default clock_timestamp(),
  foreign key (organization_id, workspace_id, thread_id)
    references allrice_chat_sessions(organization_id, workspace_id, id),
  foreign key (organization_id, workspace_id, deliverable_version_id)
    references allrice_deliverable_versions(organization_id, workspace_id, id),
  foreign key (organization_id, workspace_id, draft_object_id)
    references allrice_storage_objects(organization_id, workspace_id, id),
  foreign key (organization_id, workspace_id, run_id)
    references allrice_runs(organization_id, workspace_id, id),
  unique (organization_id, workspace_id, id),
  unique (organization_id, workspace_id, id, candidate_digest, citation_verdict),
  unique (organization_id, workspace_id, run_id, request_id),
  check (citation_verdict <> 'blocked' or deliverable_version_id is null)
);

create index if not exists allrice_science_receipts_deliverable_idx
  on allrice_science_delivery_receipts (organization_id, workspace_id, deliverable_version_id)
  where deliverable_version_id is not null;

create index if not exists allrice_science_receipts_thread_recent_idx
  on allrice_science_delivery_receipts (organization_id, workspace_id, owner_id, thread_id, created_at desc, id desc);

-- Immutable append-only human override ledger for L1 non-blocking warnings (blocked verdicts remain unpublishable).
create table if not exists allrice_science_gate_overrides (
  id uuid primary key,
  organization_id uuid not null,
  workspace_id uuid not null,
  receipt_id uuid not null,
  candidate_digest text not null check (candidate_digest ~ '^sha256:[a-f0-9]{64}$'),
  receipt_citation_verdict text not null default 'warn' check (receipt_citation_verdict = 'warn'),
  actor_id uuid not null references allrice_users(id),
  warning_ids jsonb not null check (jsonb_typeof(warning_ids) = 'array' and jsonb_array_length(warning_ids) between 1 and 50),
  reason text not null check (char_length(reason) between 5 and 500),
  published_version_id uuid,
  created_at timestamptz not null default clock_timestamp(),
  foreign key (organization_id, workspace_id, receipt_id, candidate_digest, receipt_citation_verdict)
    references allrice_science_delivery_receipts(organization_id, workspace_id, id, candidate_digest, citation_verdict),
  foreign key (organization_id, workspace_id, published_version_id)
    references allrice_deliverable_versions(organization_id, workspace_id, id),
  unique (organization_id, workspace_id, receipt_id, candidate_digest)
);
