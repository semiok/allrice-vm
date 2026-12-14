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

export const DEFAULT_SESSION_KEEPALIVE_CAPACITY = 13;
const MAX_CAPACITY = 16;
const SNAPSHOT_BUDGET = 64 * 1024;
const DOCUMENT_BUDGET = 1024 * 1024;
const MESSAGE_LIMIT = 12;
const EVENT_LIMIT = 512;

declare module '@deepseek-ai/cordis' {
  interface Context {
    allriceEmployeeSessionKeepalive: {
      setCapacity(nextCapacity: number): void;
      hasSnapshot(root: AccountWorkbenchRoot): boolean;
    };
  }
}

type SessionId = SessionReference['sessionId'];
export type SessionDisplaySnapshot = Readonly<{
  messages: readonly {
    seq: number;
    role: 'user' | 'assistant';
    text: string;
  }[];
  cursor: number;
  scrollFromEnd: number;
}>;
type CachedSession = {
  key: string;
  bytes: number;
  display: SessionDisplaySnapshot;
  current(): boolean;
  evict(): void;
};

type SnapshotPort = Pick<
  EmployeeAccountWorkbenchPort,
  | 'principal'
  | 'getDirectory'
  | 'subscribeDirectory'
  | 'queryReadAuthority'
  | 'sessionDisplayAuthority'
  | 'sessionKeepaliveCapacity'
>;

function normalizeCapacity(value: number) {
  return Number.isFinite(value)
    ? Math.min(MAX_CAPACITY, Math.max(0, Math.trunc(value)))
    : 0;
}

function captureDisplay(binding: SessionBinding, scrollFromEnd: number) {
  const messages: Array<SessionDisplaySnapshot['messages'][number]> = [];
  const { entries } = binding.eventSource.getSnapshot();
  let cursor = 0;
  let remaining = SNAPSHOT_BUDGET - 1024;
  let scanned = 0;
  for (
    let i = entries.length - 1;
    i >= 0 && scanned < EVENT_LIMIT;
    i--, scanned++
  ) {
    const entry = entries[i]!;
    if (entry.type !== 'event') continue;
    const { event } = entry;
    cursor ||= event.seq;
    const role = event.type === 'user/message' ? 'user' : 'assistant';
    const message =
      event.type === 'user/message'
        ? event.data
        : event.type === 'assistant/message'
          ? event.data.message
          : undefined;
    if (!message || (role === 'user' && message.source.kind !== 'user'))
      continue;
    let text = '';
    for (const block of message.content) {
      if (block.type !== 'text') continue;
      text += block.text.slice(0, 2048 - text.length);
      if (text.length >= 2048) break;
    }
    if (!text.trim()) continue;
    // Account for UTF-8, record overhead, spacing and the retained map key.
    const cost = text.length * 3 + 96;
    if (cost > remaining) break;
    remaining -= cost;
    messages.push({ role, seq: event.seq, text });
    if (messages.length === MESSAGE_LIMIT) break;
  }
  if (messages.length)
    return {
      display: { messages: messages.reverse(), cursor, scrollFromEnd },
      bytes: SNAPSHOT_BUDGET - remaining,
    };
}

/** Keep a bounded presentation tail. Native bindings own all cursors,
 * subscriptions, replay and interactive state. The cache holds no reference. */
export function bindEmployeeSessionKeepalive(
  { sessions, workspaces }: Pick<Context, 'sessions' | 'workspaces'>,
  port: SnapshotPort,
  lifetime: AbortSignal,
) {
  let capacity = normalizeCapacity(
    port.sessionKeepaliveCapacity ?? DEFAULT_SESSION_KEEPALIVE_CAPACITY,
  );
  const entries = new Map<string, CachedSession>();
  const grants = new WeakMap<AbortSignal, number>();
  const denied = new WeakSet<AbortSignal>();
  const listeners = new Set<() => void>();
  let nextGrant = 0;
  let bytes = 0;
  const publish = () => listeners.forEach((listener) => listener());
  function trim() {
    for (const entry of entries.values()) {
      if (entries.size <= capacity && bytes <= DOCUMENT_BUDGET) break;
      entry.evict();
    }
  }
  function prune() {
    for (const entry of entries.values()) if (!entry.current()) entry.evict();
  }
  function clear() {
    for (const entry of entries.values()) entry.evict();
  }

  function scope(root: AccountWorkbenchRoot) {
    const read = port.queryReadAuthority?.();
    const owner = port.sessionDisplayAuthority?.();
    if (
      lifetime.aborted ||
      root.signal.aborted ||
      denied.has(root.signal) ||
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
        !catalog.ids.some((id) => id === target.nativeSessionId)) ||
      workspaces.list
        .getSnapshot()
        .archivedSessionIds.some((id) => id === target.nativeSessionId)
    )
      return;
    if (!grants.has(root.signal)) grants.set(root.signal, ++nextGrant);
    return {
      key: JSON.stringify([
        owner.login,
        target.organizationId,
        target.workspaceId,
        target.personId,
        target.employeeInstanceId,
        employeeVersion,
        session.employeeVersionId,
        target.threadId,
        target.nativeSessionId,
        owner.hostGeneration,
        grants.get(root.signal),
      ]),
      signals: [root.signal, owner.signal, ...(read ? [read] : [])],
    };
  }

  const stop = [
    port.subscribeDirectory(prune),
    sessions.list.subscribe(prune),
    workspaces.list.subscribe(prune),
  ];
  function dispose() {
    stop.forEach((off) => off());
    clear();
    listeners.clear();
  }
  lifetime.addEventListener('abort', dispose, { once: true });
  if (lifetime.aborted) dispose();

  function read(root: AccountWorkbenchRoot) {
    const key = scope(root)?.key;
    return key ? entries.get(key) : undefined;
  }

  return {
    capture(root: AccountWorkbenchRoot, scrollFromEnd = 0) {
      const authority = scope(root);
      if (!authority || !capacity) return;
      const binding = sessions.binding(
        root.target.nativeSessionId as SessionId,
      );
      const state = binding?.session.getSnapshot();
      if (!binding || state?.openState !== 'open' || state.removed) return;
      const data = captureDisplay(binding, scrollFromEnd);
      if (!data) return;
      const { key, signals } = authority;
      entries.get(key)?.evict();
      const signal = AbortSignal.any(signals);
      const entry: CachedSession = {
        ...data,
        key,
        current: () => !signal.aborted && scope(root)?.key === key,
        evict() {
          if (entries.get(key) !== entry) return;
          signal.removeEventListener('abort', entry.evict);
          entries.delete(key);
          bytes -= entry.bytes;
          publish();
        },
      };
      if (!entry.current()) return;
      entries.set(key, entry);
      bytes += entry.bytes;
      signal.addEventListener('abort', entry.evict, { once: true });
      trim();
      publish();
    },
    get(root: AccountWorkbenchRoot) {
      return read(root)?.display;
    },
    touch(root: AccountWorkbenchRoot) {
      const entry = read(root);
      if (entry) {
        entries.delete(entry.key);
        entries.set(entry.key, entry);
      }
    },
    withdraw(root: AccountWorkbenchRoot) {
      const entry = read(root);
      denied.add(root.signal);
      entry?.evict();
    },
    authorize(root: AccountWorkbenchRoot) {
      denied.delete(root.signal);
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setCapacity(nextCapacity: number) {
      capacity = normalizeCapacity(nextCapacity);
      trim();
    },
    clear,
  };
}
