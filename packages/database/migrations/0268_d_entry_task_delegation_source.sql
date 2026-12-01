alter table allrice_d_entry_task_queue
  drop constraint allrice_d_entry_task_queue_source_check,
  drop constraint allrice_d_entry_task_queue_check,
  add constraint allrice_d_entry_task_queue_source_check
    check (source in ('prompt', 'schedule', 'delegation')),
  add constraint allrice_d_entry_task_queue_check
    check ((source in ('prompt', 'delegation')) = (login_session_id is not null));
