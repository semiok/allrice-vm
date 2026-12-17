'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { flushSync } from 'react-dom';
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import {
  DEntrySelectionInputSchema,
  accountFirstEntryResult,
  accountPreparationResult,
  type DEntrySelectionInput,
} from '@allrice/contracts';
import { warmPublicProfileAssets } from '../../../lib/d-entry/public-profile-warmup';
import {
  createAuthAuthoritySourceId,
  subscribeAuthEpoch,
} from '../../../lib/d-entry/auth-authority-broadcast';
import { waitForPrewarmPoll } from '../../../lib/d-entry/entry-client';
import type { AccountEntryView } from '../../../lib/d-entry/account-workbench-http';
import {
  accountLongPollObservedThresholdMs,
  accountPrepareRequestTimeoutMs,
  readAccountReply,
  waitForAccountPreparation,
  type AccountPreparationPollSample,
} from '../../../lib/d-entry/account-workbench-timing';
import {
  EmployeeAccountUnavailable,
  EmployeeFirstConversationPrompt,
  EntryStatus,
} from './employee-entry-status';
import { EmployeeFirstStart } from './employee-first-start';
import styles from './employee-native-page.module.css';

const subscribeToPortal = () => () => {};
const browserHasPortal = () =>
  typeof document !== 'undefined' && !!document.body;
const serverHasPortal = () => false;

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

function useAccountEntryLifetime(
  urls: readonly string[] | undefined,
  clearLoginView?: () => void,
) {
  const authority = useRef<AbortController | null>(null);
  const warmup = useRef<AbortController | null>(null);
  const stop = useCallback(() => {
    warmup.current?.abort();
    warmup.current = null;
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    authority.current = controller;
    const retire = () => {
      controller.abort();
      stop();
    };
    const hide = () => {
      retire();
      if (clearLoginView) flushSync(clearLoginView);
    };
    subscribeAuthEpoch({
      sourceId: createAuthAuthoritySourceId(),
      signal: controller.signal,
      onAuthEpochChanged() {
        hide();
        window.location.reload();
      },
    });
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', restore);
    return () => {
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', restore);
      retire();
    };
  }, [clearLoginView, stop]);
  const warm = useCallback(() => {
    if (!urls?.length || warmup.current) return;
    const controller = new AbortController();
    warmup.current = controller;
    // The pending navigation leaves this document active until it commits.
    // Fill the normal HTTP cache while the account request starts the VM.
    void warmPublicProfileAssets(urls, controller.signal);
  }, [urls]);
  return { authority, warm, stop };
}

const accountEntryPath = '/chatflow/4.0';

