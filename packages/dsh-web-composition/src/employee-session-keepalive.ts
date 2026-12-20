import type { Context } from '@deepseek-ai/cordis';
import type {
  SessionBinding,
  SessionReference,
} from '@deepseek-ai/dsh-api-session-controller/client';
import { employeeChoice } from '../../../apps/web/app/chatflow/employee-instances';
import {
  findAccountWorkbenchRoot,
  type AccountWorkbenchRoot,
} from '../../../apps/web/lib/d-entry/account-workbench';
import type { EmployeeAccountWorkbenchPort } from './employee-account-workbench';

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    allriceAccountBackground: unknown;
  }
}

declare module './employee-account-workbench' {
  interface EmployeeAccountWorkbenchPort {
    holdDirectoryRoot?(root: AccountWorkbenchRoot, signal: AbortSignal): void;
    isDirectoryRootUncovered?(root: AccountWorkbenchRoot): boolean;
  }
}

export type EmployeeSessionMuxBudgetState = Readonly<{
  mode: 'pending' | 'managed' | 'legacy';
  live: number;
  opening: number;
  closing: number;
  waiting: number;
  background: number;
  available: number;
}>;

export interface EmployeeSessionMuxBudget {
  seats(retained: ReadonlySet<string>): number;
  budget?(
    retained: ReadonlySet<string>,
  ): EmployeeSessionMuxBudgetState | undefined;
  subscribe(listener: () => void): () => void;
}

type SessionId = SessionReference['sessionId'];
type ReleaseReason =
  | 'authority-revoked'
  | 'root-replaced'
  | 'archived'
  | 'catalog-removed'
  | 'binding-replaced'
  | 'native-open-error'
  | 'mux-budget'
  | 'socket-replaced'
  | 'main-view-handoff'
  | 'cleared';
type Lease = {
  readonly root: AccountWorkbenchRoot;
  readonly binding: SessionBinding;
  readonly identity: string;
  readonly owner: AbortSignal;
  readonly read: AbortSignal | undefined;
  readonly switchedAt: number;
  idleSince: number | undefined;
  release(reason: ReleaseReason): void;
};

type LeasePort = Pick<
  EmployeeAccountWorkbenchPort,
  | 'principal'
  | 'getDirectory'
  | 'subscribeDirectory'
  | 'holdDirectoryRoot'
  | 'isDirectoryRootUncovered'
  | 'queryReadAuthority'
  | 'sessionDisplayAuthority'
  | 'sessionMuxBudget'
>;

