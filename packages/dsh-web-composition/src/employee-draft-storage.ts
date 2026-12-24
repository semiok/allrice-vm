import {
  ChatSessionSchema,
  DEntryDraftModelSchema,
  type DEntryDraftModel,
} from '@allrice/contracts';
import type { PageNativeThreadRegistration } from '../../../apps/web/lib/d-entry/page-messages';
import {
  draftMigrationSchema,
  type EmployeeDraftHandoff,
} from '../../../apps/web/lib/d-entry/account-draft-handoff';
import type { readEmployeeDocument } from '../../../apps/web/lib/d-entry/profile-browser';
import { findAccountWorkbenchRoot } from '../../../apps/web/lib/d-entry/account-workbench';
import { employeeChoice } from '../../../apps/web/app/chatflow/employee-instances';
import type { EmployeeAccountWorkbenchPort } from './employee-account-workbench';
import type { DraftInput } from '@deepseek-ai/dsh-client-ui-conversation/client';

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

function storedNativeDraft(value: unknown): DraftInput | undefined {
  if (typeof value === 'string') return value;
  if (
    !value ||
    typeof value !== 'object' ||
    !('text' in value) ||
    typeof value.text !== 'string'
  )
    return;
  if (
    'references' in value &&
    (!Array.isArray(value.references) ||
      value.references.some(
        (ref) =>
          !ref ||
          typeof ref.source !== 'string' ||
          typeof ref.ref !== 'string' ||
          !Number.isInteger(ref.offset) ||
          !Number.isInteger(ref.length),
      ))
  )
    return;
  return value as DraftInput;
}

export function readScopedNativeDraft(
  sessionId: string,
): DraftInput | undefined {
  try {
    return storedNativeDraft(
      JSON.parse(localStorage.getItem(conversationPrefix + sessionId) ?? '{}')
        .draft,
    );
  } catch {
    // A restricted document can still restore its in-memory editor snapshot.
  }
}

export function readNativeDraftValue(sessionId: string, text: string) {
  const draft = readScopedNativeDraft(sessionId);
  if (typeof draft === 'string' ? draft === text : draft?.text === text)
    return JSON.stringify(draft);
}

export function hasNewerNativeDraft(sessionId: string, draft: DraftInput) {
  return hasConflictingDraft(readScopedNativeDraft(sessionId), draft);
}

export function hasConflictingDraft(
  stored: DraftInput | undefined,
  draft: DraftInput,
) {
  if (!stored || (typeof stored !== 'string' && !stored.text)) return false;
  const contents = (value: DraftInput) =>
    typeof value === 'string'
      ? [value, []]
      : [
          value.text,
          (value.references ?? []).map((ref) => [
            ref.source,
            ref.ref,
            ref.offset,
            ref.length,
            !!ref.invalid,
          ]),
        ];
  return JSON.stringify(contents(stored)) !== JSON.stringify(contents(draft));
}

export function stageNativeDraftValue(sessionId: string, draft: DraftInput) {
  const key = conversationPrefix + sessionId;
  try {
    const previous = localStorage.getItem(key);
    const staged = JSON.stringify({ ...JSON.parse(previous ?? '{}'), draft });
    localStorage.setItem(key, staged);
    return () => {
      try {
        if (localStorage.getItem(key) !== staged) return;
        if (previous === null) localStorage.removeItem(key);
        else localStorage.setItem(key, previous);
      } catch {
        // The document may have lost access to the scoped store.
      }
    };
  } catch {
    // The browser can restrict persisted native drafts independently.
  }
}

type StoredDraftScope = {
  organizationId: string;
  personId: string;
  workspaceId: string;
  employeeInstanceId: string;
  threadId: string;
  employeeVersionId?: string;
};

function accountDraftKey(
  loginSessionId: string | undefined,
  scope: StoredDraftScope,
  slot: string,
) {
  if (!loginSessionId || !scope.employeeVersionId) return;
  return (
    managedPrefix +
    [
      loginSessionId.toLowerCase(),
      scope.organizationId.toLowerCase(),
      scope.personId.toLowerCase(),
      scope.workspaceId.toLowerCase(),
      scope.employeeInstanceId.toLowerCase(),
      scope.threadId.toLowerCase(),
      scope.employeeVersionId.toLowerCase(),
      slot,
    ].join('/')
  );
}

