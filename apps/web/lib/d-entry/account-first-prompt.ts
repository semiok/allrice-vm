import {
  type DEntryFirstPromptSchema,
  type DEntryPromptReceipt,
  DEntryPromptReceiptSchema,
  DEntryPromptRequestIdSchema,
} from '@allrice/contracts';
import { z } from 'zod';
import type { AccountWorkbenchRoot } from './account-workbench';

export type FirstPrompt = Readonly<{
  requestId: string;
  text: string;
  phase: 'sending' | 'checking' | 'accepted' | 'failed' | 'rejected';
  checkingNoticeAt: number;
  confirmedFailure?: true;
  canDismissUnconfirmed?: true;
}>;
export const accountFirstPromptCheckingNoticeDelayMs = 4_000;
export const accountPromptRetirementNotice = '暂时无法确认任务是否取消。';
type Pending = {
  root: AccountWorkbenchRoot;
  value: FirstPrompt;
  dispatched: boolean;
  finished?: true;
  witnessed?: true;
  awaitingReceipt?: true;
  signal: AbortSignal;
  checking?: Promise<void>;
  retiring?: Promise<void>;
  forget(): void;
};

const receiptEnvelope = z.object({
  receipt: DEntryPromptReceiptSchema.nullable(),
});
type BlankPromptPhase = 'sending' | 'checking' | 'accepted' | 'retired';
type PromptReceiptAction = 'retire-unrecorded' | 'dismiss-unconfirmed';
const pendingFirstPrompt = z.object({ requestId: DEntryPromptRequestIdSchema });

export function accountFirstPromptReceiptPhase(receipt: DEntryPromptReceipt) {
  if (receipt.state === 'cancelled' || receipt.dismissedUnconfirmed) return;
  if (receipt.nativeNotAccepted) return 'rejected';
  if (receipt.state === 'failed')
    return receipt.nativeAccepted ? 'failed' : 'checking';
  if (receipt.state === 'uncertain' || receipt.state === 'recovering')
    return 'checking';
  return receipt.nativeAccepted ? 'accepted' : 'checking';
}

export function accountFirstPromptDisplayPhase(
  local: FirstPrompt | undefined,
  receipt: DEntryPromptReceipt | undefined,
) {
  if (local?.confirmedFailure) return local.phase;
  if (!receipt || (local && local.requestId !== receipt.requestId))
    return local?.phase;
  const phase = accountFirstPromptReceiptPhase(receipt);
  if (
    phase === 'checking' &&
    receipt.state !== 'uncertain' &&
    receipt.state !== 'recovering'
  )
    return local?.phase ?? phase;
  return phase ?? local?.phase;
}

export async function readAccountPromptReceipt(
  {
    threadId,
    workspaceId,
    organizationId,
    personId,
    loginSessionId,
  }: {
    threadId: string;
    workspaceId: string;
    organizationId: string;
    personId: string;
    loginSessionId: string;
  },
  requestId: string,
  signal: AbortSignal,
  {
    retireUnrecorded = false,
    dismissUnconfirmed = false,
    textProofEmployeeId,
  }: {
    retireUnrecorded?: boolean;
    dismissUnconfirmed?: boolean;
    textProofEmployeeId?: string;
  } = {},
): Promise<{
  withdrawn: boolean;
  loginRequired?: true;
  empty?: true;
  receipt?: DEntryPromptReceipt;
}> {
  const action = dismissUnconfirmed
    ? 'dismiss-unconfirmed'
    : retireUnrecorded
      ? 'retire-unrecorded'
      : undefined;
  const response = await fetch(
    '/api/v1/me/native-task-queue?' +
      new URLSearchParams({
        threadId,
        requestId,
        ...(textProofEmployeeId && {
          includeTextDigest: '1',
          employeeInstanceId: textProofEmployeeId,
        }),
        ...(action && { action }),
      }),
    {
      method: action ? 'POST' : 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
      headers: {
        'x-allrice-organization-id': organizationId,
        'x-allrice-workspace-id': workspaceId,
        'x-allrice-expected-viewer-id': personId,
        'x-allrice-expected-session-id': loginSessionId,
        'x-allrice-expected-organization-id': organizationId,
        'x-allrice-expected-workspace-id': workspaceId,
      },
    },
  );
  signal.throwIfAborted();
  if (response.status === 401) return { withdrawn: false, loginRequired: true };
  if (!response.ok) {
    const withdrawn = [403, 404, 409, 410].includes(response.status);
    if (!withdrawn && action) throw Error('prompt_retirement_unavailable');
    return { withdrawn };
  }
  const { receipt } = receiptEnvelope.parse(await response.json());
  signal.throwIfAborted();
  return {
    withdrawn: false,
    ...(receipt === null && { empty: true as const }),
    ...(receipt?.requestId === requestId && { receipt }),
  };
}

