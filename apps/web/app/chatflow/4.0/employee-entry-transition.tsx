'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import {
  DEntrySelectionInputSchema,
  accountFirstEntryResult,
  accountPreparationResult,
  type DEntrySelectionInput,
} from '@allrice/contracts';
import { warmPublicProfileAssets } from '../../../lib/d-entry/public-profile-warmup';
import { waitForPrewarmPoll } from '../../../lib/d-entry/entry-client';
import { EntryStatus } from './employee-entry-status';
import styles from './employee-native-page.module.css';

const subscribeToPortal = () => () => {};
const browserHasPortal = () =>
  typeof document !== 'undefined' && !!document.body;
const serverHasPortal = () => false;

// Browser prepare timeout (13s) sits 1s above Next.js proxy observation (12s,
// covering Worker 8s long-poll + re-auth + RTT) so proxy timeouts surface first.
export const accountPrepareRequestTimeoutMs = 13_000;
// Adaptive retry threshold (Opus P1-5): only a 'preparing' reply that actually
// held the connection >= 5s (genuine Worker 8s long poll) re-polls after 250ms.
// Immediate replies (< 5s, e.g. newly created attempt, Worker version skew, or
// transient errors) back off 1s -> 2s -> 3s to avoid 4 req/s polling storms.
const accountLongPollObservedThresholdMs = 5_000;
const accountLongPollNextDelayMs = 250;
const accountShortReplyBackoffMs = [1_000, 2_000, 3_000] as const;

type EntryClientTimingPhase =
  | 'first-prepare-start'
  | 'prepare-settled'
  | 'create-start'
  | 'navigate-to-account';

function readNavigationTiming() {
  try {
    const entry = performance.getEntriesByType?.('navigation')?.[0] as
      PerformanceNavigationTiming | undefined;
    if (!entry) return {};
    return {
      ...(Number.isFinite(entry.responseStart) && {
        ssrResponseStartMs: Math.round(entry.responseStart),
      }),
      ...(Number.isFinite(entry.responseEnd) && {
        ssrResponseEndMs: Math.round(entry.responseEnd),
      }),
      ...(Number.isFinite(entry.domInteractive) && {
        domInteractiveMs: Math.round(entry.domInteractive),
      }),
    };
  } catch {
    return {};
  }
}

function recordEntryClientTiming(
  flow: 'account-first-entry' | 'account-opening',
  phase: EntryClientTimingPhase,
  details: Record<string, number | string | boolean | undefined>,
) {
  try {
    performance.mark?.(`allrice:${flow}:${phase}`);
  } catch {
    // Performance marks are best-effort diagnostics only.
  }
  try {
    console.info(
      '[d-entry.client-timing]',
      JSON.stringify({
        flow,
        phase,
        atNavMs: Math.round(performance.now()),
        atEpochMs: Date.now(),
        ...details,
      }),
    );
  } catch {
    // Logging must never interfere with entry transitions.
  }
}

export function EmployeeEntryTransition({ children }: { children: ReactNode }) {
  const canPortal = useSyncExternalStore(
    subscribeToPortal,
    browserHasPortal,
    serverHasPortal,
  );
  // rc.2 Modal portals to document.body. Keep the waiting copy visible through
  // SSR and hydration, then give browser focus and keyboard ownership to Modal.
  const content = <div data-employee-transition>{children}</div>;
  if (!canPortal) return <div className={styles.transition}>{content}</div>;
  return (
    <Modal
      open
      headless
      title="打开员工工作台"
      className={styles.transition}
      onClose={() => {}}
    >
      {content}
    </Modal>
  );
}

function useAccountAssetWarmup(urls: readonly string[] | undefined) {
  const current = useRef<AbortController | null>(null);
  const stop = useCallback(() => {
    current.current?.abort();
    current.current = null;
  }, []);
  useEffect(() => {
    window.addEventListener('pagehide', stop);
    return () => {
      window.removeEventListener('pagehide', stop);
      stop();
    };
  }, [stop]);
  const warm = useCallback(() => {
    if (!urls?.length || current.current) return;
    const controller = new AbortController();
    current.current = controller;
    // The pending navigation leaves this document active until it commits.
    // Fill the normal HTTP cache while the account request starts the VM.
    void warmPublicProfileAssets(urls, controller.signal);
  }, [urls]);
  return { warm, stop };
}

export type AccountPreparationPollSample = {
  pollCount: number;
  elapsedMs: number;
  state: string;
  nextDelayMs?: number;
};

