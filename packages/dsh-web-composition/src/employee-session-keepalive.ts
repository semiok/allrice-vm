import type { Context } from '@deepseek-ai/cordis';
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client';
import {
  findAccountWorkbenchRoot,
  type AccountWorkbenchRoot,
} from '../../../apps/web/lib/d-entry/account-workbench';
import { sameAccountWorkbenchRoot } from '../../../apps/web/lib/d-entry/account-workbench-directory';
import type { EmployeeAccountWorkbenchPort } from './employee-account-workbench';

export const DEFAULT_SESSION_KEEPALIVE_CAPACITY = 8;
// The account mux has 64 stream seats. Leave at least 48 for its native
// consumers and for streams still joining their cancellation.
const MAX_SESSION_KEEPALIVE_CAPACITY = 16;

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    allriceSessionKeepalive: unknown;
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    allriceEmployeeSessionKeepalive: {
      setCapacity(nextCapacity: number): void;
    };
  }
}

type SessionId = SessionReference['sessionId'];
type KeptSession = {
  root: AccountWorkbenchRoot;
  current(): boolean;
  release(): void;
};

function normalizeCapacity(value: number) {
  return Number.isFinite(value)
    ? Math.min(MAX_SESSION_KEEPALIVE_CAPACITY, Math.max(0, Math.trunc(value)))
    : 0;
}

export function bindEmployeeSessionKeepalive(
  ctx: Pick<Context, 'sessions' | 'workspaces'>,
  port: Pick<
    EmployeeAccountWorkbenchPort,
    | 'principal'
    | 'getDirectory'
    | 'subscribeDirectory'
    | 'queryReadAuthority'
    | 'sessionKeepaliveCapacity'
  >,
  lifetime: AbortSignal,
) {
  const { sessions, workspaces } = ctx;
  let capacity = normalizeCapacity(
    port.sessionKeepaliveCapacity ?? DEFAULT_SESSION_KEEPALIVE_CAPACITY,
  );
  let withdrawal = 0;
  // Only offscreen roots are held here. The native main view owns one seat.
  const kept = new Map<SessionId, KeptSession>();
  const offscreenLimit = () => Math.max(0, capacity - 1);

  function trim(limit: number, opening?: SessionId) {
    for (const [id, entry] of kept) {
      if (kept.size <= limit) break;
      if (id !== opening) entry.release();
    }
  }

  function prune() {
    for (const entry of kept.values()) if (!entry.current()) entry.release();
  }

  function clear() {
    withdrawal++;
    trim(0);
  }

  function hasWorkspaceSession(root: AccountWorkbenchRoot, id: SessionId) {
    return workspaces.list
      .getSnapshot()
      .items.some(
        (row) =>
          row.workspaceId === root.target.nativeWorkspaceId &&
          row.sessionIds.includes(id),
      );
  }

  function park(root: AccountWorkbenchRoot, next: SessionId, version: number) {
    const { target } = root;
    const id = sessions.list
      .getSnapshot()
      .ids.find((candidate) => candidate === target.nativeSessionId);
    if (
      !id ||
      id === next ||
      kept.has(id) ||
      !offscreenLimit() ||
      !hasWorkspaceSession(root, id)
    )
      return;
    const binding = sessions.binding(id);
    if (!binding || !sessions.retainInfo(id).getSnapshot().retainedBy.mainView)
      return;
    const read = port.queryReadAuthority?.();
    const authority = AbortSignal.any([
      lifetime,
      root.signal,
      ...(read ? [read] : []),
    ]);
    const current = () => {
      const list = sessions.list.getSnapshot();
      const candidate = findAccountWorkbenchRoot(
        port.principal,
        port.getDirectory(),
        target,
      );
      if (
        version !== withdrawal ||
        authority.aborted ||
        sessions.binding(id) !== binding ||
        binding.session.getSnapshot().openState !== 'open' ||
        (list.phase !== 'pending' && !list.ids.includes(id)) ||
        !candidate ||
        !sameAccountWorkbenchRoot(candidate.target, target)
      )
        return false;
      const catalog = workspaces.list.getSnapshot();
      return (
        !catalog.archivedSessionIds.includes(id) &&
        (catalog.state === 'loading' || hasWorkspaceSession(root, id))
      );
    };
    if (!current()) return;

    // A warm target will give up its offscreen seat once the native main view
    // owns it. On a miss free a seat before extending the outgoing lifetime.
    if (!kept.has(next)) trim(offscreenLimit() - 1);
    if (!current() || !offscreenLimit()) return;
    let reference: SessionReference;
    try {
      reference = sessions.retain(id, {
        source: 'allriceSessionKeepalive',
        signal: authority,
      });
    } catch {
      // The Controller can retire between publication and this optional hold.
      return;
    }
    if (!current() || !offscreenLimit()) {
      reference.release();
      return;
    }
    const entry: KeptSession = {
      root,
      current,
      release() {
        if (kept.get(id) !== entry) return;
        kept.delete(id);
        authority.removeEventListener('abort', entry.release);
        offState();
        reference.release();
      },
    };
    const offState = binding.session.subscribe(() => {
      if (!current()) entry.release();
    });
    kept.set(id, entry);
    authority.addEventListener('abort', entry.release, { once: true });
    return entry;
  }

  const stop = [
    port.subscribeDirectory(prune),
    sessions.list.subscribe(prune),
    workspaces.list.subscribe(prune),
  ];
  const dispose = () => {
    for (const off of stop) off();
    clear();
  };
  lifetime.addEventListener('abort', dispose, { once: true });
  if (lifetime.aborted) dispose();

  return {
    warmSession(root: AccountWorkbenchRoot): SessionId | undefined {
      const id = root.target.nativeSessionId as SessionId;
      const entry = kept.get(id);
      if (
        entry &&
        !root.signal.aborted &&
        sameAccountWorkbenchRoot(entry.root.target, root.target) &&
        entry.current()
      )
        return id;
    },
    setCapacity(nextCapacity: number) {
      capacity = normalizeCapacity(nextCapacity);
      trim(offscreenLimit());
    },
    open(
      previous: AccountWorkbenchRoot | undefined,
      id: SessionId,
      open: () => void,
    ) {
      const version = withdrawal;
      const parked = previous && park(previous, id, version);
      try {
        // A native retention notification may synchronously withdraw the workbench.
        lifetime.throwIfAborted();
        if (version !== withdrawal)
          throw new DOMException('Session unavailable', 'AbortError');
        open();
      } catch (error) {
        parked?.release();
        throw error;
      }
      if (sessions.retainInfo(id).getSnapshot().retainedBy.mainView)
        kept.get(id)?.release();
      // Keep the incoming window if mounting its main view is deferred.
      trim(offscreenLimit(), id);
    },
    clear,
  };
}
