-- Account routes use DSH's exact effort IDs. Their availability is checked
-- against the authorized model at selection and dispatch, not by a global enum.
alter table allrice_d_entry_account_model_selections
  drop constraint allrice_d_entry_account_model_selections_effort_check,
  add constraint allrice_d_entry_account_model_selections_effort_check
    check (char_length(effort) between 1 and 80);

alter table allrice_model_gateway_attempts
  drop constraint allrice_model_gateway_attempts_protocol_check,
  add constraint allrice_model_gateway_attempts_protocol_check
    check (protocol in ('openai-chat-completions', 'openai-responses',
      'anthropic-messages', 'google-generate-content', 'opaque'));
