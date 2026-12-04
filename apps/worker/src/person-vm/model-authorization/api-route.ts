import { ACCOUNT_OPENAI_SOL_HIGH } from '@allrice/contracts';
import { ModelGatewayError } from '@allrice/model-gateway';
import type { LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm';

// Only exact models verified for this opt-in Responses capability.
const openAiSearchModels = new Set(['gpt-4.1-mini', 'gpt-6.2-astra']);

// Kept even when the paid route is disabled so native history can be sized.
export const accountOpenAiSolHighModelInfo = {
  provider: ACCOUNT_OPENAI_SOL_HIGH.provider,
  id: ACCOUNT_OPENAI_SOL_HIGH.model,
  name: ACCOUNT_OPENAI_SOL_HIGH.label,
  context: { contextWindow: 1_050_000 },
  inputModalities: ['text', 'image'],
  defaultMaxTokens: 128_000,
} as const satisfies LlmResolvedModelInfo;

export type ManagedApiRoute =
  | Readonly<{
      provider: 'openai';
      model: string;
      protocol: 'responses';
      search?: boolean;
      accountSolHigh?: true;
    }>
  | Readonly<{
      provider: 'deepseek';
      model: string;
      protocol: 'chat' | 'responses';
      search?: boolean;
    }>;

export function resolveManagedApiRoute(configured?: ManagedApiRoute) {
  const provider = configured?.provider ?? 'openai';
  const protocol = configured?.protocol ?? 'responses';
  const model = configured?.model ?? process.env.ALLRICE_DSH_OPENAI_MODEL;
  const legacySearchModel = process.env.ALLRICE_DSH_OPENAI_WEB_SEARCH_MODEL;
  const accountSolHigh =
    configured?.provider === 'openai' &&
    configured.accountSolHigh === true &&
    model === ACCOUNT_OPENAI_SOL_HIGH.model;
  const search = configured
    ? configured.search === true
    : legacySearchModel !== undefined && legacySearchModel === model;
  if (
    !model ||
    model.length > 128 ||
    model.trim() !== model ||
    (!configured &&
      legacySearchModel !== undefined &&
      legacySearchModel !== model) ||
    (search &&
      (protocol !== 'responses' ||
        (provider === 'deepseek'
          ? model !== 'deepseek-v4-pro'
          : !(accountSolHigh || openAiSearchModels.has(model)))))
  )
    throw new ModelGatewayError('BINDING_INVALID');
  return { provider, protocol, model, accountSolHigh, search };
}
