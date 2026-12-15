import {
  ApiErrorSchema,
  ClearEmployeeMemorySchema,
  MemoryReceiptQuerySchema,
  EmployeeMemoryDetailResponseSchema,
  EmployeeMemoryListSchema,
  EmployeeMemoryMutationInputSchema,
  MemoryDeleteReceiptQuerySchema,
  EmployeeMemoryWriteResponseSchema,
  MemoryAdminDetailQueryProjectionSchema,
  MemoryDetailQueryProjectionSchema,
  MemorySourceViewProjectionSchema,
  PersonalMemoryPairSchema,
  type EmployeeMemoryRecord,
  type MemoryDetailQueryProjection,
  type MemorySourceViewProjection,
} from '@allrice/contracts';
import type { z } from 'zod';
import type { BeginPageWrite } from '../d-entry/page-write-safety.js';

export type MemoryRow = Omit<EmployeeMemoryRecord, 'details'>;
export type MemoryList = z.infer<typeof EmployeeMemoryListSchema>;
export type MemoryPair = z.infer<typeof PersonalMemoryPairSchema>;
export type MemoryTarget = {
  scopeId: string;
  workspaceId: string;
  instanceId: string;
  headers: Record<string, string>;
};
/** The host binds authentication and current module qualification. Selectors
 * alone never grant source access; there is no legacy HTTP fallback. */
export type EmployeeMemorySourceReader = (
  input: MemoryDetailQueryProjection,
  signal: AbortSignal,
) => Promise<MemorySourceViewProjection>;
export type MemorySourceRead = (
  row: Pick<MemoryRow, 'id'>,
  signal: AbortSignal,
) => Promise<MemorySourceViewProjection>;
type Action = 'create' | 'edit';
type Identity = {
  fingerprint: string;
  key: string;
  uncertain: boolean;
  inFlight: number;
  cas?: { expectedRevision: number; pairDigest: string };
};
/** Page-owned, technical identity only. Never retain summary/details, credentials,
 * localStorage, or a module singleton across authenticated pages. */
export type MemoryWriteStore = Map<string, Identity>;
type DeleteReceipt = z.output<typeof MemoryDeleteReceiptQuerySchema>;
type PendingDelete = { receipt: DeleteReceipt; inFlight: boolean };
type ClearReceipt = z.output<typeof ClearEmployeeMemorySchema>;
type PendingClear = { receipt: ClearReceipt; count: number; inFlight: boolean };
type PendingMemoryWrites = {
  deletes: Map<string, PendingDelete>;
  clear?: PendingClear;
};
const pageWrites = new WeakMap<Window, Map<string, PendingMemoryWrites>>();
const ownerWrites = new WeakMap<
  MemoryWriteStore,
  Map<string, PendingMemoryWrites>
>();

