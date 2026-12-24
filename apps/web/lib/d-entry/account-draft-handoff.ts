import {
  DEntryPromptRequestIdSchema,
  DEntryDraftSkillSchema,
  EmployeeFileMentionPinSchema,
  UuidSchema,
} from '@allrice/contracts';
import { z } from 'zod';
import { AUTH_AUTHORITY_CHANNEL } from './auth-authority-broadcast';
export const accountIntentStore = 'intents';
const accountIntentDatabase = 'allrice-account-new';
export const accountDraftContinuationKey =
  'allrice:account-draft-continuation:v1';
const legacyKey = 'allrice:account-draft-handoff:v1';
const handoffKey = 'allrice:account-draft-handoff:v2';
const handoffPrefix = handoffKey + ':';
export const accountNativeDraftPrefix = 'allrice:d-entry:conversation:v1:';
export const accountDraftStorageLayout = JSON.stringify([
  handoffKey,
  legacyKey,
  accountDraftContinuationKey,
  accountNativeDraftPrefix,
  accountIntentDatabase,
  accountIntentStore,
  /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.source,
  AUTH_AUTHORITY_CHANNEL,
]);
const scopeSchema = z.object({
  workspaceId: UuidSchema,
  employeeInstanceId: UuidSchema,
  threadId: UuidSchema,
  nativeSessionId: z.string().min(1),
  employeeVersionId: UuidSchema.optional(),
  unpublished: z.boolean(),
});
const pointerSchema = scopeSchema.extend({
  id: UuidSchema,
  loginSessionId: UuidSchema,
  organizationId: UuidSchema,
  personId: UuidSchema,
  deferred: z.literal(true).optional(),
});
const continuationSchema = pointerSchema
  .pick({
    loginSessionId: true,
    organizationId: true,
    personId: true,
    workspaceId: true,
    employeeInstanceId: true,
  })
  .extend({
    operationId: UuidSchema,
    employeeVersionId: UuidSchema,
    exact: z.boolean().optional(),
    workspaceStartedAt: z.number().optional(),
    prompt: z.string().min(1).optional(),
  });
export type AccountDraftContinuation = z.infer<typeof continuationSchema>;
const filesSchema = z.array(z.custom<File>((value) => value instanceof File));
export const draftMigrationSchema = z.object({
  model: z.literal(true).optional(),
  skills: z
    .array(
      DEntryDraftSkillSchema.extend({
        revision: DEntryDraftSkillSchema.shape.revision.nullish(),
        start: z.int().nonnegative().optional(),
        end: z.int().positive().optional(),
      }),
    )
    .optional(),
  invalidReferences: z.array(z.string().min(1)).optional(),
});
const payloadSchema = z.object({
  files: filesSchema,
  deferred: z.literal(true).optional(),
  nativeDraft: z.string().optional(),
  draftStorageBaseline: z.string().optional(),
  editor: z
    .object({
      text: z.string(),
      references: z.array(
        z.object({
          source: z.string(),
          ref: z.string(),
          label: z.string(),
          clipboardText: z.string(),
          appearance: z.enum(['session', 'file', 'folder']).optional(),
          invalid: z.literal(true).optional(),
          offset: z.int().nonnegative(),
          length: z.int().positive(),
        }),
      ),
    })
    .optional(),
  submission: z
    .object({
      requestId: DEntryPromptRequestIdSchema,
      editor: z.string(),
      attachments: z.array(z.int().nonnegative()),
      preserveEditor: z.literal(true).optional(),
    })
    .optional(),
  legacySelection: draftMigrationSchema.optional(),
});
const legacyPointerSchema = pointerSchema.pick({
  id: true,
  loginSessionId: true,
  workspaceId: true,
  employeeInstanceId: true,
});
const legacyDraftSchema = z.object({
  text: z.string(),
  files: filesSchema,
  references: z
    .array(
      z.object({
        start: z.int().nonnegative(),
        end: z.int().positive(),
        invalid: z.literal(true).optional(),
        target: z.object({
          fileName: z.string(),
          pin: EmployeeFileMentionPinSchema,
        }),
      }),
    )
    .optional(),
  model: z
    .object({
      provider: z.string(),
      model: z.string(),
      reasoningEffort: z.string().optional(),
    })
    .optional(),
  operationId: UuidSchema.optional(),
  requestId: DEntryPromptRequestIdSchema.optional(),
  skills: z
    .array(
      DEntryDraftSkillSchema.extend({
        start: z.int().nonnegative(),
        end: z.int().positive(),
      }),
    )
    .optional(),
  receivedCreation: z.literal(true).optional(),
  checkingReceipt: z.literal(true).optional(),
  failure: z.enum(['create', 'check', 'retry-create', 'prepare']).optional(),
});