export function EmployeeAccountEntry() {
  const [view, setView] = useState<AccountEntryView>();
  const [failure, setFailure] = useState<{
    status: 'failed' | 'denied' | 'selection-unavailable';
    retryTo?: string;
  }>();
  const clear = useCallback(() => {
    setView(undefined);
    setFailure(undefined);
  }, []);
  const { authority } = useAccountEntryLifetime(undefined, clear);

  useEffect(() => {
    const login = authority.current?.signal;
    if (!login || login.aborted) return;
    const signal = login;
    const query = new URLSearchParams(window.location.search);
    const search = query.toString();
    query.delete('openError');
    query.delete('openProof');
    const retryTo = accountEntryPath + (query.size ? '?' + query : '');
    async function resolve() {
      const response = await fetch(
        '/api/v1/d-entry/account/entry' + (search ? '?' + search : ''),
        {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          signal: AbortSignal.any([
            signal,
            AbortSignal.timeout(accountPrepareRequestTimeoutMs),
          ]),
        },
      );
      signal.throwIfAborted();
      if (response.status === 401) {
        window.location.replace(
          '/login?' + new URLSearchParams({ next: retryTo }),
        );
      } else if (
        response.status === 409 &&
        response.headers.get('x-allrice-entry-recover') === '1'
      ) {
        window.location.replace(accountEntryPath);
      } else if (response.status === 403) {
        setFailure({ status: 'denied' });
      } else if (response.status === 400) {
        setFailure({ status: 'selection-unavailable' });
      } else {
        if (!response.ok) throw Error('Account entry unavailable');
        const current = (await response.json()) as AccountEntryView;
        signal.throwIfAborted();
        if (current.replace)
          window.history.replaceState(
            window.history.state,
            '',
            accountEntryPath,
          );
        setView(current);
      }
    }
    void resolve().catch(() => {
      if (!signal.aborted) setFailure({ status: 'failed', retryTo });
    });
  }, [authority]);

  if (failure) return <EmployeeAccountUnavailable {...failure} />;
  if (view?.kind === 'first-employee') return <EmployeeFirstStart {...view} />;
  if (view?.kind === 'first-conversation')
    return <EmployeeAccountFirstConversation {...view} />;

  return (
    <main>
      <EmployeeEntryTransition>
        {view?.kind === 'opening' ? (
          <EmployeeAccountOpening
            href={view.href}
            selection={view.selection}
            organizationId={view.organizationId}
            sessionId={view.sessionId}
            startupAssets={view.startupAssets}
          />
        ) : view?.kind === 'initial-setup' ? (
          <EmployeeAccountInitialSetup
            organizationId={view.organizationId}
            workspaceId={view.workspaceId}
            sessionId={view.sessionId}
            startupAssets={view.startupAssets}
          />
        ) : (
          <EntryStatus
            status="account-preparing"
            settled={false}
            retry={() => {}}
          />
        )}
      </EmployeeEntryTransition>
    </main>
  );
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
  const { authority, warm, stop } = useAccountEntryLifetime(startupAssets);
  useEffect(() => {
    const login = authority.current?.signal;
    if (!login || login.aborted) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([login, controller.signal]);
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
        controller.abort();
        stop();
        window.location.replace(
          response.status === 401
            ? '/login?' + new URLSearchParams({ next: entry })
            : entry + '&openError=denied',
        );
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
      signal.throwIfAborted();
      window.location.replace(href);
    }
    void open().catch(() => {
      if (signal.aborted) return;
      stop();
      setFailed(true);
    });
    return () => controller.abort();
  }, [
    attempt,
    authority,
    href,
    selection,
    organizationId,
    sessionId,
    warm,
    stop,
  ]);
  return (
    <>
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
    </>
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
  const { authority, warm, stop } = useAccountEntryLifetime(startupAssets);

  useEffect(() => {
    const login = authority.current?.signal;
    if (!login || login.aborted) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([login, controller.signal]);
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
      signal.throwIfAborted();
      if (!response || response.status >= 500) return;
      // A 404 from create can mean that the Host's preparation proof expired.
      // Re-observe preparation before another write or a permission decision.
      if (phase === 'create' && response.status === 404) return;
      if ([401, 403, 404].includes(response.status)) {
        controller.abort();
        stop();
        window.location.replace(
          response.status === 401
            ? '/login?' + new URLSearchParams({ next: '/chatflow/4.0' })
            : '/chatflow/4.0?' +
                new URLSearchParams({ workspaceId, openError: 'denied' }),
        );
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
  }, [attempt, authority, organizationId, workspaceId, sessionId, warm, stop]);

  return (
    <EntryStatus
      status={status}
      settled={status === 'first-employee-failed'}
      retry={() => {
        setStatus('account-preparing');
        setAttempt((value) => value + 1);
      }}
    />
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
  const { authority, warm, stop } = useAccountEntryLifetime(startupAssets);

  async function create() {
    const signal = authority.current?.signal;
    if (pending.current || !signal || signal.aborted) return;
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
        signal,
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
      signal.throwIfAborted();
      window.location.replace('/chatflow/4.0/account?' + query);
    } catch {
      if (signal.aborted) return;
      stop();
      pending.current = false;
      setState('failed');
    }
  }

  return (
    <EmployeeFirstConversationPrompt
      creating={state === 'creating'}
      failed={state === 'failed'}
      onCreate={() => void create()}
    />
  );
}