function employeeWriteReceipts(target: MemoryTarget, writes: MemoryWriteStore) {
  const login = target.headers['x-allrice-expected-session-id'];
  const key =
    'allrice:memory-receipts:' +
    JSON.stringify([
      login ?? target.scopeId,
      target.headers['x-allrice-expected-viewer-id'],
      target.headers['x-allrice-organization-id'],
      target.workspaceId,
      target.instanceId,
    ]);
  const host = typeof window === 'undefined' || !login ? undefined : window;
  let scopes = host ? pageWrites.get(host) : ownerWrites.get(writes);
  if (!scopes) {
    scopes = new Map();
    if (host) pageWrites.set(host, scopes);
    else ownerWrites.set(writes, scopes);
  }
  let pending = scopes.get(key);
  if (!pending) {
    pending = { deletes: new Map() };
    scopes.set(key, pending);
    try {
      const stored = JSON.parse(host?.sessionStorage.getItem(key) ?? '{}');
      for (const value of stored.deletes ?? []) {
        const parsed = MemoryDeleteReceiptQuerySchema.safeParse(value);
        if (
          parsed.success &&
          parsed.data.workspaceId === target.workspaceId &&
          parsed.data.instanceId === target.instanceId
        )
          pending.deletes.set(parsed.data.memoryId, {
            receipt: parsed.data,
            inFlight: false,
          });
      }
      const clear = ClearEmployeeMemorySchema.safeParse(stored.clear?.receipt);
      const count = stored.clear?.count;
      if (
        clear.success &&
        clear.data.workspaceId === target.workspaceId &&
        clear.data.instanceId === target.instanceId &&
        Number.isSafeInteger(count) &&
        count >= 0
      )
        pending.clear = { receipt: clear.data, count, inFlight: false };
    } catch {
      // The document still holds original attempts if browser storage is unavailable.
    }
  }
  const records = pending;
  return {
    pending: records,
    persist() {
      if (!host) return;
      try {
        if (!records.deletes.size && !records.clear)
          host.sessionStorage.removeItem(key);
        else
          host.sessionStorage.setItem(
            key,
            JSON.stringify({
              deletes: [...records.deletes.values()].map(
                ({ receipt }) => receipt,
              ),
              clear: records.clear && {
                receipt: records.clear.receipt,
                count: records.clear.count,
              },
            }),
          );
      } catch {
        // A storage failure cannot change an operation's receipt.
      }
    },
  };
}
export const memoryUnknown = '暂时无法确认操作结果。';
export const memorySaveUnknown = '暂时无法确认保存结果。';
export const memoryReadFailed = '记忆读取失败，请重试。';
export const memorySignInRequired = '登录已失效，请重新登录。';
export const memorySourceReadFailed = '来源读取失败，请重试。';
export class MemoryClientError extends Error {
  constructor(
    message: string,
    readonly definitive = false,
    readonly reason?: string,
  ) {
    super(message);
  }
}
export class MemoryAccessLost extends MemoryClientError {
  constructor(readonly status?: number) {
    super(memoryReadFailed, true);
  }
}

async function fetchMemorySource(
  url: string,
  signal: AbortSignal,
  options: { headers?: MemoryTarget['headers'] } = {},
) {
  signal.throwIfAborted();
  const response = await fetch(url, { ...options, cache: 'no-store', signal });
  signal.throwIfAborted();
  if ([401, 403, 404].includes(response.status))
    throw new MemoryAccessLost(response.status);
  if (response.status !== 200) throw Error(memorySourceReadFailed);
  const source = MemorySourceViewProjectionSchema.parse(await response.json());
  signal.throwIfAborted();
  return source;
}

/** Bind the same session scope headers as the personal list and detail. */
export function personalEmployeeMemorySourceReader(
  requestHeaders: MemoryTarget['headers'],
): EmployeeMemorySourceReader {
  const headers = { ...requestHeaders };
  return ({ workspaceId, instanceId, memoryId }, signal) => {
    const params = new URLSearchParams({ workspaceId, instanceId });
    return fetchMemorySource(
      `/api/v1/memories/${encodeURIComponent(memoryId)}/source?${params}`,
      signal,
      { headers },
    );
  };
}

/** A real administrator keeps their own audited audience and never borrows
 * the owner's endpoint, credentials or module qualification. */
export function adminEmployeeMemorySourceReader(target: {
  organizationId: string;
  ownerId: string;
  instanceId: string;
}): MemorySourceRead {
  const scope = {
    organizationId: target.organizationId,
    ownerId: target.ownerId,
    instanceId: target.instanceId,
  };
  return async (row, signal) => {
    signal.throwIfAborted();
    const input = MemoryAdminDetailQueryProjectionSchema.parse({
      ...scope,
      memoryId: row.id,
    });
    const params = new URLSearchParams({
      ownerId: input.ownerId,
      instanceId: input.instanceId,
    });
    return fetchMemorySource(
      `/api/v1/admin/organizations/${encodeURIComponent(input.organizationId)}/employee-memories/${encodeURIComponent(input.memoryId)}/source?${params}`,
      signal,
    );
  };
}