/** Read the backing values before guards can overlay an in-memory edit. */
export function readDraftStorageBaseline(
  login: string,
  scope: StoredDraftScope,
  storage: Pick<Storage, 'getItem'>,
) {
  const checkpointKey = accountDraftKey(login, scope, 'editor-checkpoint');
  const nativeKey = accountDraftKey(
    login,
    scope,
    conversationPrefix + scope.threadId,
  );
  if (!checkpointKey || !nativeKey) return;
  try {
    const native = JSON.parse(storage.getItem(nativeKey) ?? '{}')?.draft;
    return JSON.stringify([storage.getItem(checkpointKey), native ?? null]);
  } catch {
    // Fall back to preserving an editor whose contents cannot be compared.
  }
}

export function readDraftCheckpoint(
  login: string | undefined,
  scope: StoredDraftScope,
): DraftInput | undefined {
  const key = accountDraftKey(login, scope, 'editor-checkpoint');
  if (!key) return;
  try {
    return storedNativeDraft(JSON.parse(sessionStorage.getItem(key) ?? 'null'));
  } catch {
    // Draft storage can be blocked.
  }
}

export function writeDraftCheckpoint(
  login: string | undefined,
  scope: StoredDraftScope,
  draft?: string,
) {
  const key = accountDraftKey(login, scope, 'editor-checkpoint');
  if (!key) return;
  try {
    if (draft) sessionStorage.setItem(key, draft);
    else sessionStorage.removeItem(key);
  } catch {
    // The scoped native storage may still be available.
  }
}

export function readDraftModelSelection(
  login: string | undefined,
  scope: StoredDraftScope,
) {
  const key = accountDraftKey(login, scope, 'model-selection');
  if (!key) return;
  try {
    return DEntryDraftModelSchema.safeParse(
      JSON.parse(sessionStorage.getItem(key) ?? 'null'),
    ).data;
  } catch {
    // Draft storage can be blocked.
  }
}

export function writeDraftModelSelection(
  login: string | undefined,
  scope: StoredDraftScope,
  model: DEntryDraftModel,
) {
  const key = accountDraftKey(login, scope, 'model-selection');
  if (!key) return;
  try {
    sessionStorage.setItem(key, JSON.stringify(model));
  } catch {
    // The model selection is also held by the current browser document.
  }
}

export function readDraftMigration(
  login: string | undefined,
  scope: StoredDraftScope,
) {
  const key = accountDraftKey(login, scope, 'migration');
  if (!key) return;
  try {
    const value = draftMigrationSchema.safeParse(
      JSON.parse(sessionStorage.getItem(key) ?? 'null'),
    );
    if (value.success) return value.data;
  } catch {
    // Draft storage can be blocked.
  }
}

export function writeDraftMigration(
  login: string | undefined,
  scope: StoredDraftScope,
  migration?: EmployeeDraftHandoff['legacySelection'],
) {
  const key = accountDraftKey(login, scope, 'migration');
  if (!key) return;
  try {
    if (
      migration?.model ||
      migration?.skills?.length ||
      migration?.invalidReferences?.length
    )
      sessionStorage.setItem(key, JSON.stringify(migration));
    else sessionStorage.removeItem(key);
  } catch {
    // Draft storage can be blocked.
  }
}

