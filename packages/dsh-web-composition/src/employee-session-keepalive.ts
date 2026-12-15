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

export interface EmployeeSessionMuxBudget {
  seats(retained: ReadonlySet<string>): number;
  subscribe(listener: () => void): () => void;
}

type SessionId = SessionReference['sessionId'];
type Lease = {
  readonly root: AccountWorkbenchRoot;
  readonly binding: SessionBinding;
  readonly signal: AbortSignal;
  readonly identity: string;
  readonly switchedAt: number;
  idleSince: number | undefined;
  release(): void;
};

type LeasePort = Pick<
  EmployeeAccountWorkbenchPort,
  | 'principal'
  | 'getDirectory'
  | 'subscribeDirectory'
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
    if (
      !directory ||
      findAccountWorkbenchRoot(port.principal, directory, target)?.signal !==
        root.signal
    )
      return;
    const employeeVersion = employeeChoice(
      directory.workspace,
      target.employeeInstanceId,
    )?.currentVersion.id;
    const session = directory.workspace.sessions.find(
      ({ id }) => id === target.threadId,
    );
    const catalog = sessions.list.getSnapshot();
    if (
      !employeeVersion ||
      !session ||
      (catalog.phase === 'ready' &&
        !catalog.ids.includes(target.nativeSessionId as SessionId)) ||
      workspaces.list
        .getSnapshot()
        .archivedSessionIds.includes(target.nativeSessionId as SessionId)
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
        candidates[index]!.release();
    } finally {
      adjusting = false;
    }
  }

  function prune() {
    for (const lease of leases.values()) {
      if (
        lease.signal.aborted ||
        scope(lease.root)?.identity !== lease.identity ||
        sessions.binding(lease.binding.sessionId) !== lease.binding ||
        lease.binding.session.getSnapshot().removed
      )
        lease.release();
    }
  }

  function clear() {
    for (const lease of leases.values()) lease.release();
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
      const reference = sessions.retain(id, {
        source: 'allriceAccountBackground',
      });
      void reference.ready.catch(() => {});
      const switchedAt = ++order;
      const update = () => {
        const next = binding.session.getSnapshot();
        if (next.removed || next.openState === 'error') lease.release();
        else if (next.running) lease.idleSince = undefined;
        else lease.idleSince ??= ++order;
      };
      const lease: Lease = {
        root: previous,
        binding,
        signal,
        identity: authority.identity,
        switchedAt,
        idleSince: state.running ? undefined : switchedAt,
        release() {
          if (leases.get(id) !== lease) return;
          leases.delete(id);
          signal.removeEventListener('abort', lease.release);
          off();
          stop.abort();
          reference.release();
        },
      };
      const off = binding.session.subscribe(update);
      leases.set(id, lease);
      signal.addEventListener('abort', lease.release, { once: true });
      if (signal.aborted || !scope(previous) || reference.binding !== binding)
        lease.release();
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
          lease.release();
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
      if (lease?.root.signal === root.signal) lease.release();
    },
    authorize(root: AccountWorkbenchRoot) {
      denied.delete(root);
    },
    clear,
  };
}
