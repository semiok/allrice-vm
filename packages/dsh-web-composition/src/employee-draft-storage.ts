import { ChatSessionSchema } from '@allrice/contracts';
import type { PageNativeThreadRegistration } from '../../../apps/web/lib/d-entry/page-messages';
import type { readEmployeeDocument } from '../../../apps/web/lib/d-entry/profile-browser';
import { findAccountWorkbenchRoot } from '../../../apps/web/lib/d-entry/account-workbench';
import type { EmployeeAccountWorkbenchPort } from './employee-account-workbench';

const conversationPrefix = 'dsh.conversation.';
const widthKey = conversationPrefix + 'contentWidth';
const managedPrefix = 'allrice:d-entry:conversation:v1:';
const sidebarPrefix = 'dsh.sidebar-right.v1.';
const currentSessionKey = 'dsh.sessions.current';
const tabViewKey = (key: string) =>
  key === currentSessionKey ||
  key === 'dsh.workspace.view.v5' ||
  key === widthKey;
const accountTabKey = (key: string) =>
  tabViewKey(key) || conversationKey(key) || key.startsWith(sidebarPrefix);
let installed = false;

const conversationKey = (key: string) =>
  key.startsWith(conversationPrefix) && key !== widthKey;

function volatileStorage(
  mapKey: (key: string) => string | undefined = (key) => key,
): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    key: (index) => Array.from(values.keys())[index] ?? null,
    getItem(key) {
      const target = mapKey(key);
      return target === undefined ? null : (values.get(target) ?? null);
    },
    setItem(key, value) {
      const target = mapKey(key);
      if (target !== undefined) values.set(target, String(value));
    },
    removeItem(key) {
      const target = mapKey(key);
      if (target !== undefined) values.delete(target);
    },
    clear: () => values.clear(),
  };
}

function browserStorage(
  name: 'localStorage' | 'sessionStorage',
  probe: string,
  mapKey?: (key: string) => string | undefined,
) {
  try {
    const storage = window[name];
    // A browser may expose the object but deny reads within this document.
    storage.getItem(probe);
    return storage;
  } catch {
    Object.defineProperty(window, name, {
      configurable: true,
      value: volatileStorage(mapKey),
    });
  }
}

