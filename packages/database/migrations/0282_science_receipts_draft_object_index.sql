-- 4.2.5 PR-2A: Partial index for O(log N) science draft isolation probes on
-- ordinary storage reads, deletes, broker reads, and workspace file queries (D4.7).
create index if not exists allrice_science_receipts_draft_object_idx
  on allrice_science_delivery_receipts (organization_id, workspace_id, draft_object_id)
  where draft_object_id is not null;