export async function waitForAccountPreparation<T extends { state: string }>(
  read: (retry: boolean) => Promise<T | undefined>,
  signal: AbortSignal,
  retry: boolean,
  onPoll?: (sample: AccountPreparationPollSample) => void,
) {
  const connectionBudgetMs = 310_000;
  let deadline = performance.now() + connectionBudgetMs;
  let backoffIndex = 0;
  let pollCount = 0;
  let requestRetry = retry;
  for (;;) {
    pollCount += 1;
    const startedAt = performance.now();
    const next = await read(requestRetry);
    signal.throwIfAborted();
    const elapsedMs = Math.max(0, performance.now() - startedAt);
    requestRetry = false;
    if (next && next.state !== 'preparing') {
      onPoll?.({ pollCount, elapsedMs, state: next.state });
      return next;
    }
    // A live Worker can keep an account queued for memory. The deadline
    // applies to loss of contact, so a confirmed queue state renews it.
    if (next) deadline = performance.now() + connectionBudgetMs;
    if (performance.now() >= deadline)
      throw Error('Account preparation connection unavailable');
    let delayMs: number;
    if (next && elapsedMs >= accountLongPollObservedThresholdMs) {
      delayMs = accountLongPollNextDelayMs;
      backoffIndex = 0;
    } else {
      delayMs =
        accountShortReplyBackoffMs[
          Math.min(backoffIndex, accountShortReplyBackoffMs.length - 1)
        ]!;
      backoffIndex += 1;
    }
    onPoll?.({
      pollCount,
      elapsedMs,
      state: next ? next.state : 'unavailable',
      nextDelayMs: delayMs,
    });
    await waitForPrewarmPoll(delayMs, signal);
  }
}

async function readAccountReply<T>(
  response: Response,
  schema: { parse(value: unknown): T },
  signal: AbortSignal,
) {
  let body: string;
  try {
    body = await response.text();
  } catch {
    signal.throwIfAborted();
    return;
  }
  signal.throwIfAborted();
  return schema.parse(JSON.parse(body));
}

export function EmployeeAccountOpening({
  href,
  selection,
  organizationId,
  sessionId,
  startupAssets,
}: {
  href: string;
  selection: DEntrySelectionInput & { threadId: string };
  organizationId: string;
  sessionId: string;
  startupAssets?: readonly string[];
}) {
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const { warm, stop } = useAccountAssetWarmup(startupAssets);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const effectStartedAt = performance.now();
    let firstPrepareStartedAt: number | undefined;
    async function prepare(retry = false) {
      if (firstPrepareStartedAt === undefined) {
        firstPrepareStartedAt = performance.now();
        recordEntryClientTiming('account-opening', 'first-prepare-start', {
          attempt,
          mountToFirstRequestMs: Math.round(
            Math.max(0, firstPrepareStartedAt - effectStartedAt),
          ),
          ...readNavigationTiming(),
        });
      }
      const timeout = AbortSignal.timeout(accountPrepareRequestTimeoutMs);
      const response = await fetch('/api/v1/d-entry/account/prepare', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.any([signal, timeout]),
        headers: {
          'content-type': 'application/json',
          'x-allrice-organization-id': organizationId,
          'x-allrice-workspace-id': selection.workspaceId,
          'x-allrice-expected-session-id': sessionId,
        },
        body: JSON.stringify({ selection, ...(retry && { retry: true }) }),
      }).catch((error: unknown) => {
        if (signal.aborted) throw error;
        return undefined;
      });
      signal.throwIfAborted();
      if (!response || response.status >= 500) return;
      if (
        response.status === 401 ||
        response.status === 403 ||
        response.status === 404
      ) {
        const entry = '/chatflow/4.0?' + new URLSearchParams(selection);
        window.location.replace(
          response.status === 401
            ? '/login?' + new URLSearchParams({ next: entry })
            : entry + '&openError=denied',
        );
        controller.abort();
      }
      if (!response.ok) throw Error('Account preparation unavailable');
      return readAccountReply(response, accountPreparationResult, signal);
    }
    async function open() {
      warm();
      let pollCount = 0;
      let longPollCount = 0;
      const { state } = await waitForAccountPreparation(
        prepare,
        signal,
        attempt > 0,
        (sample) => {
          pollCount = sample.pollCount;
          if (
            sample.state === 'preparing' &&
            sample.elapsedMs >= accountLongPollObservedThresholdMs
          )
            longPollCount += 1;
        },
      );
      const prepareSettledAt = performance.now();
      const preparePhaseMs =
        firstPrepareStartedAt !== undefined
          ? Math.round(Math.max(0, prepareSettledAt - firstPrepareStartedAt))
          : 0;
      recordEntryClientTiming('account-opening', 'prepare-settled', {
        attempt,
        state,
        pollCount,
        longPollCount,
        preparePhaseMs,
      });
      if (state !== 'ready') throw Error('Account preparation failed');
      recordEntryClientTiming('account-opening', 'navigate-to-account', {
        attempt,
        state,
        pollCount,
        longPollCount,
        preparePhaseMs,
        readyToNavigateMs: Math.round(
          Math.max(0, performance.now() - prepareSettledAt),
        ),
      });
      window.location.replace(href);
    }
    void open().catch(() => {
      if (signal.aborted) return;
      stop();
      setFailed(true);
    });
    return () => controller.abort();
  }, [attempt, href, selection, organizationId, sessionId, warm, stop]);
  return (
    <EmployeeEntryTransition>
      <EntryStatus
        status={failed ? 'failed' : 'account-preparing'}
        settled={failed}
        retry={() => {
          setFailed(false);
          setAttempt((value) => value + 1);
        }}
      />
      <noscript>
        <a href={href}>打开员工工作台</a>
      </noscript>
    </EmployeeEntryTransition>
  );
}

