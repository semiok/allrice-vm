-- Keep the API choice distinct from the Codex OAuth connection. This seed
-- stores no credential and grants no account permission.
insert into allrice_model_providers (id, provider_key, name, harness, auth_mode)
values ('51000000-0000-4000-8000-000000000006', 'openai-account-responses', 'OpenAI API (account workbench)', 'dsh', 'api_key');

insert into allrice_model_connections (id, provider_id, scope, name, credential_reference, base_url)
values ('52000000-0000-4000-8000-000000000006', '51000000-0000-4000-8000-000000000006', 'platform', 'OpenAI Responses (account workbench)', 'deployment:openai-account-responses', null);

insert into allrice_model_catalog_entries
  (id, provider_id, model, display_name, context_window_tokens, reasoning_efforts, default_reasoning_effort, input_modalities, output_modalities)
values ('53000000-0000-4000-8000-000000000006', '51000000-0000-4000-8000-000000000006',
  'gpt-6.2-sol', 'GPT-6.2 Sol · OpenAI API', 1050000, '["high"]', 'high', '["text", "image"]', '["text"]');