async function rejectResponse(response: Response): Promise<never> {
  if ([401, 403, 404].includes(response.status))
    throw new MemoryAccessLost(response.status);
  const parsed = ApiErrorSchema.safeParse(
    await response.json().catch(() => null),
  );
  const error = parsed.success ? parsed.data.error : null;
  if (response.status === 409 && error?.code === 'EMPLOYEE_INSTANCE_ARCHIVED')
    throw new MemoryAccessLost();
  const details =
    response.status === 409 &&
    error?.code === 'CONFLICT' &&
    !error.retryable &&
    error.details?.domain === 'employee_memory'
      ? error.details
      : null;
  const definitive = Boolean(
    error &&
    !error.retryable &&
    response.status >= 400 &&
    response.status < 500,
  );
  throw new MemoryClientError(
    details?.reason === 'cas_conflict'
      ? '记忆已变化，请重新读取后再操作。'
      : memoryUnknown,
    definitive,
    details?.reason,
  );
}

async function digest(value: unknown) {
  const bytes = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(value)),
  );
  return Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}

export async function checkEmployeeMemoryReceipt(
  target: Omit<MemoryTarget, 'scopeId'>,
  reference: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const { workspaceId, instanceId, headers } = target;
  const response = await fetch('/api/v1/memories/check', {
    method: 'POST',
    signal,
    cache: 'no-store',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(
      MemoryReceiptQuerySchema.parse({ workspaceId, instanceId, reference }),
    ),
  });
  if (!response.ok) await rejectResponse(response);
  const result = await response.json();
  signal.throwIfAborted();
  if (
    response.status !== 200 ||
    !['applied', 'no_change'].includes(result?.status) ||
    typeof result.current !== 'boolean'
  )
    return 'unknown';
  if (result.status === 'no_change') return 'no_change';
  return result.current ? 'applied' : 'changed';
}

/** Requests bind the authenticated target at construction. A caller must discard
 * late results after scope changes; no response fabricates owner/scope echoes. */