export function EmployeeAccountInitialSetup({
  organizationId,
  workspaceId,
  sessionId,
  startupAssets,
}: {
  organizationId: string;
  workspaceId: string;
  sessionId: string;
  startupAssets: readonly string[];
}) {
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<
    'account-preparing' | 'first-employee-creating' | 'first-employee-failed'
  >('account-preparing');
  const { warm, stop } = useAccountAssetWarmup(startupAssets);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const effectStartedAt = performance.now();
    let firstPrepareStartedAt: number | undefined;
    async function request(
      phase: 'prepare' | 'create',
      fields: { retry?: true; proofId?: string } = {},
    ) {
      if (phase === 'prepare' && firstPrepareStartedAt === undefined) {
        firstPrepareStartedAt = performance.now();
        recordEntryClientTiming('account-first-entry', 'first-prepare-start', {
          attempt,
          mountToFirstRequestMs: Math.round(
            Math.max(0, firstPrepareStartedAt - effectStartedAt),
          ),
          ...readNavigationTiming(),
        });
      }
      const timeout = AbortSignal.timeout(
        phase === 'create' ? 16_000 : accountPrepareRequestTimeoutMs,
      );
      const response = await fetch('/api/v1/d-entry/account/first-entry', {
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.any([signal, timeout]),
        headers: {
          'content-type': 'application/json',
          'x-allrice-organization-id': organizationId,
          'x-allrice-workspace-id': workspaceId,
          'x-allrice-expected-session-id': sessionId,
        },
        body: JSON.stringify({
          workspaceId,
          phase,
          ...fields,
        }),
      }).catch((error: unknown) => {
        if (signal.aborted) throw error;
        return undefined;
      });
      if (!response || response.status >= 500) return;
      if (response.status === 401 || response.status === 403) {
        signal.throwIfAborted();
        window.location.replace(
          response.status === 401
            ? '/login?' + new URLSearchParams({ next: '/chatflow/4.0' })
            : '/chatflow/4.0?openError=denied',
        );
        controller.abort();
      }
      if (!response.ok) throw Error('Account setup unavailable');
      return readAccountReply(response, accountFirstEntryResult, signal);
    }
    async function setup() {
      warm();
      let pollCount = 0;
      let longPollCount = 0;
      const observePoll = (sample: AccountPreparationPollSample) => {
        pollCount += 1;
        if (
          sample.state === 'preparing' &&
          sample.elapsedMs >= accountLongPollObservedThresholdMs
        )
          longPollCount += 1;
      };
      const readPreparation = (retry: boolean) =>
        request('prepare', retry ? { retry: true } : {});
      let next = await waitForAccountPreparation(
        readPreparation,
        signal,
        attempt > 0,
        observePoll,
      );
      const prepareSettledAt = performance.now();
      const preparePhaseMs =
        firstPrepareStartedAt !== undefined
          ? Math.round(Math.max(0, prepareSettledAt - firstPrepareStartedAt))
          : 0;
      recordEntryClientTiming('account-first-entry', 'prepare-settled', {
        attempt,
        state: next.state,
        pollCount,
        longPollCount,
        preparePhaseMs,
      });
      const readyAt = next.state === 'ready' ? prepareSettledAt : undefined;
      let createStartedAt: number | undefined;
      let createAttempts = 0;
      let settleUntil: number | undefined;
      for (let retryDelay = 1_000; next.state === 'ready'; retryDelay = 3_000) {
        if (settleUntil !== undefined && performance.now() >= settleUntil)
          throw Error('Account setup unavailable');
        setStatus('first-employee-creating');
        createAttempts += 1;
        if (createStartedAt === undefined) {
          createStartedAt = performance.now();
          recordEntryClientTiming('account-first-entry', 'create-start', {
            attempt,
            readyToCreateStartMs:
              readyAt !== undefined
                ? Math.round(Math.max(0, createStartedAt - readyAt))
                : 0,
          });
        }
        const created = await request('create', { proofId: next.proofId });
        if (created) {
          next = created;
          break;
        }
        // Even the final write may have committed. Reconcile through the
        // owner before another write or a terminal response.
        settleUntil ??= performance.now() + 15_000;
        await waitForPrewarmPoll(retryDelay, signal);
        next = await waitForAccountPreparation(
          async (retry) => {
            const prepared = await readPreparation(retry);
            if (prepared?.state === 'preparing') {
              setStatus('account-preparing');
              settleUntil = undefined;
            }
            return prepared;
          },
          signal,
          true,
          observePoll,
        );
      }
      signal.throwIfAborted();
      if (next.state === 'existing') {
        recordEntryClientTiming('account-first-entry', 'navigate-to-account', {
          attempt,
          state: next.state,
          pollCount,
          longPollCount,
          createAttempts,
          preparePhaseMs,
          ...(readyAt !== undefined && {
            readyToNavigateMs: Math.round(
              Math.max(0, performance.now() - readyAt),
            ),
          }),
          ...(createStartedAt !== undefined && {
            createPhaseMs: Math.round(
              Math.max(0, performance.now() - createStartedAt),
            ),
          }),
        });
        window.location.replace(
          '/chatflow/4.0?' + new URLSearchParams({ workspaceId }),
        );
      } else if (next.state === 'created') {
        recordEntryClientTiming('account-first-entry', 'navigate-to-account', {
          attempt,
          state: next.state,
          pollCount,
          longPollCount,
          createAttempts,
          preparePhaseMs,
          ...(readyAt !== undefined && {
            readyToNavigateMs: Math.round(
              Math.max(0, performance.now() - readyAt),
            ),
          }),
          ...(createStartedAt !== undefined && {
            createPhaseMs: Math.round(
              Math.max(0, performance.now() - createStartedAt),
            ),
          }),
        });
        window.location.replace(
          '/chatflow/4.0/account?' + new URLSearchParams(next.selection),
        );
      } else throw Error('Account setup incomplete');
    }
    void setup().catch(() => {
      if (signal.aborted) return;
      stop();
      setStatus('first-employee-failed');
    });
    return () => controller.abort();
  }, [attempt, organizationId, workspaceId, sessionId, warm, stop]);

  return (
    <EmployeeEntryTransition>
      <EntryStatus
        status={status}
        settled={status === 'first-employee-failed'}
        retry={() => {
          setStatus('account-preparing');
          setAttempt((value) => value + 1);
        }}
      />
    </EmployeeEntryTransition>
  );
}

