import {
  DEntryPromptRequestIdSchema,
  DEntryDraftSkillSchema,
  EmployeeFileMentionPinSchema,
  loginLandingSessionParam,
  UuidSchema,
} from '@allrice/contracts';
import { z } from 'zod';
import {
  AUTH_AUTHORITY_CHANNEL,
  browserLoginReceiptCookie,
  authLoginPath,
  authStorageAreas,
  authRevocationLifetimeMs,
  broadcastAuthEpoch,
  revokedLoginSessionHeader,
} from './auth-authority-broadcast';
export const accountIntentStore = 'intents';
export const accountBlankIntentPrefix = 'allrice:account-new:';
const accountIntentDatabase = 'allrice-account-new';
export const accountDraftContinuationKey =
  'allrice:account-draft-continuation:v1';
const legacyKey = 'allrice:account-draft-handoff:v1';
const handoffKey = 'allrice:account-draft-handoff:v2';
const handoffPrefix = handoffKey + ':';
export const accountNativeDraftPrefix = 'allrice:d-entry:conversation:v1:';
export function loginDraftStorageLayout(loginPath: string) {
  return JSON.stringify([
    handoffKey,
    legacyKey,
    accountDraftContinuationKey,
    accountNativeDraftPrefix,
    accountIntentDatabase,
    accountIntentStore,
    /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.source,
    AUTH_AUTHORITY_CHANNEL,
    loginPath,
    loginLandingSessionParam,
    authStorageAreas,
    authRevocationLifetimeMs,
    browserLoginReceiptCookie,
  ]);
}

export const accountDraftStorageLayout = loginDraftStorageLayout(authLoginPath);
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
const draftLifetimeMs = 24 * 60 * 60 * 1_000;
let lastDraftSweep = -Infinity;

function expiredDraft(value: unknown, now = Date.now()) {
  if (!value || typeof value !== 'object' || !('storedAt' in value))
    return false;
  const { storedAt } = value;
  return typeof storedAt === 'number' && now - storedAt >= draftLifetimeMs;
}

function loginDraftPrefix(loginSessionId: string) {
  return handoffPrefix + loginSessionId.toLowerCase() + ':';
}

