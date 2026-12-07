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

export function accountPickerReceipt(z: typeof Zod) {
  return z.strictObject({
    connectionId: z.uuid(),
    pickerRevision: z.int().nonnegative().nullable(),
  });
}

export type AccountPickerReceipt = Zod.infer<
  ReturnType<typeof accountPickerReceipt>
>;

type ObservedModel = Omit<
  AccountSelectedModel,
  'provider' | 'reasoningEffort'
> & {
  provider: string;
  reasoningEffort?: string;
};

export function promptModelMatches(
  observation:
    { lastUsed: ObservedModel | null; next: ObservedModel | null } | undefined,
  selected: AccountSelectedModel,
) {
  return (
    observation !== undefined &&
    [observation.lastUsed, observation.next].every(
      (model) =>
        model?.provider === selected.provider &&
        model.model === selected.model &&
        model.reasoningEffort === selected.reasoningEffort,
    )
  );
}
