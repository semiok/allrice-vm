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
  accountEntrySessionHeader,
  accountStartupTarget,
  accountFirstEntryResult,
  accountPreparationResult,
  UuidSchema,
  loginLandingSessionParam,
  type AccountStartupSelection,
} from '@allrice/contracts';
import { finishAccountDraftCleanup } from '../../../../../packages/dsh-web-composition/src/employee-draft-cleanup';
import { warmPublicProfileAssets } from '../../../lib/d-entry/public-profile-warmup';
import { clearLoginDraftHandoffs } from '../../../lib/d-entry/account-draft-handoff';
import {
  accountDisabledLoginId,
  retireAccountDisabledLogin,
} from '../../../lib/d-entry/auth-revocation-boundary';
import {
  authEpochRetiresDocument,
  broadcastAuthEpoch,
  createAuthAuthoritySourceId,
  finishFallbackLoginDraftCleanup,
  subscribeAuthEpoch,
} from '../../../lib/d-entry/auth-authority-broadcast';
import {
  allowAccountDocumentHandoff,
  rememberAccountDraftHistory,
  waitForPrewarmPoll,
} from '../../../lib/d-entry/entry-client';
import type { AccountEntryView } from '../../../lib/d-entry/account-workbench-http';
import {
  accountLongPollObservedThresholdMs,
  accountPrepareRequestTimeoutMs,
  readAccountReply,
  readWorkspaceStartHandoff,
  rememberWorkspaceStart,
  waitForAccountPreparation,
  workspaceStartDelay,
  workspaceStartHandoffKey,
  workspaceStartScope,
  type AccountPreparationPollSample,
} from '../../../lib/d-entry/account-workbench-timing';
import { EntryStatus } from './employee-entry-status';
import { EmployeeFirstStart } from './employee-first-start';
import styles from './employee-native-page.module.css';

const subscribeToPortal = () => () => {};
const browserHasPortal = () =>
  typeof document !== 'undefined' && !!document.body;