function scopeDraftPrefix(scope: Omit<DraftAttachmentKey, 'id'>) {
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

function sweepDraftHandoffs(store: IDBObjectStore, now: number) {
  for (const prefix of [handoffPrefix, legacyKey + ':']) {
    const scan = store.openCursor(IDBKeyRange.bound(prefix, prefix + '\uffff'));
    scan.onsuccess = () => {
      const cursor = scan.result;
      if (!cursor) return;
      const value: unknown = cursor.value;
      if (expiredDraft(value, now)) cursor.delete();
      else if (value && typeof value === 'object' && !('storedAt' in value))
        cursor.update({ ...value, storedAt: now });
      cursor.continue();
    };
  }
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
      const store = transaction.objectStore(accountIntentStore);
      const read = update(store);
      const now = Date.now();
      const sweep = now - lastDraftSweep >= 60_000;
      if (sweep) sweepDraftHandoffs(store, now);
      transaction.oncomplete = () => {
        if (sweep) lastDraftSweep = now;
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
    // The captured backing store may be temporarily inaccessible.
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

function draftVersionKey(pointer: AccountDraftHandoffPointer) {
  return scopeDraftPrefix(pointer) + (pointer.employeeVersionId ?? '');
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
        drafts.map(({ pointer }) => draftVersionKey(pointer)),
      );
      const candidates = existing.filter((pointer) =>
        scopes.has(draftVersionKey(pointer)),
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
            admitted.map(({ pointer }) => draftVersionKey(pointer)),
          );
          const retained = existing
            .filter((pointer) => {
              if (
                deferred.has(pointer.id) ||
                !replaced.has(draftVersionKey(pointer))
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
              { ...payload, storedAt: Date.now() },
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
  let expired = false;
  const value = await updateDraftStore((store) => {
    const read = store.get(key);
    read.onsuccess = () => {
      if (read.result === undefined) return;
      if (expiredDraft(read.result)) {
        expired = true;
        store.delete(key);
      } else if (consume) {
        if (allow && !allow(read.result)) {
          retained = true;
          try {
            defer?.(store, read.result);
          } catch {
            store.transaction.abort();
          }
        } else store.delete(key);
      }
    };
    return read;
  }, signal);
  return { value: expired ? undefined : value, retained };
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
        const stored = payload as Record<string, unknown>;
        store.put(
          { ...stored, ...payloadSchema.parse(payload), deferred: true },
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
  requestId: string,
  backing: AccountDraftStorage,
) {
  const candidates = readAccountDraftHandoffs(backing).filter(matches);
  if (!candidates.length) return;
  const retired = new Set<string>();
  await updateDraftStore((store) => {
    for (const pointer of candidates) {
      const key = draftAttachmentKey(pointer);
      const read = store.get(key);
      read.onsuccess = () => {
        const value = payloadSchema.safeParse(read.result).data;
        if (
          value?.submission?.requestId === requestId &&
          (value.deferred ||
            pointer.deferred ||
            backing.deferredDrafts.has(pointer.id))
        ) {
          store.delete(key);
          retired.add(pointer.id);
        }
      };
    }
  });
  if (!retired.size) return;
  for (const id of retired) backing.deferredDrafts.delete(id);
  updateDraftPointer(backing, handoffKey, (raw) => {
    const pointers = parsePointer(raw, z.array(pointerSchema)) ?? [];
    const remaining = pointers.filter(({ id }) => !retired.has(id));
    return remaining.length ? JSON.stringify(remaining) : null;
  });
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

/** Remove precisely the server-confirmed retired login. Keep tab pointers
 * until IndexedDB commits so an interrupted cleanup can retry a v1 record. */
export async function clearLoginDraftHandoffs(
  loginSessionId: string,
  storage = captureAccountDraftStorage(),
) {
  const login = loginSessionId.toLowerCase();
  const matches = (pointer: { loginSessionId: string }) =>
    pointer.loginSessionId.toLowerCase() === login;
  const legacy = readLegacyAccountDraftHandoff(storage);
  const legacyId = legacy && matches(legacy) ? legacy.id : undefined;
  try {
    await updateDraftStore((store) => {
      const prefix = loginDraftPrefix(login);
      store.delete(IDBKeyRange.bound(prefix, prefix + '\uffff'));
      for (const id of new Set([login, loginSessionId])) {
        const intents =
          accountBlankIntentPrefix + '[' + JSON.stringify(id) + ',';
        store.delete(IDBKeyRange.bound(intents, intents + '\uffff'));
      }
      if (legacyId) store.delete(legacyKey + ':' + legacyId);
    });
  } catch {
    return false;
  }
  const handoffs = updateDraftPointer(storage, handoffKey, (raw) => {
    const pointers = parsePointer(raw, z.array(pointerSchema));
    if (!pointers) return raw;
    const kept = pointers.filter((pointer) => {
      if (!matches(pointer)) return true;
      storage.deferredDrafts.delete(pointer.id);
      return false;
    });
    if (pointers.length === kept.length) return raw;
    return kept.length ? JSON.stringify(kept) : null;
  });
  const legacyCleared = updateDraftPointer(storage, legacyKey, (raw) => {
    const pointer = parsePointer(raw, legacyPointerSchema);
    return pointer && pointer.id === legacyId && matches(pointer) ? null : raw;
  });
  const continuation = clearDraftContinuation(storage, matches);
  const prefix = accountNativeDraftPrefix + login + '/';
  const native = updateDraftTabStorage(storage, (tab) => {
    const keys: string[] = [];
    for (let index = 0; index < tab.length; index++) {
      const key = tab.key(index);
      if (key?.startsWith(prefix)) keys.push(key);
    }
    for (const key of keys) tab.removeItem(key);
  });
  return handoffs && legacyCleared && continuation && native;
}

export async function clearLoginOnLogout(reply: Response) {
  const login = UuidSchema.safeParse(
    reply.headers.get(revokedLoginSessionHeader),
  ).data;
  if (!reply.ok || !login) return true;
  broadcastAuthEpoch('logout', undefined, login);
  return clearLoginDraftHandoffs(login);
}
