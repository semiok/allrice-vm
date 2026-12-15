-- One bounded lookup per visible A1 root. Read the latest task before
-- interpreting its outcome so a newer failed or pending task blocks old success.
create index if not exists allrice_d_entry_task_queue_sidebar_latest
  on allrice_d_entry_task_queue (vm_id, native_session_id, position desc);
