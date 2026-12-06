import type { z as Zod } from 'zod';

export const accountModelReadTimeoutMs = 3_000;

export function accountSelectedModelReceipt(z: typeof Zod) {
  return z.strictObject({
    provider: z.enum(['openai-codex', 'openai']),
    model: z.string().min(1),
    reasoningEffort: z.string().min(1),
  });
}

export type AccountSelectedModel = Zod.infer<
  ReturnType<typeof accountSelectedModelReceipt>
>;
