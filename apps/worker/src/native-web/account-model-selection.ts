import { z } from 'zod';
import { ACCOUNT_OPENAI_SOL_HIGH } from '@allrice/contracts';
import {
  readDEntryAccountModelPool,
  readDEntryAccountModelSelection,
} from '@allrice/database';
import { sameModelRoute, selectScopedModel } from '@allrice/model-gateway';
import type { NativeWebModelAdapter } from './launch.js';

const unpinned = { provider: '', model: '' };
type SelectionOption = NonNullable<
  NativeWebModelAdapter['accountModelSelection']
>;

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
  return (await readAccountModelChoices(target, option)).some(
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
  const pool = await readDEntryAccountModelPool(
    target,
    undefined,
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
) {
  const [pool, saved] = await Promise.all([
    readAccountModelChoices(target, option),
    maintenance && preferred.provider !== ACCOUNT_OPENAI_SOL_HIGH.provider
      ? null
      : readDEntryAccountModelSelection(target),
  ]);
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
  const chosen =
    pool.find(
      (row) =>
        sameModelRoute(row, preferred) && row.provider === 'openai-codex',
    ) ??
    (maintenance
      ? undefined
      : pool.find(({ provider }) => provider === 'openai-codex'));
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
