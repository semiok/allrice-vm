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
  connectionId: string,
) {
  const value = await readDEntryAccountModelSelection(target);
  if (!value || value.connectionId !== connectionId) return null;
  return (await readDEntryAccountModelPool(target)).some(
    (model) =>
      model.connectionId === value.connectionId &&
      sameModelRoute(model, value.selected) &&
      model.efforts.includes(value.selected.reasoningEffort),
  )
    ? value
    : null;
}
