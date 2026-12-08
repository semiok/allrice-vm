import type { z as Zod } from 'zod';

export const accountModelReadTimeoutMs = 3_000;
export const accountModelSyncCapability = 'native-append-v5';

export function accountModelSyncOperation(z: typeof Zod) {
  return z.strictObject({
    id: z.uuid(),
    scopeId: z.uuid(),
    requestId: z.string().min(1).max(256),
  });
}

export type AccountModelSyncOperation = Zod.infer<
  ReturnType<typeof accountModelSyncOperation>
>;

export const accountModelSyncOutcomes = [
  'written',
  'unchanged',
  'deferred',
] as const;
export type AccountModelSyncOutcome = (typeof accountModelSyncOutcomes)[number];
export const accountModelSyncJoinOutcomes = [
  ...accountModelSyncOutcomes,
  'not-started',
] as const;
export type AccountModelSyncJoinOutcome =
  (typeof accountModelSyncJoinOutcomes)[number];

export function accountModelSyncPreparation(z: typeof Zod) {
  return z.strictObject({
    operation: accountModelSyncOperation(z),
    guestMonoMs: z.number().finite().nonnegative(),
  });
}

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