export type EmployeeDraftHandoffScope = z.infer<typeof scopeSchema>;
export type LegacyAccountDraftPointer = z.infer<typeof legacyPointerSchema>;
export type LegacyAccountDraft = z.infer<typeof legacyDraftSchema>;
export type EmployeeDraftHandoff = {
  files: readonly File[];
  deferred?: true;
  nativeDraft?: string;
  draftStorageBaseline?: string;
  replacePersistedDraft?: true;
  editor?: z.infer<typeof payloadSchema>['editor'];
  submission?: z.infer<typeof payloadSchema>['submission'];
  legacySelection?: z.infer<typeof payloadSchema>['legacySelection'];
  legacy?: LegacyAccountDraft & { handoffId: string };
};
export type EmployeeDraftHandoffSnapshot = EmployeeDraftHandoff & {
  scope: EmployeeDraftHandoffScope;
  pendingPrefill?: Pick<
    AccountDraftContinuation,
    'prompt' | 'workspaceStartedAt'
  >;
};
export type AccountDraftHandoffPointer = z.infer<typeof pointerSchema>;
type DraftAttachmentKey = Pick<
  AccountDraftHandoffPointer,
  'id' | 'loginSessionId' | 'workspaceId' | 'employeeInstanceId' | 'threadId'
>;
const pendingDraftDeletes = new Map<string, AccountDraftHandoffPointer>();
const pendingLegacyDeletes = new Map<string, LegacyAccountDraftPointer>();

function loginDraftPrefix(loginSessionId: string) {
  return handoffPrefix + loginSessionId.toLowerCase() + ':';
}

function scopeDraftPrefix(
  scope: AccountDraftCleanupScope & { loginSessionId: string },
) {
  const segments = [
    scope.workspaceId,
    scope.employeeInstanceId,
    scope.threadId,
  ];
  return (
    loginDraftPrefix(scope.loginSessionId) +
    segments
      .filter((part): part is string => part !== undefined)
      .map((part) => part.toLowerCase() + ':')
      .join('')
  );
}

function draftAttachmentKey(pointer: DraftAttachmentKey) {
  return scopeDraftPrefix(pointer) + pointer.id;
}