const serverHasPortal = () => false;
const entryAuthSourceId = createAuthAuthoritySourceId();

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
  readLoginSessionId?: () => string | undefined,
) {
  const authority = useRef<AbortController | null>(null);
  const warmup = useRef<AbortController | null>(null);
  const stop = useCallback(() => {
    warmup.current?.abort();
    warmup.current = null;
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void finishFallbackLoginDraftCleanup(clearLoginDraftHandoffs);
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
      sourceId: entryAuthSourceId,
      signal: controller.signal,
      onAuthEpochChanged(message) {
        const loginSessionId = readLoginSessionId?.();
        if (!authEpochRetiresDocument(message, loginSessionId)) return;
        const retired = message.revokedLoginSessionId;
        if (message.kind === 'account-disabled' && retired) {
          void retireAccountDisabledLogin(retired, {
            sourceId: entryAuthSourceId,
            onRetire: hide,
          });
          return;
        }
        hide();
        if (retired)
          void finishAccountDraftCleanup(() =>
            clearLoginDraftHandoffs(retired),
          ).then(() => window.location.reload());
        else window.location.reload();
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
  }, [clearLoginView, readLoginSessionId, stop]);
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

const accountEntryPath = '/';

function useEntryLogout(
  authority: { current: AbortController | null },
  knownSessionId?: string,
) {
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  return {
    pending,
    failed,
    reset() {
      setFailed(false);
    },
    async run() {
      const signal = authority.current?.signal;
      if (!signal || signal.aborted || inFlight.current) return;
      inFlight.current = true;
      setPending(true);
      setFailed(false);
      try {
        let sessionId = knownSessionId;
        if (!sessionId) {
          const current = await fetch('/api/v1/auth/session', {
            credentials: 'same-origin',
            cache: 'no-store',
            signal,
          });
          if (current.status === 403) {
            sessionId = UuidSchema.parse(
              current.headers.get(accountEntrySessionHeader),
            );
          } else if (current.status !== 401) {
            if (!current.ok) throw Error('Login check failed');
            sessionId = UuidSchema.parse(
              (await current.json()).context?.sessionId,
            );
          }
        }
        if (sessionId) {
          const response = await fetch('/api/v1/auth/logout', {
            method: 'POST',
            credentials: 'same-origin',
            redirect: 'error',
            headers: { 'x-allrice-expected-session-id': sessionId },
            signal,
          });
          signal.throwIfAborted();
          if (response.status !== 204 && response.status !== 401)
            throw Error('Logout failed');
          const boundSessionId = sessionId;
          await finishAccountDraftCleanup(() =>
            clearLoginDraftHandoffs(boundSessionId),
          );
          signal.throwIfAborted();
          if (response.status === 204)
            broadcastAuthEpoch('logout', entryAuthSourceId, boundSessionId);
        }
        signal.throwIfAborted();
        window.location.replace(
          '/login?' + new URLSearchParams({ next: accountEntryPath }),
        );
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally {
        inFlight.current = false;
        if (!signal.aborted) setPending(false);
      }
    },
  };
}

export function EmployeeAccountEntry({
  initiallyFailed = false,
}: {
  initiallyFailed?: boolean;
}) {
  const [view, setView] = useState<AccountEntryView>();
  const [failure, setFailure] = useState<
    'failed' | 'denied' | 'selection-unavailable' | undefined
  >(initiallyFailed ? 'failed' : undefined);
  const [attempt, setAttempt] = useState(0);
  const [showPreparing, setShowPreparing] = useState(false);
  const [startedAt, setStartedAt] = useState(Date.now);
  useEffect(() => {
    const timer = setTimeout(
      () => setShowPreparing(true),
      workspaceStartDelay(startedAt),
    );
    return () => clearTimeout(timer);
  }, [startedAt]);
  const clear = useCallback(() => {
    setView(undefined);
    setFailure(undefined);
  }, []);
  const session = useRef<string | undefined>(undefined);
  const landingSession = useRef<string | null | undefined>(undefined);
  const readLoginSessionId = useCallback(() => session.current, []);
  const { authority } = useAccountEntryLifetime(
    undefined,
    clear,
    readLoginSessionId,
  );
  const logout = useEntryLogout(authority, session.current);

  function retryFromEntry() {
    logout.reset();
    // Rediscover under the current login from the bare entry path. The next
    // authorized opening may explicitly retry a failed Host preparation.
    window.history.replaceState(window.history.state, '', accountEntryPath);
    clear();
    setShowPreparing(false);
    setStartedAt(Date.now());
    setAttempt((current) => current + 1);
  }

  useEffect(() => {
    if (initiallyFailed && attempt === 0) return;
    const login = authority.current?.signal;
    if (!login || login.aborted) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([login, controller.signal]);
    const query = new URLSearchParams(window.location.search);
    if (landingSession.current === undefined) {
      const state = window.history.state;
      landingSession.current =
        UuidSchema.safeParse(
          state?.[loginLandingSessionParam] ??
            query.get(loginLandingSessionParam),
        ).data ?? null;
      if (
        state &&
        typeof state === 'object' &&
        loginLandingSessionParam in state
      ) {
        const next = { ...state };
        delete next[loginLandingSessionParam];
        window.history.replaceState(next, '');
      }
    }
    const expected = landingSession.current;
    query.delete(loginLandingSessionParam);
    query.delete('prepare', '1');
    const search = query.toString();
    async function resolve() {
      const response = await fetch(
        '/api/v1/d-entry/account/entry' + (search ? '?' + search : ''),
        {
          method: 'POST',
          ...(expected && {
            headers: { 'x-allrice-expected-session-id': expected },
          }),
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
      const responseLogin = UuidSchema.safeParse(
        response.headers.get(accountEntrySessionHeader),
      ).data;
      const deniedLogin = responseLogin ?? session.current ?? expected;
      const disabled = accountDisabledLoginId(response);
      if (disabled && (!expected || expected === disabled)) {
        const retiring = await retireAccountDisabledLogin(disabled, {
          sourceId: entryAuthSourceId,
          onRetire: () => authority.current?.abort(),
        });
        if (!retiring && !signal.aborted) window.location.reload();
        return;
      }
      if (response.status === 401) {
        if (deniedLogin)
          await finishAccountDraftCleanup(() =>
            clearLoginDraftHandoffs(deniedLogin),
          );
      }
      signal.throwIfAborted();
      if (response.status === 401) {
        query.delete('openError');
        query.delete('openProof');
        const next = accountEntryPath + (query.size ? '?' + query : '');
        window.location.replace('/login?' + new URLSearchParams({ next }));
      } else if (
        response.status === 409 &&
        response.headers.get('x-allrice-entry-recover') === '1'
      ) {
        window.location.replace(accountEntryPath);
      } else if (response.status === 403 || response.status === 404) {
        session.current = responseLogin ?? session.current;
        setFailure('denied');
      } else if (response.status === 400) {
        setFailure('selection-unavailable');
      } else {
        if (!response.ok) throw Error('Account entry unavailable');
        const current = (await response.json()) as AccountEntryView;
        signal.throwIfAborted();
        session.current =
          'sessionId' in current ? current.sessionId : undefined;
        if (current.kind === 'opening' && current.replace)
          window.history.replaceState(
            window.history.state,
            '',
            accountEntryPath +
              '?' +
              new URLSearchParams(
                accountStartupTarget(current.selection) as Record<
                  string,
                  string
                >,
              ),
          );
        setView(current);
      }
    }
    void resolve().catch(() => {
      if (!signal.aborted) setFailure('failed');
    });
    return () => controller.abort();
  }, [attempt, authority, initiallyFailed]);

  if (failure)
    return (
      <EntryStatus
        status={failure}
        settled
        retry={retryFromEntry}
        logout={failure !== 'selection-unavailable' ? logout : undefined}
      />
    );
  if (view?.kind === 'first-employee') return <EmployeeFirstStart {...view} />;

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
            entryAttempt={attempt}
            showPreparing={showPreparing}
            startedAt={startedAt}
            onRetry={retryFromEntry}
          />
        ) : view?.kind === 'initial-setup' ? (
          <EmployeeAccountInitialSetup
            organizationId={view.organizationId}
            workspaceId={view.workspaceId}
            sessionId={view.sessionId}
            startupAssets={view.startupAssets}
            entryAttempt={attempt}
          />
        ) : showPreparing ? (
          <EntryStatus status="account-preparing" settled={false} />
        ) : null}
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
  entryAttempt = 0,
  showPreparing,
  startedAt,
  onRetry,
}: {
  href: string;
  selection: AccountStartupSelection;
  organizationId: string;
  sessionId: string;
  startupAssets?: readonly string[];
  entryAttempt?: number;
  showPreparing?: boolean;
  startedAt?: number;
  onRetry?(): void;
}) {
  const [failed, setFailed] = useState(false);
  const [showStarting, setShowStarting] = useState(false);
  const newSession = 'mode' in selection;
  const scope = workspaceStartScope(sessionId, selection);
  const [localStart] = useState(Date.now);
  const workspaceStartedAt =
    (newSession &&
      readWorkspaceStartHandoff(scope, workspaceStartHandoffKey)) ||
    startedAt ||
    localStart;
  useEffect(() => {
    if (!newSession || failed || showPreparing) return;
    const timer = setTimeout(
      () => setShowStarting(true),
      workspaceStartDelay(workspaceStartedAt),
    );
    return () => clearTimeout(timer);
  }, [newSession, failed, showPreparing, workspaceStartedAt]);
  const [retries, setRetries] = useState(0);
  const attempt = entryAttempt + retries;
  const readLoginSessionId = useCallback(() => sessionId, [sessionId]);
  const { authority, warm, stop } = useAccountEntryLifetime(
    startupAssets,
    undefined,
    readLoginSessionId,
  );
  const logout = useEntryLogout(authority, sessionId);
  useEffect(() => {
    const lifetime = authority.current;
    if (!lifetime || lifetime.signal.aborted) return;
    const login = lifetime.signal;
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
      if (accountDisabledLoginId(response) === sessionId) {
        controller.abort();
        stop();
        const retiring = await retireAccountDisabledLogin(sessionId, {
          sourceId: entryAuthSourceId,
          onRetire: () => authority.current?.abort(),
        });
        if (!retiring && !login.aborted) window.location.reload();
        return;
      }
      if (
        response.status === 401 ||
        response.status === 403 ||
        response.status === 404
      ) {
        const entry =
          '/?' +
          new URLSearchParams(
            accountStartupTarget(selection) as Record<string, string>,
          );
        controller.abort();
        stop();
        if (response.status === 401)
          await finishAccountDraftCleanup(() =>
            clearLoginDraftHandoffs(sessionId),
          );
        login.throwIfAborted();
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
      if (!allowAccountDocumentHandoff(href, sessionId, retries > 0))
        throw Error('Account document unavailable');
      const traversal = performance.getEntriesByType?.('navigation')?.[0] as
        PerformanceNavigationTiming | undefined;
      if (
        traversal?.type === 'back_forward' ||
        history.state?.allriceOpenedDraft
      )
        rememberAccountDraftHistory(href, sessionId);
      if (newSession) rememberWorkspaceStart(scope, workspaceStartedAt);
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
    newSession,
    scope,
    selection,
    organizationId,
    retries,
    sessionId,
    warm,
    stop,
    workspaceStartedAt,
  ]);
  return (
    <>
      {(failed || !newSession || showPreparing || showStarting) && (
        <EntryStatus
          status={
            failed ? 'failed' : newSession ? 'account-preparing' : 'opening'
          }
          settled={failed}
          logout={failed ? logout : undefined}
          retry={() => {
            logout.reset();
            if (onRetry) {
              onRetry();
              return;
            }
            window.history.replaceState(
              window.history.state,
              '',
              accountEntryPath,
            );
            setFailed(false);
            setShowStarting(false);
            setRetries((current) => current + 1);
          }}
        />
      )}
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
  entryAttempt = 0,
}: {
  organizationId: string;
  workspaceId: string;
  sessionId: string;
  startupAssets: readonly string[];
  entryAttempt?: number;
}) {
  const [retries, setRetries] = useState(0);
  const attempt = entryAttempt + retries;
  const [status, setStatus] = useState<
    'account-preparing' | 'first-employee-creating' | 'first-employee-failed'
  >('account-preparing');
  const readLoginSessionId = useCallback(() => sessionId, [sessionId]);
  const { authority, warm, stop } = useAccountEntryLifetime(
    startupAssets,
    undefined,
    readLoginSessionId,
  );
  const logout = useEntryLogout(authority, sessionId);

  useEffect(() => {
    const lifetime = authority.current;
    if (!lifetime || lifetime.signal.aborted) return;
    const login = lifetime.signal;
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
      if (accountDisabledLoginId(response) === sessionId) {
        controller.abort();
        stop();
        const retiring = await retireAccountDisabledLogin(sessionId, {
          sourceId: entryAuthSourceId,
          onRetire: () => authority.current?.abort(),
        });
        if (!retiring && !login.aborted) window.location.reload();
        return;
      }
      // A 404 from create can mean that the Host's preparation proof expired.
      // Re-observe preparation before another write or a permission decision.
      if (phase === 'create' && response.status === 404) return;
      if ([401, 403, 404].includes(response.status)) {
        controller.abort();
        stop();
        if (response.status === 401)
          await finishAccountDraftCleanup(() =>
            clearLoginDraftHandoffs(sessionId),
          );
        login.throwIfAborted();
        window.location.replace(
          response.status === 401
            ? '/login?' + new URLSearchParams({ next: '/' })
            : '/?' + new URLSearchParams({ workspaceId, openError: 'denied' }),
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
        window.location.replace('/?' + new URLSearchParams({ workspaceId }));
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
        rememberWorkspaceStart(
          workspaceStartScope(sessionId, next.selection),
          performance.timeOrigin + effectStartedAt,
        );
        window.location.replace('/?' + new URLSearchParams(next.selection));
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
      logout={status === 'first-employee-failed' ? logout : undefined}
      retry={() => {
        logout.reset();
        setStatus('account-preparing');
        setRetries((value) => value + 1);
      }}
    />
  );
}
