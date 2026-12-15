-- One bounded lookup per visible A1 root. Read the latest task before
-- interpreting its outcome so a newer failed or pending task blocks old success.
-- Start with the visible thread so probes by VM and native session alone
-- continue to choose their dedicated dispatch or Team return indexes.
create index if not exists allrice_d_entry_task_queue_sidebar_latest
  on allrice_d_entry_task_queue (thread_id, vm_id, native_session_id, position desc);