/** Keep the Controller's existing binding alive across the main-view handoff. */
export function bindEmployeeSessionKeepalive(
  { sessions, workspaces }: Pick<Context, 'sessions' | 'workspaces'>,
  port: LeasePort,
  lifetime: AbortSignal,
  observe?: (
    root: AccountWorkbenchRoot,
    binding: SessionBinding,
    signal: AbortSignal,
  ) => void,
) {
  const leases = new Map<string, Lease>();
  const denied = new WeakSet<AccountWorkbenchRoot>();
  let incoming: string | undefined;
  let order = 0;
  let adjusting = false;

  function isArchived(id: SessionId) {
    return workspaces.list.getSnapshot().archivedSessionIds.includes(id);
  }

  function isMissingFromCatalog(id: SessionId) {
    const catalog = sessions.list.getSnapshot();
    return catalog.phase === 'ready' && !catalog.ids.includes(id);
  }

  function publishedRoot(root: AccountWorkbenchRoot) {
    return findAccountWorkbenchRoot(
      port.principal,
      port.getDirectory(),
      root.target,
    );
  }

  function scope(root: AccountWorkbenchRoot) {
    const read = port.queryReadAuthority?.();
    const owner = port.sessionDisplayAuthority?.();
    if (
      lifetime.aborted ||
      root.signal.aborted ||
      denied.has(root) ||
      read?.aborted ||
      !owner ||
      owner.signal.aborted
    )
      return;
    const directory = port.getDirectory();
    const target = root.target;
    if (!directory || publishedRoot(root)?.signal !== root.signal) return;
    const employeeVersion = employeeChoice(
      directory.workspace,
      target.employeeInstanceId,
    )?.currentVersion.id;
    const session = directory.workspace.sessions.find(
      ({ id }) => id === target.threadId,
    );
    const id = target.nativeSessionId as SessionId;
    if (
      !employeeVersion ||
      !session ||
      session.archivedAt !== null ||
      isMissingFromCatalog(id) ||
      isArchived(id)
    )
      return;
    return {
      identity: JSON.stringify([
        owner.login,
        target.personId,
        target.organizationId,
        target.workspaceId,
        target.employeeInstanceId,
        employeeVersion,
        session.employeeVersionId,
        target.threadId,
        target.nativeSessionId,
        owner.hostGeneration,
      ]),
      owner: owner.signal,
      read,
    };
  }

  function releaseReason(lease: Lease): ReleaseReason | undefined {
    const { root, binding } = lease;
    if (isArchived(binding.sessionId)) return 'archived';
    if (lifetime.aborted || lease.read?.aborted || denied.has(root))
      return 'authority-revoked';
    if (root.signal.aborted)
      return publishedRoot(root) ? 'root-replaced' : 'authority-revoked';
    if (lease.owner.aborted) return 'socket-replaced';
    if (sessions.binding(binding.sessionId) !== binding)
      return 'binding-replaced';
    const session = binding.session.getSnapshot();
    if (session.removed) return 'catalog-removed';
    if (session.openState === 'error') return 'native-open-error';
    if (!port.isDirectoryRootUncovered?.(root)) {
      if (isMissingFromCatalog(binding.sessionId)) return 'catalog-removed';
      if (scope(root)?.identity !== lease.identity) return 'root-replaced';
    }
  }

  function reportRelease(lease: Lease, reason: ReleaseReason) {
    const budget = port.sessionMuxBudget?.budget?.(new Set(leases.keys()));
    const data = {
      reason,
      directoryUncovered: port.isDirectoryRootUncovered?.(lease.root) === true,
      idleOrder: lease.idleSince,
      switchOrder: lease.switchedAt,
      ...budget,
    };
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) {
      console.debug('[d-entry] account keepalive lease released', data);
      return;
    }
    void subtle
      .digest('SHA-256', new TextEncoder().encode(lease.binding.sessionId))
      .then(
        (bytes) =>
          console.debug('[d-entry] account keepalive lease released', {
            ...data,
            sessionRef: Array.from(new Uint8Array(bytes, 0, 8), (byte) =>
              byte.toString(16).padStart(2, '0'),
            ).join(''),
          }),
        () => console.debug('[d-entry] account keepalive lease released', data),
      );
  }

  function evictToBudget() {
    if (adjusting) return;
    adjusting = true;
    try {
      const candidates = [...leases.values()].filter(
        ({ binding }) => binding.sessionId !== incoming,
      );
      const ids = new Set(candidates.map(({ binding }) => binding.sessionId));
      const available = port.sessionMuxBudget?.seats(ids) ?? 0;
      if (candidates.length <= available) return;
      candidates.sort(
        (left, right) =>
          (left.idleSince ?? Infinity) - (right.idleSince ?? Infinity) ||
          left.switchedAt - right.switchedAt,
      );
      for (let index = 0; index < candidates.length - available; index++)
        candidates[index]!.release('mux-budget');
    } finally {
      adjusting = false;
    }
  }

  function prune() {
    for (const lease of leases.values()) {
      const reason = releaseReason(lease);
      if (reason) lease.release(reason);
    }
  }

  function clear() {
    for (const lease of leases.values())
      lease.release(releaseReason(lease) ?? 'cleared');
  }

  const stop = [
    port.subscribeDirectory(prune),
    sessions.list.subscribe(prune),
    workspaces.list.subscribe(prune),
    port.sessionMuxBudget?.subscribe(evictToBudget),
  ];
  function dispose() {
    for (const off of stop) off?.();
    clear();
  }
  lifetime.addEventListener('abort', dispose, { once: true });
  if (lifetime.aborted) dispose();

  return {
    beginHandoff(root: AccountWorkbenchRoot, previous?: AccountWorkbenchRoot) {
      incoming = root.target.nativeSessionId;
      prune();
      if (
        !previous ||
        previous.target.nativeSessionId === incoming ||
        leases.has(previous.target.nativeSessionId)
      )
        return;
      const authority = scope(previous);
      if (!authority || !port.sessionMuxBudget) return;
      const id = previous.target.nativeSessionId as SessionId;
      const binding = sessions.binding(id);
      const state = binding?.session.getSnapshot();
      if (!binding || state?.openState !== 'open' || state.removed) return;

      const stop = new AbortController();
      const signal = AbortSignal.any([
        stop.signal,
        lifetime,
        previous.signal,
        authority.owner,
        ...(authority.read ? [authority.read] : []),
      ]);
      if (signal.aborted) return;
      port.holdDirectoryRoot?.(previous, signal);
      let reference: SessionReference;
      try {
        reference = sessions.retain(id, {
          source: 'allriceAccountBackground',
          connection: true,
        });
      } catch (error) {
        stop.abort();
        throw error;
      }
      const switchedAt = ++order;
      const update = () => {
        const next = binding.session.getSnapshot();
        const reason = releaseReason(lease);
        if (reason) lease.release(reason);
        else if (next.running) lease.idleSince = undefined;
        else if (lease.idleSince === undefined) {
          lease.idleSince = ++order;
          evictToBudget();
        }
      };
      const abort = () =>
        lease.release(releaseReason(lease) ?? 'authority-revoked');
      const lease: Lease = {
        root: previous,
        binding,
        identity: authority.identity,
        owner: authority.owner,
        read: authority.read,
        switchedAt,
        idleSince: state.running ? undefined : switchedAt,
        release(reason) {
          if (leases.get(id) !== lease) return;
          reportRelease(lease, reason);
          leases.delete(id);
          signal.removeEventListener('abort', abort);
          off();
          stop.abort();
          reference.release();
        },
      };
      const off = binding.session.subscribe(update);
      leases.set(id, lease);
      signal.addEventListener('abort', abort, { once: true });
      void reference.ready.catch(() => {
        lease.release(releaseReason(lease) ?? 'native-open-error');
      });
      const reason = releaseReason(lease);
      if (reason || signal.aborted || reference.binding !== binding)
        lease.release(
          reason ?? (signal.aborted ? 'authority-revoked' : 'binding-replaced'),
        );
      else observe?.(previous, binding, signal);
    },
    finishHandoff(root: AccountWorkbenchRoot, previous?: AccountWorkbenchRoot) {
      incoming = undefined;
      for (const candidate of [root, previous]) {
        if (!candidate) continue;
        const lease = leases.get(candidate.target.nativeSessionId);
        if (
          lease &&
          sessions.retainInfo(lease.binding.sessionId).getSnapshot().retainedBy
            .mainView
        )
          lease.release('main-view-handoff');
      }
      evictToBudget();
    },
    has(root: AccountWorkbenchRoot) {
      prune();
      return (
        leases.get(root.target.nativeSessionId)?.root.signal === root.signal
      );
    },
    withdraw(root: AccountWorkbenchRoot) {
      denied.add(root);
      const lease = leases.get(root.target.nativeSessionId);
      if (lease?.root.signal === root.signal)
        lease.release('authority-revoked');
    },
    authorize(root: AccountWorkbenchRoot) {
      denied.delete(root);
    },
    clear,
  };
}
