-- The previous constraint already proves the replacement for every existing
-- row. Enforce it on future writes without scanning under the DDL lock.
alter table allrice_d_entry_task_queue
  drop constraint allrice_d_entry_task_queue_check17,
  add constraint allrice_d_entry_task_queue_cancel_receipt_check check (
    (state not in ('queued', 'reserved') or native_attempt_id is null)
    and (
      state <> 'cancelled'
      or native_attempt_id is null
      or (
        source = 'delegation'
        and input->>'teamReturnToLead' is distinct from 'true'
        and native_operation = 'dispatch'
        and native_message_id is not null
        and native_receipt_id = native_message_id
        and input->>'nativeDispatchScopeId' = native_attempt_id::text
        and jsonb_typeof(input->'nativeTerminalTurn') = 'number'
      ) is true
    )
  ) not valid;
