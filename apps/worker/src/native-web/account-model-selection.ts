import {
  readDEntryAccountModelPool,
  readDEntryAccountModelSelection,
} from '@allrice/database';
import { sameModelRoute, selectScopedModel } from '@allrice/model-gateway';
import type { NativeWebModelAdapter } from './launch.js';

const unpinned = { provider: '', model: '' };

export function accountModelSelectionEnabled(
  adapter: NativeWebModelAdapter | undefined,
  sessionId: string,
) {
  return Boolean(
    adapter?.accountModelSelection &&
    !selectScopedModel(
      adapter.scoped?.rules ?? [],
      { sessionId, parentSessionId: null, attemptKind: 'assistant' },
      unpinned,
    ).provider,
  );
}

export async function readAccountModelSelection(
  target: Parameters<typeof readDEntryAccountModelSelection>[0],
  connectionId: string,
  pool?: Awaited<ReturnType<typeof readDEntryAccountModelPool>>,
) {
  const value = await readDEntryAccountModelSelection(target);
  if (!value || value.connectionId !== connectionId) return null;
  return (pool ?? (await readDEntryAccountModelPool())).some(
    (model) =>
      model.connectionId === value.connectionId &&
      sameModelRoute(model, value.selected) &&
      model.efforts.includes(value.selected.reasoningEffort),
  )
    ? value
    : null;
}
