import { z } from 'zod';
import {
  ACCOUNT_OPENAI_SOL_HIGH,
  ACCOUNT_SOL_HIGH,
  type DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
import {
  readDEntryAccountModelPool,
  readDEntryAccountModelSelection,
  withDatabaseShortRead,
} from '@allrice/database';
import { sameModelRoute, selectScopedModel } from '@allrice/model-gateway';
import { withLinkedAbortSignal } from '@allrice/person-vm';
import {
  accountAuthorityTemporarilyUnavailable,
  accountVmShortReadPoolBusy,
  awaitAccountAuthorityRead,
} from '../person-vm/model-authorization/authority-read.js';
import { accountModelReadTimeoutMs } from './account-capabilities/turn-context-wire.js';
import type { NativeWebModelAdapter } from './launch.js';

const unpinned = { provider: '', model: '' };
type SelectionOption = NonNullable<
  NativeWebModelAdapter['accountModelSelection']
>;
type AuthorizedModel = Awaited<
  ReturnType<typeof readDEntryAccountModelPool>
>[number];
type ModelQuery = Parameters<typeof readDEntryAccountModelPool>[1];

/** Older retained Guests can keep using Codex. Enable the additional choice
 * only when the current authenticated control proves its sealed capability. */
export function accountModelAdapterForGuest(
  adapter: NativeWebModelAdapter | undefined,
  evidence: unknown,
) {
  const option = adapter?.accountModelSelection;
  if (!adapter || !option?.openAiSolHigh) return adapter;
  const { provider, model, reasoningEffort } = ACCOUNT_OPENAI_SOL_HIGH;
  const proof = z
    .object({
      openAiSolHigh: z.strictObject({
        provider: z.literal(provider),
        model: z.literal(model),
        reasoningEffort: z.literal(reasoningEffort),
      }),
    })
    .safeParse(evidence);
  return proof.success
    ? adapter
    : {
        ...adapter,
        accountModelSelection: { connectionId: option.connectionId },
      };
}

export function accountModelSelectionEnabled(
  adapter: NativeWebModelAdapter | undefined,
  sessionId: string,
) {
  return Boolean(
    adapter?.accountModelSelection &&
    !pinnedAccountModelRoute(adapter, sessionId),
  );
}

/** The reverse control read owns its read-only transaction. The inbox
 * writer separately locks model selection before synchronizing the Guest. */
export async function readAccountModelForRoot(
  binding: DEntryEmployeeSessionBinding,
  adapter: NativeWebModelAdapter | undefined,
  sql: NonNullable<ModelQuery>,
) {
  const option = adapter?.accountModelSelection;
  if (
    !adapter ||
    !option ||
    binding.parentNativeSessionId !== null ||
    !accountModelSelectionEnabled(adapter, binding.nativeSessionId)
  )
    return null;
  const route = await resolveAccountModelRoute(
    binding,
    option,
    {
      provider: adapter.provider,
      model: adapter.model,
      reasoningEffort: adapter.modelInfo.reasoning?.defaultEffort,
    },
    false,
    sql,
  );
  return route?.selected ?? null;
}

export class AccountModelReadTimeout extends Error {
  constructor() {
    super('D_ENTRY_ACCOUNT_MODEL_UNAVAILABLE');
  }
}

export function createAccountModelReadBudget() {
  const deadline = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expiresAt = Number.POSITIVE_INFINITY;
  return {
    signal: deadline.signal,
    start() {
      if (timer) return;
      expiresAt = performance.now() + accountModelReadTimeoutMs;
      timer = setTimeout(
        () => deadline.abort(new AccountModelReadTimeout()),
        accountModelReadTimeoutMs,
      ).unref();
    },
    started() {
      return timer !== undefined;
    },
    expired() {
      return performance.now() >= expiresAt || deadline.signal.aborted;
    },
    [Symbol.dispose]() {
      clearTimeout(timer);
    },
  };
}

export function readAccountModelForGuest(
  binding: DEntryEmployeeSessionBinding,
  adapter: NativeWebModelAdapter | undefined,
  signal: AbortSignal,
  verifyRetry: (signal: AbortSignal) => Promise<void>,
  startBudget?: () => void,
) {
  if (!accountModelSelectionEnabled(adapter, binding.nativeSessionId))
    return null;
  startBudget?.();
  let attempted = false;
  return withLinkedAbortSignal(
    [signal],
    (active) =>
      awaitAccountAuthorityRead(
        active,
        async () => {
          if (attempted) await verifyRetry(active);
          attempted = true;
          return withDatabaseShortRead(active, (tx) =>
            readAccountModelForRoot(binding, adapter, tx),
          );
        },
        (error) =>
          !accountVmShortReadPoolBusy(error) &&
          accountAuthorityTemporarilyUnavailable(error),
      ),
    {
      timeoutMs: accountModelReadTimeoutMs,
      timeoutReason: new AccountModelReadTimeout(),
    },
  );
}

export function pinnedAccountModelRoute(
  adapter: NativeWebModelAdapter | undefined,
  sessionId: string,
) {
  const route = selectScopedModel(
    adapter?.scoped?.rules ?? [],
    { sessionId, parentSessionId: null, attemptKind: 'assistant' },
    unpinned,
  );
  return route.provider ? route : undefined;
}

export async function readAccountModelSelection(
  target: Parameters<typeof readDEntryAccountModelSelection>[0],
  option: SelectionOption,
) {
  const value = await readDEntryAccountModelSelection(target);
  if (!value) return null;
  const { choices } = await readAccountModelChoices(target, option);
  return choices.some(
    (model) =>
      model.connectionId === value.connectionId &&
      sameModelRoute(model, value.selected) &&
      model.efforts.includes(value.selected.reasoningEffort),
  )
    ? value
    : null;
}

export async function readAccountModelChoices(
  target: Parameters<typeof readDEntryAccountModelPool>[0],
  option: SelectionOption,
) {
  const authorized = await readAuthorizedAccountModels(target, option);
  const choices = selectableAccountModels(authorized);
  return {
    choices,
    defaultModel: preferredCodexModel(ordinaryModels(authorized, choices)),
  };
}

function selectableAccountModels(models: AuthorizedModel[]): AuthorizedModel[] {
  const { model, reasoningEffort } = ACCOUNT_SOL_HIGH;
  return models
    .filter(
      (row) => row.model === model && row.efforts.includes(reasoningEffort),
    )
    .map((row) => ({
      ...row,
      efforts: [reasoningEffort],
      defaultEffort: reasoningEffort,
    }));
}

// A legacy explicit employee grant still governs execution when the picker
// has no option for it.
function ordinaryModels(
  authorized: AuthorizedModel[],
  choices: AuthorizedModel[],
) {
  return choices.length
    ? choices
    : authorized.filter(({ explicitPolicy }) => explicitPolicy);
}

function preferredCodexModel(
  models: AuthorizedModel[],
  preferred?: { provider: string; model: string },
  maintenance = false,
) {
  return (
    models.find(
      (row) =>
        row.provider === 'openai-codex' &&
        preferred &&
        sameModelRoute(row, preferred),
    ) ??
    (maintenance
      ? undefined
      : models.find(({ provider }) => provider === 'openai-codex'))
  );
}

async function readAuthorizedAccountModels(
  target: Parameters<typeof readDEntryAccountModelPool>[0],
  option: SelectionOption,
  sql?: ModelQuery,
) {
  const pool = await readDEntryAccountModelPool(
    target,
    sql,
    false,
    option.openAiSolHigh?.(),
  );
  const official = option.openAiSolHigh?.();
  return pool.filter(
    ({ connectionId, efforts }) =>
      efforts.length > 0 &&
      (connectionId === option.connectionId ||
        (official && connectionId === ACCOUNT_OPENAI_SOL_HIGH.connectionId)),
  );
}

/** Resolve an employee-authorized route for an owned native root. Native
 * maintenance inherits a recorded request route when no override is pinned. */
export async function resolveAccountModelRoute(
  target: Parameters<typeof readDEntryAccountModelSelection>[0],
  option: SelectionOption,
  preferred: { provider: string; model: string; reasoningEffort?: string },
  maintenance = false,
  sql?: ModelQuery,
) {
  const [models, selection] = await Promise.allSettled([
    readAuthorizedAccountModels(target, option, sql),
    maintenance && preferred.provider !== ACCOUNT_OPENAI_SOL_HIGH.provider
      ? null
      : readDEntryAccountModelSelection(target, sql),
  ]);
  if (models.status === 'rejected') {
    const reason: unknown = models.reason;
    // A failed selection query can abort the shared transaction while the
    // channel list is still reading. Keep the originating query's error.
    if (
      selection.status === 'rejected' &&
      reason instanceof Error &&
      'code' in reason &&
      reason.code === '25P02'
    )
      throw selection.reason;
    throw reason;
  }
  if (selection.status === 'rejected') throw selection.reason;
  const authorized = models.value;
  const saved = selection.value;
  const pool = maintenance
    ? authorized
    : ordinaryModels(authorized, selectableAccountModels(authorized));
  if (
    saved &&
    (!maintenance || sameModelRoute(preferred, saved.selected)) &&
    pool.some(
      (row) =>
        row.connectionId === saved.connectionId &&
        sameModelRoute(row, saved.selected) &&
        row.efforts.includes(saved.selected.reasoningEffort),
    )
  )
    return { selected: saved.selected, connectionId: saved.connectionId };
  const chosen = preferredCodexModel(pool, preferred, maintenance);
  if (!chosen?.defaultEffort) return null;
  const reasoningEffort =
    chosen.efforts.find((effort) => effort === preferred.reasoningEffort) ??
    chosen.defaultEffort;
  return {
    connectionId: chosen.connectionId,
    selected: {
      provider: chosen.provider,
      model: chosen.model,
      reasoningEffort,
    },
  };
}
