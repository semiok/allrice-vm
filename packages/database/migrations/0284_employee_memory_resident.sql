create index allrice_memory_resident_recent on allrice_memories
  (organization_id,workspace_id,owner_id,instance_id,employee_id,
   greatest(updated_at,last_recalled_at) desc,id desc)
  where visibility='private' and archived_at is null and lifecycle_state='durable'
    and (trust_level='user_confirmed' or (trust_level='derived' and metadata->>'memoryWriteVersion'='3'));

create index allrice_memory_root_archive on allrice_employee_memory_operations
  (organization_id,workspace_id,owner_id,instance_id,(response->>'rootContextRef'),(response->>'archivedMemoryId'))
  where (response->>'archivedMemoryId') is not null;

create index allrice_memory_latest_clear on allrice_employee_memory_operations
  (organization_id,workspace_id,owner_id,instance_id,created_at desc)
  where response->>'kind'='clear';