function guardStorageMethods(
  local: Storage | undefined,
  session: Storage | undefined,
  mapKey: (key: string) => string | undefined,
  tabStorage?: (key: string) => boolean,
) {
  const prototype = window.Storage.prototype;
  const { getItem, setItem, removeItem, key, clear } = prototype;
  const length = Object.getOwnPropertyDescriptor(prototype, 'length')!.get!;
  type Changes = { changes: Map<string, string | null>; cleared: boolean };
  const active = new Map<Storage, Changes>();
  for (const area of [local, session])
    if (area) active.set(area, { changes: new Map(), cleared: false });
  function changesAfterWrite(
    area: Changes,
    target: string,
    value: string | null,
    write: () => void,
  ) {
    if (!area.cleared) {
      try {
        write();
        area.changes.delete(target);
        return;
      } catch {
        // A blocked write can coexist with readable persisted drafts.
      }
    }
    area.changes.set(target, value);
  }
  function nativeRead<T>(read: () => T, fallback: T): T {
    try {
      return read();
    } catch {
      return fallback;
    }
  }
  function keys(area: Storage, state: Changes) {
    const names = new Set<string>();
    if (!state.cleared) {
      const count: number = nativeRead(() => length.call(area), 0);
      for (let index = 0; index < count; index++) {
        const name = nativeRead(() => key.call(area, index), null);
        if (name !== null) names.add(name);
      }
    }
    for (const [name, value] of state.changes)
      if (value === null) names.delete(name);
      else names.add(name);
    return [...names];
  }
  function scopedGet(this: Storage, ...args: Parameters<Storage['getItem']>) {
    const [name] = args;
    const state = active.get(this);
    if (!state || typeof name !== 'string') return getItem.apply(this, args);
    const target = this === local ? mapKey(name) : name;
    if (target === undefined) return null;
    const area = this === local && tabStorage?.(name) ? session : this;
    const changes = area && active.get(area);
    if (!area || !changes) return null;
    if (changes.changes.has(target) || changes.cleared)
      return changes.changes.get(target) ?? null;
    return nativeRead(() => getItem.call(area, target), null);
  }
  function scopedSet(this: Storage, ...args: Parameters<Storage['setItem']>) {
    const [name, value] = args;
    const state = active.get(this);
    if (!state || typeof name !== 'string' || args.length < 2)
      return setItem.apply(this, args);
    const target = this === local ? mapKey(name) : name;
    if (target === undefined) return;
    const area = this === local && tabStorage?.(name) ? session : this;
    const changes = area && active.get(area);
    if (!area || !changes) return;
    changesAfterWrite(changes, target, String(value), () =>
      setItem.call(area, target, value),
    );
  }
  function scopedRemove(
    this: Storage,
    ...args: Parameters<Storage['removeItem']>
  ) {
    const [name] = args;
    const state = active.get(this);
    if (!state || typeof name !== 'string') return removeItem.apply(this, args);
    const target = this === local ? mapKey(name) : name;
    if (target === undefined) return;
    const area = this === local && tabStorage?.(name) ? session : this;
    const changes = area && active.get(area);
    if (area && changes)
      changesAfterWrite(changes, target, null, () =>
        removeItem.call(area, target),
      );
  }
  Object.defineProperties(prototype, {
    getItem: { value: scopedGet },
    setItem: { value: scopedSet },
    removeItem: { value: scopedRemove },
    key: {
      value(this: Storage, index: number) {
        const state = active.get(this);
        if (!state) return key.call(this, index);
        if (!state.cleared && !state.changes.size)
          return nativeRead(() => key.call(this, index), null);
        return keys(this, state)[index] ?? null;
      },
    },
    clear: {
      value(this: Storage) {
        const state = active.get(this);
        if (!state) return clear.call(this);
        state.changes.clear();
        state.cleared = !nativeRead(() => {
          clear.call(this);
          return true;
        }, false);
      },
    },
    length: {
      get(this: Storage) {
        const state = active.get(this);
        if (!state) return length.call(this);
        if (!state.cleared && !state.changes.size)
          return nativeRead(() => length.call(this), 0);
        return keys(this, state).length;
      },
    },
  });
  if (
    local &&
    (local.getItem !== scopedGet ||
      local.setItem !== scopedSet ||
      local.removeItem !== scopedRemove)
  )
    throw Error('Employee draft storage is unavailable');
}

/** rc.2 accesses the native Storage methods directly for draft and view state.
 * Bind those keys in this document's realm before creating the native entry. */
export function installEmployeeDraftStorage({
  scopeId,
  organizationId,
  viewerId,
  selection,
  nativeSessionId,
}: ReturnType<typeof readEmployeeDocument>) {
  if (
    installed ||
    window === parent ||
    !selection.threadId ||
    !nativeSessionId ||
    conversationPrefix + nativeSessionId === widthKey
  )
    throw Error('Employee draft storage is unavailable');

  const namespaceFor = (threadId: string) =>
    managedPrefix +
    [
      organizationId,
      viewerId,
      selection.workspaceId,
      selection.employeeInstanceId,
      threadId,
    ]
      .map((id) => id.toLowerCase())
      .join('/') +
    '/';
  const initialNamespace = namespaceFor(selection.threadId);
  const namespaces = new Map([[nativeSessionId, initialNamespace]]);
  const allowedNamespaces = new Set([initialNamespace]);
  const scoped = (key: string) =>
    (namespaces.get(key.slice(conversationPrefix.length)) ?? initialNamespace) +
    key;
  function registerDraft(receipt: PageNativeThreadRegistration) {
    if (
      !receipt ||
      receipt.scopeId !== scopeId ||
      typeof receipt.nativeSessionId !== 'string' ||
      !receipt.nativeSessionId ||
      conversationPrefix + receipt.nativeSessionId === widthKey ||
      namespaces.has(receipt.nativeSessionId)
    )
      return;
    const parsed = ChatSessionSchema.safeParse(receipt.thread);
    if (!parsed.success) return;
    const thread = parsed.data;
    if (
      thread.organizationId !== organizationId ||
      thread.ownerId !== viewerId ||
      thread.workspaceId !== selection.workspaceId ||
      (thread.employeeInstanceId ?? thread.employeeAssignmentId) !==
        selection.employeeInstanceId ||
      thread.visibility !== 'private' ||
      thread.archivedAt !== null
    )
      return;
    const namespace = namespaceFor(thread.id);
    namespaces.set(receipt.nativeSessionId, namespace);
    allowedNamespaces.add(namespace);
  }
  const mapKey = (key: string) => (conversationKey(key) ? scoped(key) : key);
  const sample = scoped(conversationPrefix + nativeSessionId);
  const storage = browserStorage('localStorage', sample, mapKey);
  const session = browserStorage('sessionStorage', managedPrefix);
  if (storage || session) guardStorageMethods(storage, session, mapKey);

  window.addEventListener(
    'storage',
    (event) => {
      if (
        !event.key ||
        event.storageArea === session ||
        (storage && event.storageArea !== storage)
      )
        return;
      if (
        conversationKey(event.key) ||
        (event.key.startsWith(managedPrefix) &&
          !Array.from(allowedNamespaces).some((namespace) =>
            event.key!.startsWith(namespace),
          ))
      )
        event.stopImmediatePropagation();
    },
    { capture: true },
  );
  installed = true;
  return {
    registerDraft,
    registerScope(nativeId: string, threadId: string) {
      if (conversationPrefix + nativeId === widthKey)
        throw Error('Employee draft storage is unavailable');
      const next = namespaceFor(threadId);
      const registered = namespaces.get(nativeId);
      if (registered && registered !== next)
        throw Error('Employee draft session changed');
      namespaces.set(nativeId, next);
      allowedNamespaces.add(next);
    },
  };
}

