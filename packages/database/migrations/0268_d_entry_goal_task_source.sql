alter table allrice_d_entry_task_queue
  drop constraint allrice_d_entry_task_queue_source_check,
  drop constraint allrice_d_entry_task_queue_check1,
  add constraint allrice_d_entry_task_queue_source_check
    check (source in ('prompt', 'schedule', 'goal')),
  add constraint allrice_d_entry_task_queue_goal_login_check
    check ((source in ('prompt', 'goal')) = (login_session_id is not null));