export function EmployeeAccountFirstConversation({
  selection,
  organizationId,
  sessionId,
  startupAssets,
}: {
  selection: DEntrySelectionInput;
  organizationId: string;
  sessionId: string;
  startupAssets: readonly string[];
}) {
  const operation = useRef<string | null>(null);
  const pending = useRef(false);
  const [state, setState] = useState<'idle' | 'creating' | 'failed'>('idle');
  const { warm, stop } = useAccountAssetWarmup(startupAssets);

  async function create() {
    if (pending.current) return;
    pending.current = true;
    setState('creating');
    warm();
    const operationId = (operation.current ??= crypto.randomUUID());
    try {
      const response = await fetch('/api/v1/sessions?entry=4.1', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          'x-allrice-organization-id': organizationId,
          'x-allrice-workspace-id': selection.workspaceId,
          'x-allrice-expected-session-id': sessionId,
        },
        body: JSON.stringify({ selection, operationId }),
      });
      if (!response.ok) throw Error('Session creation failed');
      const created = DEntrySelectionInputSchema.parse(await response.json());
      if (
        created.threadId !== operationId ||
        created.workspaceId !== selection.workspaceId ||
        created.employeeInstanceId !== selection.employeeInstanceId
      )
        throw Error('Invalid session creation receipt');
      const query = new URLSearchParams({
        workspaceId: created.workspaceId,
        employeeInstanceId: created.employeeInstanceId,
        threadId: created.threadId,
      });
      window.location.replace('/chatflow/4.0/account?' + query);
    } catch {
      stop();
      pending.current = false;
      setState('failed');
    }
  }

  return (
    <main className={styles.status}>
      <section>
        <h1>开始与员工对话</h1>
        <Button
          variant="primary"
          type="button"
          disabled={state === 'creating'}
          onClick={() => void create()}
        >
          {state === 'creating' ? '正在创建会话' : '新建会话'}
        </Button>
        {state === 'failed' && <p role="alert">暂时无法创建会话，请重试。</p>}
      </section>
    </main>
  );
}
