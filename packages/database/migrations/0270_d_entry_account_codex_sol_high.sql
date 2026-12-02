-- The account picker also needs the Codex catalog entry before any admin
-- selects it as a platform default. Preserve existing entries and settings.
insert into allrice_model_catalog_entries
  (id, provider_id, model, display_name, context_window_tokens, reasoning_efforts, default_reasoning_effort, input_modalities, output_modalities, enabled, stability)
select gen_random_uuid(), p.id, 'gpt-6.2-sol', 'GPT-6.2 Sol', 272000,
  '["low","medium","high","xhigh"]', 'high', '["text","image"]', '["text"]', true, 'production'
from allrice_model_providers p
where p.provider_key in ('codex','openai-codex') and p.auth_mode='chatgpt_subscription'
on conflict (provider_id,model) do nothing;