export function accountDraftSubmission(
  loginSessionId: string | undefined,
  scope: StoredDraftScope,
) {
  const key = accountDraftKey(loginSessionId, scope, 'submission');
  return {
    read() {
      if (!key) return;
      try {
        const value = JSON.parse(sessionStorage.getItem(key) ?? 'null');
        if (
          typeof value?.requestId === 'string' &&
          typeof value.editor === 'string'
        )
          return {
            requestId: value.requestId as string,
            editor: value.editor as string,
            ...(value.preserveEditor === true && {
              preserveEditor: true as const,
            }),
          };
      } catch {
        /* Draft storage can be blocked. */
      }
    },
    write(submission?: {
      requestId: string;
      editor: string;
      preserveEditor?: true;
    }) {
      if (!key) return;
      try {
        if (submission) sessionStorage.setItem(key, JSON.stringify(submission));
        else sessionStorage.removeItem(key);
      } catch {
        /* Draft storage can be blocked. */
      }
    },
  };
}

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
    | 'signal'
    | 'principal'
    | 'getDirectory'
    | 'subscribeDirectory'
    | 'loginSessionId'
    | 'withdrawnDraftScope'
    | 'initial'
  >,
) {
  if (installed || window !== window.top)
    throw Error('Account draft storage is unavailable');
  const loginPrefix =
    managedPrefix +
    (port.loginSessionId ?? crypto.randomUUID()).toLowerCase() +
    '/';
  const session =
    browserStorage('sessionStorage', managedPrefix) ?? window.sessionStorage;
  const migrated = new Set<string>();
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
    const currentVersion = employeeChoice(
      directory.workspace,
      employeeInstanceId,
    )?.currentVersion.id;
    if (!currentVersion) return;
    const prefix =
      loginPrefix +
      [organizationId, personId, workspaceId, employeeInstanceId, threadId]
        .map((id) => id.toLowerCase())
        .join('/') +
      '/';
    const scoped =
      prefix +
      currentVersion.toLowerCase() +
      '/' +
      (conversationKey(key) ? conversationPrefix + threadId : key);
    if (!migrated.has(scoped)) {
      migrated.add(scoped);
      const row = directory.workspace.sessions.find(
        ({ id }) => id === threadId,
      );
      if (
        row?.employeeVersionId === currentVersion &&
        !row.awaitingFirstPrompt
      ) {
        try {
          const previous = session.getItem(prefix + key);
          if (previous !== null && session.getItem(scoped) === null)
            session.setItem(scoped, previous);
          session.removeItem(prefix + key);
        } catch {
          // The browser may restrict persistent storage for this document.
        }
      }
    }
    return scoped;
  };
  const local = browserStorage('localStorage', managedPrefix, mapKey);
  if (local) guardStorageMethods(local, session, mapKey, accountTabKey);
  const employeeVersions = () =>
    new Map(
      port
        .getDirectory()
        ?.workspace.employees.map((employee) => [
          (employee.instanceId ?? employee.id).toLowerCase(),
          employee.currentVersion.id,
        ]),
    );
  let versions = employeeVersions();
  const offDirectory = port.subscribeDirectory(() => {
    // Document retirement clears the directory before notifying its listeners.
    // Only a live directory can withdraw an employee's stored drafts.
    if (port.signal.aborted || !port.getDirectory()) return;
    const next = employeeVersions();
    const retired = new Set(
      [...versions].flatMap(([id, version]) =>
        next.get(id) === version ? [] : [id],
      ),
    );
    versions = next;
    if (!retired.size) return;
    for (let index = session.length - 1; index >= 0; index--) {
      const key = session.key(index);
      if (
        key?.startsWith(loginPrefix) &&
        retired.has(
          key.slice(loginPrefix.length).split('/')[3]?.toLowerCase() ?? '',
        )
      )
        session.removeItem(key);
    }
  });
  port.signal.addEventListener('abort', offDirectory, { once: true });
  const initial =
    'threadId' in port.initial
      ? findAccountWorkbenchRoot(
          port.principal,
          port.getDirectory(),
          port.initial,
        )
      : undefined;
  // Only an authorized initial root may be auto-restored by the native catalog.
  // A new-session entry will open its own root after claiming the intent.
  window.localStorage.setItem(
    currentSessionKey,
    JSON.stringify(
      initial ? { sessionId: initial.target.nativeSessionId } : {},
    ),
  );
  port.signal.addEventListener(
    'abort',
    () => {
      if (port.signal.reason !== 'sign-in' && port.signal.reason !== 'denied')
        return;
      const scope = port.withdrawnDraftScope;
      for (let index = session.length - 1; index >= 0; index--) {
        const key = session.key(index);
        if (!key?.startsWith(loginPrefix)) continue;
        if (scope) {
          const [, , workspace, employee, thread] = key
            .slice(loginPrefix.length)
            .split('/');
          if (
            workspace?.toLowerCase() !== scope.workspaceId.toLowerCase() ||
            (scope.employeeInstanceId &&
              employee?.toLowerCase() !==
                scope.employeeInstanceId.toLowerCase()) ||
            (scope.threadId &&
              thread?.toLowerCase() !== scope.threadId.toLowerCase())
          )
            continue;
        }
        session.removeItem(key);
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
