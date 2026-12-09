-- Keyset order of private candidates in the exact ordinary memory scope.
create index allrice_employee_memory_pending_catalog
  on allrice_memories (
    organization_id, workspace_id, owner_id, instance_id, employee_id,
    captured_at desc, id desc
  )
  where archived_at is null and instance_id is not null and visibility='private'
    and not (lifecycle_state='durable' and trust_level='user_confirmed');
