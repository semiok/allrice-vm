import type { z as Zod } from 'zod';

export const accountModelReadTimeoutMs = 6_500;
export const accountModelAuthorityReadMs = 4_500;
export const accountModelReadFailureHeader = 'x-allrice-model-read-failure';
export const accountModelSyncCapability = 'native-append-v5';

const modelReadMessages = {
  timeout: '暂时无法确认当前模型，请稍后核对本次任务的运行状态。',
  denied: '当前模型或计费连接已不可用，请核对模型选择与权限。',
  unconfirmed: '暂时无法核对模型操作结果，请先查看本次任务的运行状态。',
  provider: '模型服务暂时无法响应，请检查当前连接后再继续。',
};

export class AccountModelSelectionError extends Error {
  constructor(
    readonly kind: keyof typeof modelReadMessages,
    options?: ErrorOptions,
  ) {
    super(modelReadMessages[kind], options);
    this.name = 'AccountModelSelectionError';
  }
}

export function accountModelResponseError(response: Response) {
  const kind = response.headers.get(accountModelReadFailureHeader);
  if (kind && Object.hasOwn(modelReadMessages, kind))
    return new AccountModelSelectionError(
      kind as keyof typeof modelReadMessages,
    );
  return new AccountModelSelectionError(
    response.status === 403 || response.status === 404 ? 'denied' : 'provider',
  );
}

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
    provider: z.string().min(1).max(80),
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
    credentialRevision: z.int().positive().optional(),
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
        model.reasoningEffort === nativeAccountEffort(selected.reasoningEffort),
    )
  );
}

/** The account picker needs a durable value even when DSH has no effort. */
export function nativeAccountEffort(effort?: string) {
  return effort === 'none' ? undefined : effort;
}

export function nativeAccountModel(selected: AccountSelectedModel) {
  const reasoningEffort = nativeAccountEffort(selected.reasoningEffort);
  return {
    provider: selected.provider,
    model: selected.model,
    ...(reasoningEffort !== undefined && { reasoningEffort }),
  };
}