export function employeeMemoryClient(
  target: MemoryTarget,
  writes: MemoryWriteStore,
  options: {
    readSource?: EmployeeMemorySourceReader;
    lifetimeSignal?: AbortSignal;
    assertCurrent?: () => void;
    beginWrite?: BeginPageWrite;
  } = {},
) {
  const headers = { ...target.headers };
  const sourceTarget = {
    workspaceId: target.workspaceId,
    instanceId: target.instanceId,
  };
  const sourceReader = options.readSource;
  const { pending, persist } = employeeWriteReceipts(target, writes);
  const { deletes } = pending;
  const { lifetimeSignal, assertCurrent } = options;
  const combineSignal = (signal?: AbortSignal) =>
    signal && lifetimeSignal
      ? AbortSignal.any([signal, lifetimeSignal])
      : (signal ?? lifetimeSignal);
  const check = (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    assertCurrent?.();
  };
  const query = () =>
    new URLSearchParams({
      workspaceId: target.workspaceId,
      instanceId: target.instanceId,
    });
  const path = (id: string) => `/api/v1/memories/${encodeURIComponent(id)}`;
  async function read(url: string, signal?: AbortSignal) {
    const active = combineSignal(signal);
    check(active);
    const response = await fetch(url, {
      headers,
      cache: 'no-store',
      signal: active,
    });
    check(active);
    if (response.status === 409) {
      const problem = ApiErrorSchema.safeParse(
        await response.json().catch(() => null),
      );
      check(active);
      if (
        problem.success &&
        problem.data.error.code === 'EMPLOYEE_INSTANCE_ARCHIVED'
      )
        throw new MemoryAccessLost();
      throw new MemoryClientError(
        '记忆已变化，请重新读取。',
        true,
        'cas_conflict',
      );
    }
    if ([401, 403, 404].includes(response.status))
      throw new MemoryAccessLost(response.status);
    if (response.status !== 200) throw new Error(memoryReadFailed);
    const value: unknown = await response.json();
    check(active);
    return value;
  }
  async function detail(row: Pick<MemoryRow, 'id'>, signal?: AbortSignal) {
    const value = EmployeeMemoryDetailResponseSchema.parse(
      await read(path(row.id) + '?' + query(), signal),
    );
    if (value.memory.id !== row.id) throw Error(memoryReadFailed);
    return value.memory;
  }
  async function write(
    action: Action,
    row: MemoryRow | null,
    pair?: MemoryPair,
  ) {
    check(lifetimeSignal);
    if (row && deletes.has(row.id)) throw new MemoryClientError(memoryUnknown);
    // The complete request signature identifies an intent, excluding CAS. If an
    // uncertain operation is explicitly retried after a refresh, both its key
    // AND original CAS survive. Explicitly changed content is a different
    // operation; it must not lock unrelated additions for this employee.
    const scope = await digest([
      target.scopeId,
      target.workspaceId,
      target.instanceId,
      Object.entries(headers).sort(([a], [b]) => a.localeCompare(b)),
    ]);
    const fingerprint = await digest(pair ?? { pairDigest: row?.pairDigest });
    // A tab can lose its scope during hashing. Join any write already sent,
    // while refusing to send one from a retired tab.
    check(lifetimeSignal);
    const slot = `${scope}/${action}/${row?.id ?? 'new'}/${fingerprint}`;
    let identity = writes.get(slot);
    if (!identity) {
      identity = {
        fingerprint,
        key: crypto.randomUUID(),
        uncertain: false,
        inFlight: 0,
        ...(row
          ? {
              cas: {
                expectedRevision: row.revision,
                pairDigest: row.pairDigest,
              },
            }
          : {}),
      };
      writes.set(slot, identity);
    }
    const operation = identity;
    const mutation = row
      ? EmployeeMemoryMutationInputSchema.parse({
          instanceId: target.instanceId,
          ...operation.cas,
          idempotencyKey: operation.key,
        })
      : null;
    const body =
      action === 'create'
        ? {
            workspaceId: target.workspaceId,
            instanceId: target.instanceId,
            idempotencyKey: operation.key,
            ...pair,
          }
        : { ...mutation, ...pair, reason: '本人编辑' };
    const url = row
      ? path(row.id) + '?workspaceId=' + encodeURIComponent(target.workspaceId)
      : '/api/v1/memories';
    const settle = options.beginWrite?.('memory:' + operation.key);
    let confirmed: boolean | 'recorded' = false;
    operation.inFlight += 1;
    try {
      const response = await fetch(url, {
        method: action === 'edit' ? 'PATCH' : 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: lifetimeSignal,
      });
      if (!response.ok) await rejectResponse(response);
      if (response.status !== (action === 'create' ? 201 : 200))
        throw new MemoryClientError(memoryUnknown);
      const result = EmployeeMemoryWriteResponseSchema.parse(
        await response.json(),
      );
      if (
        result.memory.state !== 'active' ||
        (action === 'create' && result.memory.revision !== 1) ||
        (row && result.memory.id !== row.id) ||
        (operation.cas &&
          result.memory.revision !== operation.cas.expectedRevision + 1) ||
        (pair &&
          (result.memory.summary !== pair.summary ||
            result.memory.details !== pair.details))
      )
        throw new MemoryClientError(memoryUnknown);
      if (writes.get(slot) === operation) writes.delete(slot);
      confirmed = 'recorded';
      return result;
    } catch (error) {
      if (error instanceof MemoryClientError && error.definitive) {
        confirmed = true;
        // A later denial/conflict cannot disprove an earlier unknown outcome.
        if (
          !operation.uncertain &&
          operation.inFlight === 1 &&
          writes.get(slot) === operation
        )
          writes.delete(slot);
        throw error;
      }
      operation.uncertain = true;
      // r1-exempt(own-text): 只比较本模块固定错误文案来选择错误显示，不读取用户、模型或服务端 message，不判断授权、不免确认；未命中仍抛错。
      if (
        (action === 'create' || action === 'edit') &&
        (!(error instanceof MemoryClientError) ||
          error.message === memoryUnknown)
      )
        throw new MemoryClientError(memorySaveUnknown);
      throw error instanceof MemoryClientError
        ? error
        : new MemoryClientError(memoryUnknown);
    } finally {
      operation.inFlight -= 1;
      settle?.(confirmed);
    }
  }

  async function reconcileDelete(
    operation: PendingDelete,
    signal?: AbortSignal,
  ) {
    const active = combineSignal(signal);
    check(active);
    if (operation.inFlight) throw new MemoryClientError(memoryUnknown);
    const { receipt } = operation;
    const settle = options.beginWrite?.('memory:' + receipt.idempotencyKey);
    let confirmed = false;
    operation.inFlight = true;
    try {
      const response = await fetch('/api/v1/memories/check', {
        method: 'POST',
        signal: active,
        cache: 'no-store',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(receipt),
      });
      if (!response.ok) await rejectResponse(response);
      const result = await response.json();
      check(active);
      if (
        result?.status !== 'applied' ||
        result?.current !== true ||
        result.operationKey !== receipt.idempotencyKey
      )
        throw new MemoryClientError(memoryUnknown);
      deletes.delete(receipt.memoryId);
      persist();
      confirmed = true;
    } finally {
      operation.inFlight = false;
      settle?.(confirmed ? 'recorded' : false);
    }
    return null;
  }

  async function remove(row: MemoryRow) {
    check(lifetimeSignal);
    const original = deletes.get(row.id);
    if (original) return reconcileDelete(original);
    const receipt = MemoryDeleteReceiptQuerySchema.parse({
      ...sourceTarget,
      memoryId: row.id,
      idempotencyKey: crypto.randomUUID(),
      expectedRevision: row.revision,
      pairDigest: row.pairDigest,
    });
    const { memoryId, workspaceId, ...mutation } = receipt;
    const settle = options.beginWrite?.('memory:' + mutation.idempotencyKey);
    const operation = { receipt, inFlight: true };
    deletes.set(memoryId, operation);
    persist();
    let outcome: boolean | 'recorded' = false;
    try {
      const response = await fetch(
        path(memoryId) + '?workspaceId=' + encodeURIComponent(workspaceId),
        {
          // The page owns this write through panel navigation. If its HTTP
          // reply is lost, only the original receipt may be checked.
          method: 'DELETE',
          keepalive: true,
          cache: 'no-store',
          headers: {
            ...headers,
            accept: 'application/json',
            'content-type': 'application/json',
          },
          body: JSON.stringify(mutation),
        },
      );
      if (!response.ok) await rejectResponse(response);
      if (response.status !== 204) {
        const result = await response.json();
        if (
          result?.status !== 'recorded' ||
          result.operationKey !== receipt.idempotencyKey
        )
          throw new MemoryClientError(memoryUnknown);
      }
      outcome = 'recorded';
    } catch (error) {
      if (error instanceof MemoryClientError && error.definitive)
        outcome = true;
      throw error instanceof MemoryClientError
        ? error
        : new MemoryClientError(memoryUnknown);
    } finally {
      operation.inFlight = false;
      if (outcome) {
        deletes.delete(memoryId);
        persist();
      }
      settle?.(outcome);
    }
    return null;
  }

  async function reconcileDeletes(signal?: AbortSignal) {
    for (const operation of deletes.values()) {
      if (operation.inFlight) continue;
      try {
        await reconcileDelete(operation, signal);
      } catch (error) {
        check(combineSignal(signal));
        if (error instanceof MemoryAccessLost) throw error;
        // A miss retains the original key and does not block authorized reads.
      }
    }
  }

  async function submitClear(
    operation: PendingClear,
    checkOnly: boolean,
    signal: AbortSignal,
  ) {
    const active = combineSignal(signal);
    check(active);
    if (operation.inFlight) throw new MemoryClientError(memoryUnknown);
    operation.inFlight = true;
    const { receipt } = operation;
    let confirmed = false;
    try {
      const response = await fetch(
        '/api/v1/memories/clear' + (checkOnly ? '?check=1' : ''),
        {
          method: 'POST',
          keepalive: !checkOnly,
          signal: checkOnly ? active : undefined,
          cache: 'no-store',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(receipt),
        },
      );
      if (!response.ok) await rejectResponse(response);
      const value = await response.json();
      if (
        response.status !== 200 ||
        value?.operationKey !== receipt.idempotencyKey ||
        !['applied', 'no_change'].includes(value.status)
      )
        throw new MemoryClientError(memoryUnknown);
      confirmed = true;
      check(active);
    } catch (error) {
      if (!checkOnly && error instanceof MemoryClientError && error.definitive)
        confirmed = true;
      throw error;
    } finally {
      operation.inFlight = false;
      if (confirmed) {
        pending.clear = undefined;
        persist();
      }
    }
  }

  return {
    hasPendingDelete: (id?: string) =>
      id ? deletes.has(id) : deletes.size > 0,
    async checkDelete(id: MemoryRow['id']) {
      const operation = deletes.get(id);
      if (operation) await reconcileDelete(operation);
    },
    async receipt(reference: string, signal: AbortSignal) {
      const active = combineSignal(signal) ?? signal;
      check(active);
      const status = await checkEmployeeMemoryReceipt(
        { ...sourceTarget, headers },
        reference,
        active,
      );
      check(active);
      return {
        applied: '已执行，结果仍然有效。',
        no_change: '原操作没有修改记忆。',
        changed: '已执行，条目后来有变化。',
        unknown: memoryUnknown,
      }[status];
    },
    async clear(
      collectionVersion: string,
      idempotencyKey: string,
      checkOnly: boolean,
      signal: AbortSignal,
      count: number,
    ) {
      check(combineSignal(signal));
      if (pending.clear) return submitClear(pending.clear, true, signal);
      if (checkOnly) return;
      if (deletes.size) throw new MemoryClientError(memoryUnknown, true);
      const receipt = ClearEmployeeMemorySchema.parse({
        ...sourceTarget,
        collectionVersion,
        idempotencyKey,
      });
      pending.clear = { receipt, count, inFlight: false };
      persist();
      return submitClear(pending.clear, false, signal);
    },
    pendingClear() {
      const operation = pending.clear;
      return (
        operation && {
          version: operation.receipt.collectionVersion,
          key: operation.receipt.idempotencyKey,
          count: operation.count,
          unknown: true,
        }
      );
    },
    async list(
      signal?: AbortSignal,
      page?: {
        search?: string;
        activeCursor?: string | null;
        pendingCursor?: string | null;
        pageVersion?: string;
      },
    ) {
      if (!page?.activeCursor && !page?.pendingCursor)
        await reconcileDeletes(signal);
      const params = query();
      for (const [key, value] of Object.entries(page ?? {}))
        if (value) params.set(key, value);
      const result = EmployeeMemoryListSchema.parse(
        await read('/api/v1/memories/manage?' + params, signal),
      );
      if (
        result.workspaceId !== target.workspaceId ||
        result.instanceId !== target.instanceId
      )
        throw Error(memoryReadFailed);
      return result;
    },
    detail,
    async source(row: Pick<MemoryRow, 'id'>, signal: AbortSignal) {
      const active = lifetimeSignal
        ? AbortSignal.any([signal, lifetimeSignal])
        : signal;
      check(active);
      if (!sourceReader) throw Error(memorySourceReadFailed);
      const input = MemoryDetailQueryProjectionSchema.parse({
        ...sourceTarget,
        memoryId: row.id,
      });
      const value = await sourceReader(input, active);
      check(active);
      return MemorySourceViewProjectionSchema.parse(value);
    },
    save: (pair: MemoryPair, row: MemoryRow | null) =>
      write(row ? 'edit' : 'create', row, PersonalMemoryPairSchema.parse(pair)),
    remove,
  };
}
