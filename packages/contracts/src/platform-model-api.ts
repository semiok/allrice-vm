import { z } from 'zod';

export const platformModelApiProviders = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  deepseek: 'DeepSeek',
  google: 'Google Gemini',
  'moonshotai-cn': 'Kimi (Moonshot) · 中国',
  moonshotai: 'Kimi (Moonshot) · 国际',
  'kimi-coding': 'Kimi for Coding',
  'minimax-cn': 'MiniMax · 中国',
  minimax: 'MiniMax · 国际',
  'qwen-token-plan-cn': '通义千问 · 中国团队版',
  'qwen-token-plan': '通义千问 · 国际团队版',
  'qwen-token-plan-individual-cn': '通义千问 · 中国个人版',
  'qwen-token-plan-individual': '通义千问 · 国际个人版',
  xai: 'xAI',
} as const;
export type PlatformModelApiProvider = keyof typeof platformModelApiProviders;
export const isPlatformModelApiProvider = (
  value: string,
): value is PlatformModelApiProvider =>
  Object.hasOwn(platformModelApiProviders, value);
export const PlatformModelApiProviderSchema =
  z.custom<PlatformModelApiProvider>(
    (value) => typeof value === 'string' && isPlatformModelApiProvider(value),
  );
const modelId = z.string().min(1).max(200);
export const PLATFORM_MODEL_DEFAULT_EFFORT = 'none';
export const ModelEffortIdSchema = z.string().min(1).max(80);
const revision = z.int().nonnegative();
const apiKey = z
  .string()
  .trim()
  .regex(/^[\x21-\x7e]+$/)
  .max(4096);

export const PlatformModelRouteSchema = z.strictObject({
  provider: z.union([
    z.literal('openai-codex'),
    PlatformModelApiProviderSchema,
  ]),
  model: modelId,
  reasoningEffort: ModelEffortIdSchema.optional(),
});
export type PlatformModelRoute = z.infer<typeof PlatformModelRouteSchema>;

export const PlatformModelApiWriteSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('save'),
    revision,
    provider: PlatformModelApiProviderSchema,
    apiKey: apiKey.optional(),
    modelIds: z.array(modelId).min(1).max(256).nullable(),
  }),
  z.strictObject({
    action: z.literal('delete'),
    revision,
    provider: PlatformModelApiProviderSchema,
  }),
  z.strictObject({
    action: z.literal('default'),
    revision,
    selection: PlatformModelRouteSchema,
  }),
]);
export type PlatformModelApiWrite = z.infer<typeof PlatformModelApiWriteSchema>;
export const PlatformModelApiProbeSchema = z.strictObject({
  provider: PlatformModelApiProviderSchema,
  apiKey: apiKey.optional(),
});

export interface PlatformApiModel {
  id: string;
  name: string;
  reasoning?: {
    efforts: readonly { id: string; name: string }[];
    defaultEffort?: string;
  };
}

export interface PlatformModelApiState {
  revision: number;
  providers: readonly {
    id: PlatformModelApiProvider;
    mask: string;
    enabled: boolean;
    modelIds: readonly string[] | null;
  }[];
  catalogs: readonly {
    provider: PlatformModelRoute['provider'];
    models: readonly PlatformApiModel[];
  }[];
  defaultModel: PlatformModelRoute | null;
}

export type PlatformModelApiProbe = {
  models: readonly PlatformApiModel[];
  status: 'connected' | 'unverified' | 'rejected';
};