/** Track only the first native prompt of an admitted view, using the original
 * RPC identity. The POST is never replayed by this reconciliation. */
export function createAccountFirstPromptTracker(
  loginSessionId: string,
  lifetime: AbortSignal,
  blankState?: (
    root: AccountWorkbenchRoot,
    phase: BlankPromptPhase,
    requestId: string,
    replacedRequestId?: string,
  ) => void | Promise<void>,
  onLoginRequired?: () => void,
) {
  const records = new Map<AbortSignal, Pending>();
  const confirmed = new WeakMap<AbortSignal, string>();
  const retired = new WeakMap<
    AbortSignal,
    { requestId: string; outcome: 'cancelled' | 'rejected' }
  >();
  const authority = new WeakMap<AbortSignal, AbortController>();
  function owner(root: AccountWorkbenchRoot) {
    let current = authority.get(root.signal);
    if (!current) authority.set(root.signal, (current = new AbortController()));
    return current;
  }
  const listeners = new Set<() => void>();
  const publish = () => listeners.forEach((listener) => listener());
  const intentReads = new WeakMap<AbortSignal, Promise<void>>();
  function recordBlank(record: Pending, phase: BlankPromptPhase) {
    return blankState?.(record.root, phase, record.value.requestId);
  }
  function noteAcceptance(record: Pending) {
    if (get(record.root) !== record || confirmed.has(record.root.signal))
      return;
    confirmed.set(record.root.signal, record.value.requestId);
    void recordBlank(record, 'accepted');
    return true;
  }
  function retire(
    record: Pending,
    outcome: 'cancelled' | 'rejected' = 'cancelled',
  ) {
    if (get(record.root) !== record) return;
    retired.set(record.root.signal, {
      requestId: record.value.requestId,
      outcome,
    });
    if (!confirmed.has(record.root.signal)) void recordBlank(record, 'retired');
    record.forget();
  }
  function update(
    record: Pending,
    phase: FirstPrompt['phase'],
    durable = false,
  ) {
    const previous = record.value.phase;
    const confirmedFailure =
      durable && (phase === 'rejected' || phase === 'failed');
    if (
      get(record.root) !== record ||
      (previous === phase &&
        (!confirmedFailure || record.value.confirmedFailure)) ||
      previous === 'failed' ||
      (previous === 'accepted' && phase !== 'failed' && !durable)
    )
      return;
    if (phase === 'accepted' && !durable && record.awaitingReceipt) {
      if (noteAcceptance(record)) publish();
      return;
    }
    const { requestId, text, checkingNoticeAt, canDismissUnconfirmed } =
      record.value;
    record.value = {
      requestId,
      text,
      phase,
      checkingNoticeAt,
      ...(confirmedFailure && { confirmedFailure: true }),
      ...(phase === 'checking' &&
        canDismissUnconfirmed && { canDismissUnconfirmed }),
    };
    if (phase === 'accepted') noteAcceptance(record);
    else if (phase === 'checking')
      void Promise.resolve(recordBlank(record, 'checking')).catch(() => {});
    else if (phase === 'rejected') void recordBlank(record, 'retired');
    publish();
  }
  function applyReceipt(record: Pending, receipt: DEntryPromptReceipt) {
    if (receipt.requestId !== record.value.requestId) return;
    const accepted = receipt.nativeAccepted && noteAcceptance(record);
    const phase = accountFirstPromptReceiptPhase(receipt);
    const canDismissUnconfirmed =
      phase === 'checking' ? receipt.canDismissUnconfirmed : undefined;
    const dismissalChanged =
      record.value.canDismissUnconfirmed !== canDismissUnconfirmed;
    if (dismissalChanged)
      record.value = { ...record.value, canDismissUnconfirmed };
    if (!phase)
      retire(record, receipt.nativeNotAccepted ? 'rejected' : 'cancelled');
    else if (
      receipt.state === 'uncertain' ||
      receipt.state === 'recovering' ||
      (receipt.state === 'failed' && phase === 'checking')
    ) {
      record.awaitingReceipt = true;
      update(record, phase, true);
    } else if (phase !== 'checking' || record.finished) {
      if (phase !== 'checking') record.awaitingReceipt = undefined;
      update(record, phase, true);
    }
    if (accepted || dismissalChanged) publish();
  }
  function get(root: AccountWorkbenchRoot) {
    const record = records.get(root.signal);
    if (record && !record.signal.aborted) return record;
  }
  function readReceipt(
    root: AccountWorkbenchRoot,
    requestId: string,
    signal: AbortSignal,
    action?: PromptReceiptAction,
  ) {
    return readAccountPromptReceipt(
      { ...root.target, loginSessionId },
      requestId,
      signal,
      {
        retireUnrecorded: action === 'retire-unrecorded',
        dismissUnconfirmed: action === 'dismiss-unconfirmed',
      },
    ).then((result) => {
      if (result.loginRequired && !signal.aborted) tracker.retireLogin();
      return result;
    });
  }
  const tracker = {
    retireLogin() {
      onLoginRequired?.();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    read(root: AccountWorkbenchRoot) {
      return get(root)?.value;
    },
    wasAccepted(root: AccountWorkbenchRoot) {
      return confirmed.has(root.signal);
    },
    draftReceipt(root: AccountWorkbenchRoot, requestId: string) {
      if (confirmed.get(root.signal) === requestId) return 'accepted' as const;
      const retirement = retired.get(root.signal);
      if (retirement?.requestId === requestId) return retirement.outcome;
      const current = get(root)?.value;
      if (current?.requestId === requestId && current.phase === 'rejected')
        return 'rejected' as const;
    },
    readAuthority(root: AccountWorkbenchRoot) {
      return owner(root).signal;
    },
    withdraw(root: AccountWorkbenchRoot) {
      const current = owner(root);
      if (current.signal.aborted) return;
      current.abort();
      publish();
    },
    begin(root: AccountWorkbenchRoot, originalRequestId: string, text: string) {
      const requestId =
        DEntryPromptRequestIdSchema.safeParse(originalRequestId);
      const current = get(root);
      if (
        !requestId.success ||
        root.signal.aborted ||
        lifetime.aborted ||
        owner(root).signal.aborted ||
        (current && current.value.phase !== 'rejected')
      )
        return false;
      current?.forget();
      // Never evict an unresolved request to free a send slot.
      if (records.size >= 16) {
        for (const record of records.values()) {
          if (
            ['rejected', 'failed', 'accepted'].includes(record.value.phase) &&
            record.finished
          ) {
            record.forget();
            break;
          }
        }
        if (records.size >= 16) return false;
      }
      const signal = AbortSignal.any([
        lifetime,
        root.signal,
        owner(root).signal,
      ]);
      const record: Pending = {
        root,
        value: {
          requestId: requestId.data,
          text: text.slice(0, 256 * 1024),
          phase: 'sending',
          checkingNoticeAt:
            performance.now() + accountFirstPromptCheckingNoticeDelayMs,
        },
        dispatched: false,
        signal,
        forget() {
          signal.removeEventListener('abort', record.forget);
          if (records.get(root.signal) !== record) return;
          records.delete(root.signal);
          publish();
        },
      };
      records.set(root.signal, record);
      signal.addEventListener('abort', record.forget, { once: true });
      publish();
      return true;
    },
    finish(root: AccountWorkbenchRoot, requestId: string) {
      const record = get(root);
      if (record?.value.requestId !== requestId) return false;
      if (!record.dispatched) update(record, 'rejected');
      record.finished = true;
      if (record.witnessed && record.value.phase === 'accepted')
        record.forget();
      return confirmed.get(root.signal) === requestId;
    },
    observed(root: AccountWorkbenchRoot, requestId: string) {
      const record = get(root);
      if (record?.value.requestId !== requestId) return;
      record.witnessed = true;
      const accepted = noteAcceptance(record);
      // A user message proves intake. The exact task may still need a
      // terminal readback, even after the native message is visible.
      if (record.value.phase === 'checking') {
        if (accepted) publish();
        return;
      }
      update(record, 'accepted');
      if (record.finished) record.forget();
    },
    observeReceipt(root: AccountWorkbenchRoot, receipt: DEntryPromptReceipt) {
      const record = get(root);
      if (record?.dispatched) applyReceipt(record, receipt);
    },
    restore(
      root: AccountWorkbenchRoot,
      receipt: z.infer<typeof DEntryFirstPromptSchema>,
    ) {
      if (retired.get(root.signal)?.requestId === receipt.requestId) return;
      let record = get(root);
      if (
        (!record ||
          (record.finished &&
            record.value.phase === 'rejected' &&
            record.value.requestId !== receipt.requestId)) &&
        tracker.begin(root, receipt.requestId, receipt.text)
      ) {
        record = get(root);
        if (record) {
          record.dispatched = true;
          record.finished = true;
        }
      }
      if (record) {
        if (
          record.value.requestId === receipt.requestId &&
          !record.value.text &&
          receipt.text
        )
          record.value = { ...record.value, text: receipt.text };
        applyReceipt(record, receipt);
      }
    },
    restoreIntent(root: AccountWorkbenchRoot, requestId: string) {
      if (
        tracker.draftReceipt(root, requestId) ||
        !tracker.begin(root, requestId, '')
      )
        return;
      const record = get(root);
      if (!record) return;
      record.dispatched = true;
      record.finished = true;
      update(record, 'checking');
      void tracker.reconcile(root, record.signal);
    },
    async dispatch(
      root: AccountWorkbenchRoot,
      requestId: string,
      rpcId: string,
      send: () => Promise<Response>,
    ) {
      const record = get(root);
      if (!record || record.value.requestId !== requestId) return send();
      if (record.dispatched || record.value.phase === 'rejected')
        return new Response(null, { status: 409 });
      record.dispatched = true;
      try {
        const persisted = recordBlank(record, 'sending');
        if (persisted) await persisted;
        record.signal.throwIfAborted();
      } catch (error) {
        record.dispatched = false;
        update(record, 'rejected');
        throw error;
      }
      const opening = setTimeout(() => update(record, 'checking'), 1500);
      try {
        const response = await send();
        if (record.signal.aborted) return response;
        if ([400, 413, 422].includes(response.status))
          update(record, 'rejected');
        else if (response.ok) {
          const body = await response
            .clone()
            .json()
            .catch(() => undefined);
          if (
            body?.type === 'server-response' &&
            body.rpcId === rpcId &&
            body.result?.ok === true &&
            body.result.value?.accepted === true
          )
            update(record, 'accepted');
          else if (
            body?.type === 'server-response' &&
            body.rpcId === rpcId &&
            body.result?.error?.message === 'ENTRY_TASK_CANCELLED'
          )
            retire(record);
          else if (
            body?.type === 'server-response' &&
            body.rpcId === rpcId &&
            body.result?.ok === false &&
            body.result.error?.message === 'ENTRY_PROMPT_NOT_ACCEPTED'
          ) {
            update(record, 'rejected', true);
          } else if (
            body?.type === 'server-response' &&
            body.rpcId === rpcId &&
            body.result?.ok === false &&
            body.result.error?.message === 'ENTRY_INITIAL_PROMPT_UNRESOLVED'
          ) {
            const original = pendingFirstPrompt.safeParse(
              body.result.error.details,
            );
            const earlier =
              original.success && original.data.requestId !== requestId
                ? original.data.requestId
                : undefined;
            if (earlier) {
              await blankState?.(root, 'checking', earlier, requestId);
            }
            // The Worker refused this submit even when the existing request
            // belongs to another login and its ID is intentionally withheld.
            update(record, 'rejected');
            if (earlier) tracker.reconcileIntent(root, earlier);
          } else update(record, 'checking');
        } else update(record, 'checking');
        return response;
      } catch (error) {
        update(record, 'checking');
        throw error;
      } finally {
        clearTimeout(opening);
      }
    },
    reconcileIntent(root: AccountWorkbenchRoot, requestId: string) {
      const ownsAnotherPrompt = () => {
        const current = get(root);
        return (
          current &&
          (current.value.phase !== 'rejected' ||
            current.value.requestId === requestId)
        );
      };
      if (ownsAnotherPrompt() || intentReads.has(root.signal)) return;
      const signal = AbortSignal.any([
        lifetime,
        root.signal,
        owner(root).signal,
        AbortSignal.timeout(4000),
      ]);
      if (signal.aborted) return;
      const checking = readReceipt(root, requestId, signal)
        .then(async ({ withdrawn, receipt }) => {
          if (signal.aborted || ownsAnotherPrompt()) return;
          if (withdrawn) tracker.withdraw(root);
          if (!receipt) return;
          if (
            receipt.nativeAccepted &&
            accountFirstPromptReceiptPhase(receipt) !== 'checking'
          )
            await blankState?.(root, 'accepted', requestId);
          else if (
            receipt.nativeNotAccepted ||
            receipt.state === 'cancelled' ||
            receipt.dismissedUnconfirmed
          )
            await blankState?.(root, 'retired', requestId);
        })
        .catch(() => {})
        .finally(() => intentReads.delete(root.signal));
      intentReads.set(root.signal, checking);
    },
    reconcile(
      root: AccountWorkbenchRoot,
      caller: AbortSignal,
      action?: PromptReceiptAction,
    ): Promise<void> {
      const record = get(root);
      if (!record || record.value.phase !== 'checking' || caller.aborted)
        return Promise.resolve();
      if (record.retiring)
        return action ? record.retiring : record.retiring.catch(() => {});
      if (record.checking && !action) return record.checking;
      const field = action ? 'retiring' : 'checking';
      const waitForRead = action ? record.checking : undefined;
      // The tracked submission owns the read. A queue unmount or a switch to
      // another employee must not cancel a shared read for the same request.
      const checking = (async () => {
        if (waitForRead) await waitForRead;
        if (get(root) !== record || record.value.phase !== 'checking') return;
        if (
          action === 'dismiss-unconfirmed' &&
          !record.value.canDismissUnconfirmed
        )
          return;
        const signal = AbortSignal.any([
          record.signal,
          AbortSignal.timeout(4000),
        ]);
        try {
          const { withdrawn, receipt } = await readReceipt(
            root,
            record.value.requestId,
            signal,
            action,
          );
          if (signal.aborted || get(root) !== record) return;
          if (withdrawn) tracker.withdraw(root);
          else if (receipt) applyReceipt(record, receipt);
        } catch (error) {
          if (action && get(root) === record) throw error;
        }
      })().finally(() => {
        record[field] = undefined;
      });
      record[field] = checking;
      return checking;
    },
    async reconcileAfterTransport(
      root: AccountWorkbenchRoot,
      requestId: string,
    ) {
      const record = get(root);
      if (!record || record.value.requestId !== requestId) return;
      for (const delay of [0, 1_000, 2_000, 3_000]) {
        if (get(root) !== record || record.value.phase !== 'checking') return;
        if (delay) {
          await new Promise<void>((resolve) => {
            const finish = () => {
              clearTimeout(timer);
              record.signal.removeEventListener('abort', finish);
              resolve();
            };
            const timer = setTimeout(finish, delay);
            record.signal.addEventListener('abort', finish, { once: true });
          });
        }
        if (get(root) !== record || record.value.phase !== 'checking') return;
        await tracker.reconcile(root, record.signal);
      }
    },
  };
  return tracker;
}

export type AccountFirstPromptTracker = ReturnType<
  typeof createAccountFirstPromptTracker
>;
