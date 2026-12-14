-- Bound the initial prompt receipt read to one login and conversation.
create index if not exists allrice_d_entry_task_queue_first_prompt
  on allrice_d_entry_task_queue (thread_id, login_session_id, position)
  where source = 'prompt';
