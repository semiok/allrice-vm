create table allrice_d_entry_account_model_selections (
  thread_id uuid primary key references allrice_chat_sessions(id) on delete cascade,
  connection_id uuid not null references allrice_model_connections(id) on delete cascade,
  model text not null check (model <> ''),
  effort text not null check (effort in ('low', 'medium', 'high', 'xhigh')),
  revision integer not null check (revision > 0)
);