/** In a single account document each native draft key resolves independently.
 * Unregistered or revoked native IDs have no readable or writable storage. */
export function installAccountWorkbenchDraftStorage(
  port: Pick<
    EmployeeAccountWorkbenchPort,
    'signal' | 'principal' | 'getDirectory' | 'loginSessionId' | 'initial'
  >,
) {
  if (installed || window !== window.top)
    throw Error('Account draft storage is unavailable');
  const loginPrefix =
    managedPrefix + (port.loginSessionId ?? crypto.randomUUID()) + '/';
  const mapKey = (key: string) => {
    if (!accountTabKey(key)) return key;
    if (port.signal.aborted) return;
    const directory = port.getDirectory();
    if (!directory) return;
    if (tabViewKey(key))
      return loginPrefix + directory.workspace.workspaceId + '/' + key;
    const nativeId = key.slice(
      key.startsWith(sidebarPrefix)
        ? sidebarPrefix.length
        : conversationPrefix.length,
    );
    const selection = directory?.roots.find(
      ({ target }) => target.nativeSessionId === nativeId,
    )?.target;
    const root =
      selection &&
      findAccountWorkbenchRoot(port.principal, directory, selection);
    if (!root || root.target.nativeSessionId !== nativeId) return;
    const {
      organizationId,
      personId,
      workspaceId,
      employeeInstanceId,
      threadId,
    } = root.target;
    return (
      loginPrefix +
      [organizationId, personId, workspaceId, employeeInstanceId, threadId]
        .map((id) => id.toLowerCase())
        .join('/') +
      '/' +
      key
    );
  };
  const session =
    browserStorage('sessionStorage', managedPrefix) ?? window.sessionStorage;
  const local = browserStorage('localStorage', managedPrefix, mapKey);
  if (local) guardStorageMethods(local, session, mapKey, accountTabKey);
  if ('threadId' in port.initial) {
    const directory = port.getDirectory();
    const root =
      directory &&
      findAccountWorkbenchRoot(port.principal, directory, port.initial);
    // Upstream reads this whole-value snapshot before its first catalog
    // restore. The guarded key is local to this tab and login.
    window.localStorage.setItem(
      currentSessionKey,
      JSON.stringify(root ? { sessionId: root.target.nativeSessionId } : {}),
    );
  }
  port.signal.addEventListener(
    'abort',
    () => {
      if (port.signal.reason !== 'sign-in' && port.signal.reason !== 'denied')
        return;
      for (let index = session.length - 1; index >= 0; index--) {
        const key = session.key(index);
        if (key?.startsWith(loginPrefix)) session.removeItem(key);
      }
    },
    { once: true },
  );
  window.addEventListener(
    'storage',
    (event) => {
      const key = event.key;
      if (
        !key ||
        event.storageArea === session ||
        (local && event.storageArea !== local)
      )
        return;
      if (
        accountTabKey(key) ||
        (key.startsWith(managedPrefix) &&
          mapKey(key.slice(key.lastIndexOf('/') + 1)) !== key)
      )
        event.stopImmediatePropagation();
    },
    { capture: true },
  );
  installed = true;
}
