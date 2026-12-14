-- Retain the terminal no-effect fact after releasing the attempt markers.
alter table allrice_d_entry_task_queue
  add column native_prompt_not_accepted boolean not null default false;

-- Bound first-prompt reconciliation and admission to one native root.
create index if not exists allrice_d_entry_task_queue_first_prompt
  on allrice_d_entry_task_queue (thread_id, vm_id, native_session_id, position)
  where source = 'prompt' and not (input ? 'brandMediaAi')
    and input->'request'->>'requestId' = request_id
    and jsonb_typeof(input->'request'->'content') = 'array'
    and input->'request'->'content' <> '[]'::jsonb;
