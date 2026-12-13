-- Page pending review and blocked history independently, including when
-- newer blocked receipts outnumber the entire active warning queue.
create index if not exists allrice_science_receipts_pending_page_idx
  on allrice_science_delivery_receipts
  (organization_id, workspace_id, owner_id, citation_verdict, thread_id, created_at desc, id desc)
  where deliverable_version_id is null
    and citation_summary #>> '{draftDelivery,companionManifest}' is distinct from 'true';
