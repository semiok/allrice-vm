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

/** Resolve an employee-authorized route for an owned native root. Native
 * maintenance inherits a recorded request route when no override is pinned. */
export async function resolveAccountModelRoute(
  target: Parameters<typeof readDEntryAccountModelSelection>[0],
  connectionId: string,
  preferred: { provider: string; model: string; reasoningEffort?: string },
  maintenance = false,
) {
  const [pool, saved] = await Promise.all([
    readDEntryAccountModelPool(target),
    maintenance ? null : readDEntryAccountModelSelection(target),
  ]);
  const available = pool.filter(
    (row) => row.connectionId === connectionId && row.efforts.length,
  );
  if (
    saved?.connectionId === connectionId &&
    available.some(
      (row) =>
        sameModelRoute(row, saved.selected) &&
        row.efforts.includes(saved.selected.reasoningEffort),
    )
  )
    return saved.selected;
  const chosen =
    available.find((row) => sameModelRoute(row, preferred)) ??
    (maintenance ? undefined : available[0]);
  if (!chosen?.defaultEffort) return null;
  const reasoningEffort =
    chosen.efforts.find((effort) => effort === preferred.reasoningEffort) ??
    chosen.defaultEffort;
  return { provider: chosen.provider, model: chosen.model, reasoningEffort };
}