export function openAccountIntentDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = globalThis.indexedDB?.open(accountIntentDatabase, 1);
    if (!request)
      return reject(
        new DOMException('浏览器会话存储不可用。', 'NotSupportedError'),
      );
    request.onupgradeneeded = () => {
      request.result.createObjectStore(accountIntentStore);
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

async function updateDraftStore(
  update: (store: IDBObjectStore) => IDBRequest<unknown> | void,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const db = await openAccountIntentDatabase();
  try {
    signal?.throwIfAborted();
    return await new Promise<unknown>((resolve, reject) => {
      const transaction = db.transaction(accountIntentStore, 'readwrite');
      const abort = () => {
        try {
          transaction.abort();
        } catch {
          // The storage transaction may already have settled.
        }
      };
      const cleanup = () => signal?.removeEventListener('abort', abort);
      signal?.addEventListener('abort', abort, { once: true });
      transaction.onabort = () => {
        cleanup();
        reject(signal?.reason ?? transaction.error);
      };
      const read = update(transaction.objectStore(accountIntentStore));
      transaction.oncomplete = () => {
        cleanup();
        resolve(read?.result);
      };
    });
  } finally {
    db.close();
  }
}

function parsePointer<T>(raw: string | null, schema: z.ZodType<T>) {
  try {
    const parsed = schema.safeParse(JSON.parse(raw ?? 'null'));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function readPointer<T>(
  key: string,
  schema: z.ZodType<T>,
  storage?: Pick<Storage, 'getItem'>,
) {
  try {
    return parsePointer((storage ?? sessionStorage).getItem(key), schema);
  } catch {
    return undefined;
  }
}

/** A handoff or cleanup must observe the backing store before the native
 * adapter can substitute an in-memory value. */
export function captureAccountDraftStorage() {
  const prototype: Partial<Storage> = globalThis.Storage?.prototype ?? {};
  const { getItem, setItem, removeItem, key } = prototype;
  const length = Object.getOwnPropertyDescriptor(prototype, 'length')?.get;
  const readOriginal = Object.getOwnPropertyDescriptor(
    globalThis,
    'sessionStorage',
  )?.get;
  let storage: Storage | undefined;
  let accessDenied = false;
  const backing = () => {
    if (storage) return storage;
    try {
      storage = (
        readOriginal ? readOriginal.call(globalThis) : globalThis.sessionStorage
      ) as Storage | undefined;
      accessDenied = false;
      return storage;
    } catch (error) {
      accessDenied =
        error instanceof DOMException && error.name === 'SecurityError';
      throw error;
    }
  };
  try {
    backing();
  } catch {
    // The original accessor can become available after an in-memory adapter is installed.
  }
  return {
    deferredDrafts: new Set<string>(),
    accessDenied: () => accessDenied,
    getItem: (key: string) =>
      getItem
        ? getItem.call(backing(), key)
        : (backing()?.getItem(key) ?? null),
    setItem: (key: string, value: string) =>
      setItem
        ? setItem.call(backing(), key, value)
        : backing()!.setItem(key, value),
    removeItem: (key: string) =>
      removeItem ? removeItem.call(backing(), key) : backing()?.removeItem(key),
    key: (index: number) =>
      key ? key.call(backing(), index) : (backing()?.key(index) ?? null),
    get length() {
      const store = backing();
      return store && length
        ? (length.call(store) as number)
        : (store?.length ?? 0);
    },
  };
}

type AccountDraftStorage = ReturnType<typeof captureAccountDraftStorage>;
type DraftTabStorage = Pick<
  Storage,
  'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'
>;

function updateDraftPointer(
  backing: AccountDraftStorage,
  key: string,
  transform: (raw: string | null) => string | null,
) {
  const write = (
    storage: Pick<Storage, 'setItem' | 'removeItem'>,
    value: string | null,
  ) => {
    if (value === null) storage.removeItem(key);
    else storage.setItem(key, value);
  };
  try {
    const before = backing.getItem(key);
    const after = transform(before);
    if (after !== before) write(backing, after);
    // The overlay follows the backing value. It can contain an older list of
    // pointers when a previous write failed, so it never supplies this update.
    const visible = globalThis.sessionStorage;
    if (visible && visible.getItem(key) !== after) write(visible, after);
    return true;
  } catch {
    // Confirmed withdrawals also cover attachments without readable pointers.
    return backing.accessDenied();
  }
}

function updateDraftTabStorage(
  backing: AccountDraftStorage,
  update: (storage: DraftTabStorage) => void,
) {
  let cleared = true;
  for (const read of [() => backing, () => globalThis.sessionStorage]) {
    try {
      const storage = read();
      if (storage) update(storage);
    } catch {
      if (!backing.accessDenied()) cleared = false;
    }
  }
  return cleared;
}

export const readAccountDraftHandoffs = (storage?: Pick<Storage, 'getItem'>) =>
  readPointer(handoffKey, z.array(pointerSchema), storage) ?? [];

export const readAccountDraftContinuation = (
  storage?: Pick<Storage, 'getItem'>,
) => readPointer(accountDraftContinuationKey, continuationSchema, storage);

export const readLegacyAccountDraftHandoff = (
  storage?: Pick<Storage, 'getItem'>,
) => readPointer(legacyKey, legacyPointerSchema, storage);

function clearDraftContinuation(
  backing: AccountDraftStorage,
  matches: (pointer: AccountDraftContinuation) => boolean,
) {
  return updateDraftPointer(backing, accountDraftContinuationKey, (raw) => {
    const continuation = parsePointer(raw, continuationSchema);
    return continuation && matches(continuation) ? null : raw;
  });
}

export async function purgeLegacyAccountDraftHandoff(
  matches: (pointer: LegacyAccountDraftPointer) => boolean = () => true,
  backing = captureAccountDraftStorage(),
) {
  const tabCleared = updateDraftPointer(backing, legacyKey, (raw) => {
    const pointer = parsePointer(raw, legacyPointerSchema);
    if (pointer && matches(pointer)) {
      pendingLegacyDeletes.set(pointer.id, pointer);
      return null;
    }
    return raw;
  });
  const ids = [...pendingLegacyDeletes.values()]
    .filter(matches)
    .map(({ id }) => id);
  const cleared = await discardDrafts(ids.map((id) => legacyKey + ':' + id));
  if (cleared) for (const id of ids) pendingLegacyDeletes.delete(id);
  return cleared && tabCleared;
}

async function discardDrafts(keys: readonly string[]) {
  if (!keys.length) return true;
  return updateDraftStore((store) => {
    for (const key of keys) store.delete(key);
  }).then(
    () => true,
    () => false,
  );
}

async function discardHandoffPointers(
  pointers: readonly AccountDraftHandoffPointer[],
  backing: AccountDraftStorage,
) {
  const cleared = await discardDrafts(pointers.map(draftAttachmentKey));
  for (const pointer of pointers) {
    if (cleared) {
      pendingDraftDeletes.delete(pointer.id);
      backing.deferredDrafts.delete(pointer.id);
    } else pendingDraftDeletes.set(pointer.id, pointer);
  }
  return cleared;
}

function readDeferredDrafts(
  store: IDBObjectStore,
  pointers: readonly AccountDraftHandoffPointer[],
  backing: AccountDraftStorage,
  ready: (deferred: ReadonlySet<string>) => void,
) {
  const deferred = new Set(
    pointers
      .filter(({ id, deferred }) => deferred || backing.deferredDrafts.has(id))
      .map(({ id }) => id),
  );
  const unread = pointers.filter(({ id }) => !deferred.has(id));
  let remaining = unread.length;
  if (!remaining) return ready(deferred);
  for (const pointer of unread) {
    const read = store.get(draftAttachmentKey(pointer));
    read.onsuccess = () => {
      if (read.result?.deferred === true) deferred.add(pointer.id);
      if (--remaining === 0) ready(deferred);
    };
  }
}

export async function saveAccountDraftHandoffs(
  drafts: readonly {
    pointer: AccountDraftHandoffPointer;
    payload: EmployeeDraftHandoff;
  }[],
  canPublish: (pointer: AccountDraftHandoffPointer) => boolean,
  storage = captureAccountDraftStorage(),
) {
  if (!drafts.length) return;
  let before: string | null = null;
  let published: string | undefined;
  let publicationFailure: unknown;
  try {
    await updateDraftStore((store) => {
      before = storage.getItem(handoffKey);
      const existing = parsePointer(before, z.array(pointerSchema)) ?? [];
      const scopes = new Set(
        drafts.map(({ pointer }) => scopeDraftPrefix(pointer)),
      );
      const candidates = existing.filter((pointer) =>
        scopes.has(scopeDraftPrefix(pointer)),
      );
      readDeferredDrafts(store, candidates, storage, (deferred) => {
        try {
          const admitted = drafts.filter(({ pointer }) => canPublish(pointer));
          if (!admitted.length) return;
          if (storage.getItem(handoffKey) !== before)
            throw new DOMException(
              'Draft handoff changed',
              'InvalidStateError',
            );
          const replaced = new Set(
            admitted.map(({ pointer }) => scopeDraftPrefix(pointer)),
          );
          const retained = existing
            .filter((pointer) => {
              if (
                deferred.has(pointer.id) ||
                !replaced.has(scopeDraftPrefix(pointer))
              )
                return true;
              store.delete(draftAttachmentKey(pointer));
              return false;
            })
            .map((pointer) =>
              deferred.has(pointer.id)
                ? { ...pointer, deferred: true as const }
                : pointer,
            );
          for (const { pointer, payload } of admitted)
            store.put(
              { ...payload, organizationId: pointer.organizationId },
              draftAttachmentKey(pointer),
            );
          // A pointer write failure aborts the new payloads and the deletion
          // of superseded payloads together.
          const value = JSON.stringify([
            ...retained,
            ...admitted.map(({ pointer }) => pointer),
          ]);
          storage.setItem(handoffKey, value);
          published = value;
        } catch (error) {
          publicationFailure = error;
          store.transaction.abort();
        }
      });
    });
  } catch (error) {
    if (published)
      updateDraftPointer(storage, handoffKey, (raw) =>
        raw === published ? before : raw,
      );
    throw publicationFailure ?? error;
  }
}

async function readDraft(
  key: string,
  signal: AbortSignal,
  consume: boolean,
  allow?: (value: unknown) => boolean,
  defer?: (store: IDBObjectStore, payload: unknown) => void,
) {
  let retained = false;
  const value = await updateDraftStore((store) => {
    // A single transaction consumes the record even if another tab has the pointer.
    const read = store.get(key);
    if (consume)
      read.onsuccess = () => {
        if (read.result === undefined) return;
        if (allow && !allow(read.result)) {
          retained = true;
          try {
            defer?.(store, read.result);
          } catch {
            store.transaction.abort();
          }
        } else store.delete(key);
      };
    return read;
  }, signal);
  return { value, retained };
}

export function claimDraftHandoff(id: string, signal: AbortSignal) {
  const locks = globalThis.navigator?.locks;
  if (!locks) return;
  return new Promise<(() => void) | undefined>((resolve, reject) => {
    void locks
      .request(handoffPrefix + id, { ifAvailable: true }, (lock) => {
        if (!lock || signal.aborted) return resolve(undefined);
        return new Promise<void>((free) => {
          const release = () => {
            signal.removeEventListener('abort', release);
            free();
          };
          signal.addEventListener('abort', release, { once: true });
          resolve(release);
        });
      })
      .catch(reject);
  });
}

export async function consumeAccountDraftHandoff(
  pointer: DraftAttachmentKey,
  signal: AbortSignal,
  consume = true,
  allow?: (payload: EmployeeDraftHandoff) => boolean,
  deferred?: true,
  backing = captureAccountDraftStorage(),
): Promise<EmployeeDraftHandoff | undefined> {
  const { id } = pointer;
  const { deferredDrafts } = backing;
  const isDeferred = deferred || deferredDrafts.has(id);
  const permitted =
    allow &&
    ((stored: unknown) => {
      const parsed = payloadSchema.safeParse(stored);
      return (
        !parsed.success ||
        allow({ ...parsed.data, ...(isDeferred && { deferred: true }) })
      );
    });
  const attachmentKey = draftAttachmentKey(pointer);
  let value: unknown;
  let retained = false;
  let tabDeferred = false;
  try {
    ({ value, retained } = await readDraft(
      attachmentKey,
      signal,
      consume,
      permitted,
      (store, payload) => {
        deferredDrafts.add(id);
        tabDeferred =
          updateDraftPointer(backing, handoffKey, (raw) => {
            const pointers = parsePointer(raw, z.array(pointerSchema));
            if (!pointers?.some((pointer) => pointer.id === id)) return raw;
            return JSON.stringify(
              pointers.map((pointer) =>
                pointer.id === id ? { ...pointer, deferred: true } : pointer,
              ),
            );
          }) && !backing.accessDenied();
        const organization = z
          .object({ organizationId: UuidSchema })
          .safeParse(payload).data;
        store.put(
          { ...payloadSchema.parse(payload), ...organization, deferred: true },
          attachmentKey,
        );
      },
    ));
  } catch (error) {
    if (tabDeferred && !signal.aborted) return;
    throw error;
  }
  if (consume && !retained) {
    deferredDrafts.delete(id);
    updateDraftPointer(backing, handoffKey, (raw) => {
      const pointers = parsePointer(raw, z.array(pointerSchema)) ?? [];
      const remaining = pointers.filter((pointer) => pointer.id !== id);
      return remaining.length ? JSON.stringify(remaining) : null;
    });
  }
  if (retained) return;
  const payload = payloadSchema.safeParse(value);
  return payload.success
    ? { ...payload.data, ...(isDeferred && { deferred: true as const }) }
    : undefined;
}

export async function purgeDeferredAccountDraftHandoffs(
  matches: (pointer: AccountDraftHandoffPointer) => boolean,
  backing: AccountDraftStorage,
) {
  const candidates = readAccountDraftHandoffs(backing).filter(matches);
  if (!candidates.length) return;
  const result: { ids?: ReadonlySet<string> } = {};
  await updateDraftStore((store) =>
    readDeferredDrafts(store, candidates, backing, (deferred) => {
      result.ids = deferred;
    }),
  );
  const { ids } = result;
  if (ids?.size)
    await purgeAccountDraftHandoffs((pointer) => !ids.has(pointer.id), backing);
}

export async function readLegacyAccountDraft(
  id: string,
  signal: AbortSignal,
  consume = false,
  allow?: (payload: LegacyAccountDraft) => boolean,
  backing = captureAccountDraftStorage(),
) {
  const { value, retained } = await readDraft(
    legacyKey + ':' + id,
    signal,
    consume,
    allow &&
      ((stored) => {
        const parsed = legacyDraftSchema.safeParse(stored);
        return !parsed.success || allow(parsed.data);
      }),
  );
  if (retained) return;
  if (consume)
    updateDraftPointer(backing, legacyKey, (raw) =>
      parsePointer(raw, legacyPointerSchema)?.id === id ? null : raw,
    );
  const payload = legacyDraftSchema.safeParse(value);
  return payload.success ? payload.data : undefined;
}

export async function purgeAccountDraftHandoffs(
  keep?: (pointer: AccountDraftHandoffPointer) => boolean,
  backing = captureAccountDraftStorage(),
) {
  const tabCleared = updateDraftPointer(backing, handoffKey, (raw) => {
    const pointers = parsePointer(raw, z.array(pointerSchema)) ?? [];
    const retained = keep ? pointers.filter(keep) : [];
    for (const pointer of pointers)
      if (!retained.includes(pointer))
        pendingDraftDeletes.set(pointer.id, pointer);
    if (keep && pointers.length === retained.length) return raw;
    return retained.length ? JSON.stringify(retained) : null;
  });
  const pending = [...pendingDraftDeletes.values()].filter(
    (pointer) => !keep?.(pointer),
  );
  const [cleared, legacyCleared, continuationCleared] = await Promise.all([
    discardHandoffPointers(pending, backing),
    keep ? true : purgeLegacyAccountDraftHandoff(undefined, backing),
    keep ? true : clearDraftContinuation(backing, () => true),
  ]);
  return cleared && legacyCleared && continuationCleared && tabCleared;
}

export async function clearLoginDraftHandoffs(
  loginSessionId: string,
  explicitLogout = false,
  storage = captureAccountDraftStorage(),
) {
  const results = await Promise.all([
    clearDraftContinuation(
      storage,
      (pointer) => pointer.loginSessionId === loginSessionId,
    ),
    clearNativeDrafts(loginSessionId, storage),
    purgeAccountDraftHandoffs(
      (pointer) => pointer.loginSessionId !== loginSessionId,
      storage,
    ),
    purgeLegacyAccountDraftHandoff(
      (pointer) => explicitLogout || pointer.loginSessionId === loginSessionId,
      storage,
    ),
    updateDraftStore((store) => {
      const prefix = loginDraftPrefix(loginSessionId);
      store.delete(IDBKeyRange.bound(prefix, prefix + '\uffff'));
      if (explicitLogout) {
        const legacyPrefix = legacyKey + ':';
        store.delete(IDBKeyRange.bound(legacyPrefix, legacyPrefix + '\uffff'));
      }
    }).then(
      () => true,
      () => false,
    ),
  ]);
  return results.every(Boolean);
}

export type AccountDraftCleanupScope = {
  workspaceId: string;
  employeeInstanceId?: string;
  threadId?: string;
};

export async function clearOrganizationDraftHandoffs(
  loginSessionId: string,
  organizationId: string,
  storage = captureAccountDraftStorage(),
) {
  const login = loginSessionId.toLowerCase();
  const organization = organizationId.toLowerCase();
  const matches = (
    pointer: Pick<
      AccountDraftHandoffPointer,
      'loginSessionId' | 'organizationId'
    >,
  ) =>
    pointer.loginSessionId.toLowerCase() === login &&
    pointer.organizationId.toLowerCase() === organization;
  const prefix = loginDraftPrefix(login);
  const results = await Promise.all([
    clearDraftContinuation(storage, matches),
    purgeAccountDraftHandoffs((pointer) => !matches(pointer), storage),
    clearNativeDrafts(login, storage, { organizationId: organization }),
    updateDraftStore((store) => {
      const keys = store.openCursor(
        IDBKeyRange.bound(prefix, prefix + '\uffff'),
      );
      keys.onsuccess = () => {
        const cursor = keys.result;
        if (!cursor) return;
        const owner = cursor.value?.organizationId;
        if (typeof owner === 'string' && owner.toLowerCase() === organization)
          cursor.delete();
        cursor.continue();
      };
    }).then(
      () => true,
      () => false,
    ),
  ]);
  return results.every(Boolean);
}

function clearNativeDrafts(
  loginSessionId: string,
  storage: AccountDraftStorage,
  scope?: AccountDraftCleanupScope | { organizationId: string },
) {
  const prefix = accountNativeDraftPrefix + loginSessionId.toLowerCase() + '/';
  return removeNativeDrafts(storage, (key) => {
    if (!key.startsWith(prefix)) return false;
    if (!scope) return true;
    const path = key.slice(prefix.length).split('/');
    if ('organizationId' in scope)
      return (
        path.length >= 6 &&
        path[0]?.toLowerCase() === scope.organizationId.toLowerCase()
      );
    if (path.length === 2 && path[1]?.startsWith('dsh.'))
      return (
        !scope.employeeInstanceId &&
        !scope.threadId &&
        path[0]?.toLowerCase() === scope.workspaceId.toLowerCase()
      );
    const [, , workspace, employee, thread] = path;
    return (
      workspace?.toLowerCase() === scope.workspaceId.toLowerCase() &&
      (!scope.employeeInstanceId ||
        employee?.toLowerCase() === scope.employeeInstanceId.toLowerCase()) &&
      (!scope.threadId ||
        thread?.toLowerCase() === scope.threadId.toLowerCase())
    );
  });
}

function removeNativeDrafts(
  storage: AccountDraftStorage,
  matches: (key: string) => boolean,
) {
  return updateDraftTabStorage(storage, (store) => {
    for (let index = store.length - 1; index >= 0; index--) {
      const key = store.key(index);
      if (key && matches(key)) store.removeItem(key);
    }
  });
}

/** Each reopened tab checks its own account draft namespaces independently. */
export function pruneOtherLoginNativeDrafts(
  loginSessionId: string,
  storage: AccountDraftStorage,
) {
  const login = loginSessionId.toLowerCase();
  removeNativeDrafts(storage, (key) => {
    if (!key.startsWith(accountNativeDraftPrefix)) return false;
    const path = key.slice(accountNativeDraftPrefix.length).split('/');
    // The legacy iframe starts with five UUIDs. Account drafts have a login
    // before those fields, and newer ones also include the employee version.
    const accountDraft =
      (path.length === 7 || path.length === 8) &&
      UuidSchema.safeParse(path[5]).success;
    const tabView = path.length === 3 && path[2]?.startsWith('dsh.') === true;
    return (
      (accountDraft || tabView) &&
      path[0] !== login &&
      UuidSchema.safeParse(path[0]).success
    );
  });
}

export async function clearAccountDraftHandoff(
  scope?: AccountDraftCleanupScope & { loginSessionId?: string },
  storage = captureAccountDraftStorage(),
  confirmedWithdrawal = false,
) {
  if (!scope) {
    const tabCleared = updateDraftTabStorage(storage, (tab) => {
      for (const key of [handoffKey, legacyKey, accountDraftContinuationKey])
        tab.removeItem(key);
    });
    return updateDraftStore((store) => {
      // Other tabs and closed documents can leave payloads without a local pointer.
      for (const prefix of [handoffPrefix, legacyKey + ':'])
        store.delete(IDBKeyRange.bound(prefix, prefix + '\uffff'));
    }).then(
      () => {
        pendingDraftDeletes.clear();
        pendingLegacyDeletes.clear();
        storage.deferredDrafts.clear();
        return tabCleared;
      },
      () => false,
    );
  }
  const matches = (
    pointer: Pick<
      LegacyAccountDraftPointer,
      'workspaceId' | 'employeeInstanceId' | 'loginSessionId'
    >,
  ) =>
    pointer.workspaceId.toLowerCase() === scope.workspaceId.toLowerCase() &&
    (!scope.loginSessionId ||
      pointer.loginSessionId.toLowerCase() ===
        scope.loginSessionId.toLowerCase()) &&
    (!scope.employeeInstanceId ||
      pointer.employeeInstanceId.toLowerCase() ===
        scope.employeeInstanceId.toLowerCase());
  const handoffs = purgeAccountDraftHandoffs(
    (pointer) =>
      !matches(pointer) ||
      (!!scope.threadId &&
        pointer.threadId.toLowerCase() !== scope.threadId.toLowerCase()),
    storage,
  );
  const cleaned = await Promise.all([
    clearDraftContinuation(
      storage,
      (pointer) =>
        matches(pointer) &&
        (!scope.threadId ||
          pointer.operationId.toLowerCase() === scope.threadId.toLowerCase()),
    ),
    scope.loginSessionId
      ? clearNativeDrafts(scope.loginSessionId, storage, scope)
      : true,
    handoffs,
    scope.threadId ? true : purgeLegacyAccountDraftHandoff(matches, storage),
  ]);
  if (confirmedWithdrawal && scope.loginSessionId) {
    const prefix = scopeDraftPrefix({
      ...scope,
      loginSessionId: scope.loginSessionId,
    });
    const attachments = await updateDraftStore((store) => {
      store.delete(IDBKeyRange.bound(prefix, prefix + '\uffff'));
    }).then(
      () => true,
      () => false,
    );
    cleaned.push(attachments);
  }
  return cleaned.every(Boolean);
}
