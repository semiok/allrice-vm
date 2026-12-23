import {
  DEntryPromptRequestIdSchema,
  DEntryDraftSkillSchema,
  EmployeeFileMentionPinSchema,
  UuidSchema,
} from '@allrice/contracts';
import { z } from 'zod';
export const accountIntentStore = 'intents';
const legacyKey = 'allrice:account-draft-handoff:v1';
const handoffKey = 'allrice:account-draft-handoff:v2';
const handoffPrefix = handoffKey + ':';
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
  nativeDraft: z.string().optional(),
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
  editor?: z.infer<typeof payloadSchema>['editor'];
  submission?: z.infer<typeof payloadSchema>['submission'];
  legacySelection?: z.infer<typeof payloadSchema>['legacySelection'];
  legacy?: LegacyAccountDraft & { handoffId: string };
};
export type EmployeeDraftHandoffSnapshot = EmployeeDraftHandoff & {
  scope: EmployeeDraftHandoffScope;
};
export type AccountDraftHandoffPointer = z.infer<typeof pointerSchema>;

export function openAccountIntentDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = globalThis.indexedDB?.open('allrice-account-new', 1);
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

function readPointer<T>(key: string, schema: z.ZodType<T>) {
  try {
    const parsed = schema.safeParse(
      JSON.parse(sessionStorage.getItem(key) ?? 'null'),
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export const readAccountDraftHandoffs = () =>
  readPointer(handoffKey, z.array(pointerSchema)) ?? [];

export const readLegacyAccountDraftHandoff = () =>
  readPointer(legacyKey, legacyPointerSchema);

export function purgeLegacyAccountDraftHandoff() {
  const pointer = readLegacyAccountDraftHandoff();
  removePointer(legacyKey);
  if (pointer) return discardDrafts([legacyKey + ':' + pointer.id]);
}

function removePointer(key: string) {
  try {
    sessionStorage.removeItem(key);
  } catch {
    // The attachment store can be available even if session storage is blocked.
  }
}

function discardDrafts(keys: readonly string[]) {
  if (!keys.length) return;
  return updateDraftStore((store) => {
    for (const key of keys) store.delete(key);
  }).catch(() => {});
}

export async function saveAccountDraftHandoffs(
  drafts: readonly {
    pointer: AccountDraftHandoffPointer;
    payload: EmployeeDraftHandoff;
  }[],
  canPublish: (pointer: AccountDraftHandoffPointer) => boolean,
) {
  if (!drafts.length) return;
  await updateDraftStore((store) => {
    for (const { pointer, payload } of drafts)
      store.put(payload, handoffPrefix + pointer.id);
  });
  const pointers = drafts.map(({ pointer }) => pointer).filter(canPublish);
  if (pointers.length) {
    try {
      const kept = new Set(pointers.map(({ id }) => id));
      const replaced = new Set(pointers.map(({ threadId }) => threadId));
      const existing = readAccountDraftHandoffs();
      const obsolete = existing.filter(
        ({ threadId, deferred }) => !deferred && replaced.has(threadId),
      );
      const retained = existing.filter(
        (pointer) => !obsolete.includes(pointer),
      );
      sessionStorage.setItem(
        handoffKey,
        JSON.stringify([...retained, ...pointers]),
      );
      await discardDrafts(
        [
          ...obsolete,
          ...drafts.flatMap(({ pointer }) =>
            kept.has(pointer.id) ? [] : [pointer],
          ),
        ].map(({ id }) => handoffPrefix + id),
      );
      return;
    } catch {
      // Without the tab-local pointer the payload cannot be recovered.
    }
  }
  await discardDrafts(drafts.map(({ pointer }) => handoffPrefix + pointer.id));
}

async function readDraft(
  key: string,
  signal: AbortSignal,
  consume: boolean,
  allow?: (value: unknown) => boolean,
) {
  let retained = false;
  const value = await updateDraftStore((store) => {
    // A single transaction consumes the record even if another tab has the pointer.
    const read = store.get(key);
    if (consume)
      read.onsuccess = () => {
        if (allow && !allow(read.result)) retained = true;
        else store.delete(key);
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
  id: string,
  signal: AbortSignal,
  consume = true,
  allow?: (payload: EmployeeDraftHandoff) => boolean,
  deferred?: true,
) {
  const { value, retained } = await readDraft(
    handoffPrefix + id,
    signal,
    consume,
    allow &&
      ((stored) => {
        const parsed = payloadSchema.safeParse(stored);
        return (
          !parsed.success ||
          allow({ ...parsed.data, ...(deferred && { deferred }) })
        );
      }),
  );
  if (consume) {
    try {
      const pointers = readAccountDraftHandoffs();
      const remaining = retained
        ? pointers.map((pointer) =>
            pointer.id === id ? { ...pointer, deferred: true } : pointer,
          )
        : pointers.filter((pointer) => pointer.id !== id);
      if (remaining.length)
        sessionStorage.setItem(handoffKey, JSON.stringify(remaining));
      else removePointer(handoffKey);
    } catch {
      // The record remains subject to its tab and authorization checks.
    }
  }
  if (retained) return;
  const payload = payloadSchema.safeParse(value);
  return payload.success
    ? { ...payload.data, ...(deferred && { deferred }) }
    : undefined;
}

export async function readLegacyAccountDraft(
  id: string,
  signal: AbortSignal,
  consume = false,
  allow?: (payload: LegacyAccountDraft) => boolean,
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
  if (consume && readLegacyAccountDraftHandoff()?.id === id)
    removePointer(legacyKey);
  const payload = legacyDraftSchema.safeParse(value);
  return payload.success ? payload.data : undefined;
}

export function purgeAccountDraftHandoffs(
  keep?: (pointer: AccountDraftHandoffPointer) => boolean,
) {
  const pointers = readAccountDraftHandoffs();
  const retained = keep ? pointers.filter(keep) : [];
  try {
    if (retained.length)
      sessionStorage.setItem(handoffKey, JSON.stringify(retained));
    else removePointer(handoffKey);
  } catch {
    // Discard matching payloads even if session storage is read-only.
  }
  const legacy = !keep && readLegacyAccountDraftHandoff();
  if (!keep) removePointer(legacyKey);
  return discardDrafts([
    ...pointers
      .filter((pointer) => !retained.includes(pointer))
      .map(({ id }) => handoffPrefix + id),
    ...(legacy ? [legacyKey + ':' + legacy.id] : []),
  ]);
}

export async function clearAccountDraftHandoff(scope?: {
  workspaceId: string;
  employeeInstanceId?: string;
  threadId?: string;
}) {
  if (!scope) {
    await purgeAccountDraftHandoffs();
    return;
  }
  const matches = (pointer: LegacyAccountDraftPointer) =>
    pointer.workspaceId === scope.workspaceId &&
    (!scope.employeeInstanceId ||
      pointer.employeeInstanceId === scope.employeeInstanceId);
  const legacy = readLegacyAccountDraftHandoff();
  await Promise.all([
    purgeAccountDraftHandoffs(
      (pointer) =>
        !matches(pointer) ||
        (!!scope.threadId && pointer.threadId !== scope.threadId),
    ),
    legacy && !scope.threadId && matches(legacy)
      ? purgeLegacyAccountDraftHandoff()
      : undefined,
  ]);
}
