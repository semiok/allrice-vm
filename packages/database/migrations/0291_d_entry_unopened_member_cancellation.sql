-- A scoped native inbox cancellation proves terminal state before any turn opens.
-- The old constraint already covers all existing rows.
alter table allrice_d_entry_task_queue
  drop constraint allrice_d_entry_task_queue_cancel_receipt_check,
  add constraint allrice_d_entry_task_queue_cancel_receipt_check check (
    (state not in ('queued', 'reserved') or native_attempt_id is null)
    and (
      state <> 'cancelled'
      or native_attempt_id is null
      or (
        source = 'delegation'
        and input->>'teamReturnToLead' is distinct from 'true'
        and native_operation in ('dispatch', 'resume')
        and native_message_id is not null
        and native_receipt_id = native_message_id
        and pg_input_is_valid(input->>'nativeDispatchScopeId', 'uuid')
        and (native_operation = 'resume' or input->>'nativeDispatchScopeId' = native_attempt_id::text)
        and jsonb_typeof(input->'nativeTerminalTurn') in ('number', 'null')
      ) is true
    )
  ) not valid;
