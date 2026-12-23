import { UuidSchema } from '@allrice/contracts';
import { z } from 'zod';
import type { EmployeeDraftHandoff } from '../../../../packages/dsh-web-composition/src/employee-session-draft';
import {
  draftReferenceSchema,
  draftSkillSpanSchema,
} from '../../../../packages/dsh-web-composition/src/employee-draft-references';

export const accountIntentStore = 'intents';
const handoffKey = 'allrice:account-draft-handoff:v1';
const handoffPrefix = handoffKey + ':';
const pointerSchema = z.object({
  id: UuidSchema,
  loginSessionId: UuidSchema,
  workspaceId: UuidSchema,
  employeeInstanceId: UuidSchema,
});
const draftSchema = z.object({
  text: z.string(),
  references: z.array(draftReferenceSchema).optional(),
  skills: z.array(draftSkillSpanSchema).optional(),
  files: z.array(z.custom<File>((value) => value instanceof File)),
  model: z
    .object({
      label: z.string(),
      key: z.string().optional(),
      provider: z.string(),
      model: z.string(),
      reasoningEffort: z.string().optional(),
    })
    .optional(),
  operationId: UuidSchema.optional(),
  requestId: z.string().min(1).optional(),
  receivedCreation: z.literal(true).optional(),
  checkingReceipt: z.literal(true).optional(),
  failure: z.enum(['create', 'check', 'retry-create', 'prepare']).optional(),
});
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
) {
  const db = await openAccountIntentDatabase();
  try {
    return await new Promise<unknown>((resolve, reject) => {
      const transaction = db.transaction(accountIntentStore, 'readwrite');
      transaction.onabort = () => reject(transaction.error);
      const read = update(transaction.objectStore(accountIntentStore));
      transaction.oncomplete = () => resolve(read?.result);
    });
  } finally {
    db.close();
  }
}

export function readAccountDraftHandoff() {
  try {
    return pointerSchema.parse(
      JSON.parse(sessionStorage.getItem(handoffKey) ?? 'null'),
    );
  } catch {
    return undefined;
  }
}

function removePointer() {
  try {
    sessionStorage.removeItem(handoffKey);
  } catch {
    // The attachment store can be available even if session storage is blocked.
  }
}

function discardDraft(id: string) {
  return updateDraftStore((store) => {
    store.delete(handoffPrefix + id);
  }).catch(() => {});
}

export async function saveAccountDraftHandoff(
  pointer: AccountDraftHandoffPointer,
  draft: EmployeeDraftHandoff,
  canPublish: () => boolean,
) {
  await updateDraftStore((store) => {
    store.put(draft, handoffPrefix + pointer.id);
  });
  if (canPublish()) {
    try {
      sessionStorage.setItem(handoffKey, JSON.stringify(pointer));
      return;
    } catch {
      // Without the tab-local pointer the payload cannot be recovered.
    }
  }
  await discardDraft(pointer.id);
}

export async function consumeAccountDraftHandoff(id: string) {
  removePointer();
  const key = handoffPrefix + id;
  const stored = await updateDraftStore((store) => {
    // A single transaction consumes the record even if another tab has the pointer.
    const read = store.get(key);
    store.delete(key);
    return read;
  });
  const draft = draftSchema.safeParse(stored);
  return draft.success ? draft.data : undefined;
}

export function purgeAccountDraftHandoff() {
  const pointer = readAccountDraftHandoff();
  removePointer();
  if (pointer) return discardDraft(pointer.id);
}

export function clearAccountDraftHandoff() {
  removePointer();
  return updateDraftStore((store) => {
    store.delete(IDBKeyRange.bound(handoffPrefix, handoffPrefix + '\uffff'));
  }).catch(() => {});
}
