-- The owner catalog uses an exact scope and orders by the raw timestamp and ID.
create index allrice_scheduled_task_owner_catalog
  on allrice_automations (organization_id, workspace_id, owner_id, created_at desc, id desc)
  where trigger_type='schedule' and deleted_at is null
    and brand_content_binding is null and quality_binding is null and experience_binding is null;
