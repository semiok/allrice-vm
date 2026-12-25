import { waitForPrewarmPoll } from './entry-client';

// Both entry surfaces share the same connection timing and response handling.
// Browser prepare timeout (13s) sits 1s above Next.js proxy observation (12s,
// covering Worker 8s long-poll + re-auth + RTT) so proxy timeouts surface first.
export const accountPrepareRequestTimeoutMs = 13_000;
// Adaptive retry threshold (Opus P1-5): only a 'preparing' reply that actually
// held the connection >= 5s (genuine Worker 8s long poll) re-polls after 250ms.
// Immediate replies (< 5s, e.g. newly created attempt, Worker version skew, or
// transient errors) back off 1s -> 2s -> 3s to avoid 4 req/s polling storms.
export const accountLongPollObservedThresholdMs = 5_000;
const accountLongPollNextDelayMs = 250;
const accountShortReplyBackoffMs = [1_000, 2_000, 3_000] as const;

export const accountPreparingText = [
  '正在启动工作空间',
  '准备好后会自动继续',
] as const;
export const workspaceStartDisplayDelayMs = 200;
export const workspaceStartHandoffKey = 'allrice:workspace-start';

export function workspaceStartScope(
  loginSessionId: string,
  target: { workspaceId: string; employeeInstanceId: string },
) {
  return [loginSessionId, target.workspaceId, target.employeeInstanceId].join(
    '/',
  );
}

// Also runs in the managed document before the native client bundle loads.
export function readWorkspaceStartHandoff(scope: string, storageKey: string) {
  try {
    const marker = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null');
    if (!Array.isArray(marker) || marker[0] !== scope) return;
    const startedAt = marker[1];
    const now = Date.now();
    const age = now - marker[2];
    if (
      typeof startedAt === 'number' &&
      startedAt <= now &&
      age >= 0 &&
      age < 600_000
    )
      return startedAt;
  } catch {
    // The document can still use its own navigation start.
  }
}

export function rememberWorkspaceStart(scope: string, startedAt: number) {
  try {
    sessionStorage.setItem(
      workspaceStartHandoffKey,
      JSON.stringify([scope, startedAt, Date.now()]),
    );
  } catch {
    // The loading clock is independent of draft custody.
  }
}

export function workspaceStartDelay(startedAt: number) {
  return Math.max(
    0,
    workspaceStartDisplayDelayMs - Math.max(0, Date.now() - startedAt),
  );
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
    signal.throwIfAborted();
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

export async function readAccountReply<T>(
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

type WorkbenchClientTimingPhase =
  | 'workbench-init'
  | 'ws-admitted'
  | 'composer-editable'
  | 'selection'
  | 'action';

type SelectionCheckpoint =
  | 'intentClaimStart'
  | 'intentClaimEnd'
  | 'intentPreclaimed'
  | 'intentPreclaimPending'
  | 'blankLeaseStart'
  | 'blankLeaseEnd'
  | 'intent'
  | 'navigation'
  | 'receipt'
  | 'directory';
type SelectionOutcome = 'committed' | 'failed' | 'cancelled';

type RpcEndpointTiming = {
  count: number;
  deduped: number;
  firstStartMs: number;
  lastEndMs: number;
  totalDurationMs: number;
};

type NavigationSnapshot = {
  navFetchStartMs?: number;
  navRequestStartMs?: number;
  ssrResponseStartMs?: number;
  ssrResponseEndMs?: number;
  domInteractiveMs?: number;
  domContentLoadedMs?: number;
  ssrAuthMs?: number;
  ssrPrepareMs?: number;
  ssrBootstrapMs?: number;
  ssrAssetsMs?: number;
  ssrAppearanceMs?: number;
  ssrTotalMs?: number;
};

const SERVER_TIMING_FIELDS = new Map<string, keyof NavigationSnapshot>([
  ['auth', 'ssrAuthMs'],
  ['prepare', 'ssrPrepareMs'],
  ['bootstrap', 'ssrBootstrapMs'],
  ['assets', 'ssrAssetsMs'],
  ['appearance', 'ssrAppearanceMs'],
  ['ssr', 'ssrTotalMs'],
]);

const COMPOSER_EDITABLE_SELECTOR =
  '[data-composer-input][contenteditable="true"]';
const COMPOSER_OBSERVER_MAX_WAIT_MS = 60_000;

function safeNow() {
  try {
    return typeof performance !== 'undefined' &&
      typeof performance.now === 'function'
      ? performance.now()
      : 0;
  } catch {
    return 0;
  }
}

function safeTimeOriginMs() {
  try {
    return typeof performance !== 'undefined' &&
      Number.isFinite(performance.timeOrigin)
      ? Math.round(performance.timeOrigin)
      : undefined;
  } catch {
    return undefined;
  }
}

function roundMs(value: number) {
  return Math.max(0, Math.round(value));
}

function readWorkbenchNavigationTiming(): NavigationSnapshot {
  try {
    if (
      typeof performance === 'undefined' ||
      typeof performance.getEntriesByType !== 'function'
    )
      return {};
    const entry = performance.getEntriesByType('navigation')?.[0] as
      | (PerformanceNavigationTiming & {
          serverTiming?: ReadonlyArray<{ name: string; duration: number }>;
        })
      | undefined;
    if (!entry) return {};
    const snapshot: NavigationSnapshot = {
      ...(Number.isFinite(entry.fetchStart) && {
        navFetchStartMs: roundMs(entry.fetchStart),
      }),
      ...(Number.isFinite(entry.requestStart) && {
        navRequestStartMs: roundMs(entry.requestStart),
      }),
      ...(Number.isFinite(entry.responseStart) && {
        ssrResponseStartMs: roundMs(entry.responseStart),
      }),
      ...(Number.isFinite(entry.responseEnd) && {
        ssrResponseEndMs: roundMs(entry.responseEnd),
      }),
      ...(Number.isFinite(entry.domInteractive) && {
        domInteractiveMs: roundMs(entry.domInteractive),
      }),
      ...(Number.isFinite(entry.domContentLoadedEventEnd) &&
        entry.domContentLoadedEventEnd > 0 && {
          domContentLoadedMs: roundMs(entry.domContentLoadedEventEnd),
        }),
    };
    if (Array.isArray(entry.serverTiming)) {
      for (const metric of entry.serverTiming) {
        const key =
          typeof metric?.name === 'string'
            ? SERVER_TIMING_FIELDS.get(metric.name)
            : undefined;
        if (key && Number.isFinite(metric.duration))
          snapshot[key] = roundMs(metric.duration);
      }
    }
    return snapshot;
  } catch {
    return {};
  }
}

function emitWorkbenchClientTiming(
  phase: WorkbenchClientTimingPhase,
  details: Record<string, unknown>,
) {
  try {
    performance.mark?.(`allrice:account-workbench:${phase}`);
  } catch {
    // Performance marks are best-effort diagnostics only.
  }
  try {
    const timeOriginMs = safeTimeOriginMs();
    console.info(
      '[d-entry.client-timing]',
      JSON.stringify({
        flow: 'account-workbench',
        phase,
        atNavMs: roundMs(safeNow()),
        atEpochMs: Date.now(),
        ...(timeOriginMs !== undefined && { timeOriginMs }),
        ...details,
      }),
    );
  } catch {
    // Diagnostics must never interfere with workbench startup.
  }
}

function isElementVisiblyEditable(editor: Element) {
  const htmlEditor = editor as Element & {
    inert?: boolean;
    checkVisibility?: (options?: {
      checkOpacity?: boolean;
      checkVisibilityCSS?: boolean;
    }) => boolean;
  };
  if (htmlEditor.inert) return false;
  if (
    typeof editor.closest === 'function' &&
    editor.closest('[inert],[hidden],[aria-disabled="true"]')
  )
    return false;
  if (typeof htmlEditor.checkVisibility === 'function') {
    if (
      !htmlEditor.checkVisibility({
        checkOpacity: true,
        checkVisibilityCSS: true,
      })
    )
      return false;
  }
  let node: (Element & { inert?: boolean }) | null = htmlEditor;
  while (node) {
    if (node.inert || node.hasAttribute?.('hidden')) return false;
    if (typeof getComputedStyle === 'function') {
      const style = getComputedStyle(node);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.opacity === '0'
      )
        return false;
    }
    node = node.parentElement as (Element & { inert?: boolean }) | null;
  }
  return true;
}

function isComposerEditableInApp(app: Element) {
  try {
    if (app.children) {
      for (let i = 0; i < app.children.length; i++) {
        if (app.children[i]?.hasAttribute?.('data-dsh-boot')) return false;
      }
    }
    const candidates: Element[] =
      typeof app.querySelectorAll === 'function'
        ? Array.from(app.querySelectorAll(COMPOSER_EDITABLE_SELECTOR))
        : (() => {
            const single = app.querySelector(COMPOSER_EDITABLE_SELECTOR);
            return single ? [single] : [];
          })();
    for (const editor of candidates) {
      if (isElementVisiblyEditable(editor)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export type WorkbenchRpcTimingOutcome =
  | 'upstream'
  | 'deduped-inflight'
  | 'deduped-cache'
  | 'upstream-error'
  | 'deduped-error'
  | 'local-error';

export type AccountWorkbenchTimingTracker = {
  onBootstrap(): void;
  onBundleStart(sealed: boolean): {
    onDownloadEnd(): void;
    onExecEnd(): void;
  };
  onWsCreate(): void;
  onWsOpen(): void;
  onWsAdmit(): void;
  onRpcStart(endpoint: string): (outcome: WorkbenchRpcTimingOutcome) => void;
  stopSelectionObservation(): void;
  onSelectStart(kind: 'switch' | 'new'): {
    timingId?: string;
    mark(phase: SelectionCheckpoint): void;
    finish(outcome: SelectionOutcome): void;
    watchEditable(root: AbortSignal, nativeSessionId: string): void;
  };
  onFirstPrompt(root: AbortSignal): ReturnType<typeof startPromptTiming>;
};

/** Zero-PII post-navigation sub-phase instrumentation for /chatflow/4.0/account.
 * Explains postNavToEditable across SSR (via Server-Timing), entry init,
 * DSH bundle download/eval, WebSocket admission, startup RPCs, and editable mount. */
export function createAccountWorkbenchTiming(
  signal: AbortSignal,
): AccountWorkbenchTimingTracker {
  const nav = readWorkbenchNavigationTiming();
  const initAtMs = roundMs(safeNow());
  const htmlToInitMs =
    nav.ssrResponseEndMs !== undefined
      ? roundMs(Math.max(0, initAtMs - nav.ssrResponseEndMs))
      : undefined;

  let bootstrapCalledAtMs: number | undefined;
  let bundleCount = 0;
  let bundleSealedCount = 0;
  let bundleFallbackCount = 0;
  let firstBundleStartMs: number | undefined;
  let lastBundleEndMs: number | undefined;
  let bundleDownloadMs = 0;
  let bundleExecMs = 0;

  let wsCreateAtMs: number | undefined;
  let wsOpenAtMs: number | undefined;
  let wsAdmitAtMs: number | undefined;

  let firstRpcStartAtMs: number | undefined;
  let lastRpcEndAtMs: number | undefined;
  let rpcTotalCalls = 0;
  let rpcUpstreamCalls = 0;
  let rpcDedupedCalls = 0;
  let rpcInFlightDedupedCalls = 0;
  let rpcShortWindowHits = 0;
  let rpcErrorCalls = 0;
  const rpcEndpoints = new Map<string, RpcEndpointTiming>();

  let selectCount = 0;
  let firstSelectStartMs: number | undefined;
  let firstSelectEndMs: number | undefined;

  let editableRecorded = false;
  let observer: MutationObserver | undefined;
  let observerTimeout: ReturnType<typeof setTimeout> | undefined;

  emitWorkbenchClientTiming('workbench-init', {
    ...nav,
    ...(htmlToInitMs !== undefined && { htmlToInitMs }),
  });

  function stopObserver() {
    signal.removeEventListener('abort', stopObserver);
    if (observerTimeout !== undefined) {
      clearTimeout(observerTimeout);
      observerTimeout = undefined;
    }
    if (!observer) return;
    try {
      observer.disconnect();
    } catch {
      // Best-effort cleanup.
    }
    observer = undefined;
  }

  function recordComposerEditable() {
    if (editableRecorded || signal.aborted) return;
    editableRecorded = true;
    stopObserver();
    const editableAtMs = roundMs(safeNow());
    const freshNav = readWorkbenchNavigationTiming();
    const mergedNav = { ...nav, ...freshNav };
    const endpointsSummary: Record<string, RpcEndpointTiming> = {};
    for (const [endpoint, stats] of rpcEndpoints) {
      endpointsSummary[endpoint] = {
        count: stats.count,
        deduped: stats.deduped,
        firstStartMs: stats.firstStartMs,
        lastEndMs: stats.lastEndMs,
        totalDurationMs: roundMs(stats.totalDurationMs),
      };
    }
    emitWorkbenchClientTiming('composer-editable', {
      ...mergedNav,
      initAtMs,
      ...(htmlToInitMs !== undefined && { htmlToInitMs }),
      ...(bootstrapCalledAtMs !== undefined && { bootstrapCalledAtMs }),
      bundleCount,
      bundleSealedCount,
      bundleFallbackCount,
      ...(firstBundleStartMs !== undefined && { firstBundleStartMs }),
      ...(lastBundleEndMs !== undefined && { lastBundleEndMs }),
      bundleDownloadMs: roundMs(bundleDownloadMs),
      bundleExecMs: roundMs(bundleExecMs),
      ...(wsCreateAtMs !== undefined && { wsCreateAtMs }),
      ...(wsOpenAtMs !== undefined && { wsOpenAtMs }),
      ...(wsAdmitAtMs !== undefined && { wsAdmitAtMs }),
      ...(firstRpcStartAtMs !== undefined && { firstRpcStartAtMs }),
      ...(lastRpcEndAtMs !== undefined && { lastRpcEndAtMs }),
      rpcTotalCalls,
      rpcUpstreamCalls,
      rpcDedupedCalls,
      rpcInFlightDedupedCalls,
      rpcShortWindowHits,
      rpcErrorCalls,
      selectCount,
      ...(firstSelectStartMs !== undefined && { firstSelectStartMs }),
      ...(firstSelectEndMs !== undefined && { firstSelectEndMs }),
      ...(lastBundleEndMs !== undefined && {
        lastBundleToEditableMs: roundMs(
          Math.max(0, editableAtMs - lastBundleEndMs),
        ),
      }),
      ...(wsAdmitAtMs !== undefined && {
        wsAdmitToEditableMs: roundMs(Math.max(0, editableAtMs - wsAdmitAtMs)),
      }),
      ...(lastRpcEndAtMs !== undefined && {
        lastRpcToEditableMs: roundMs(
          Math.max(0, editableAtMs - lastRpcEndAtMs),
        ),
      }),
      rpcEndpoints: endpointsSummary,
    });
  }

  function startComposerObserver() {
    if (signal.aborted) return;
    try {
      if (
        typeof document === 'undefined' ||
        typeof document.getElementById !== 'function'
      )
        return;
      const app = document.getElementById('app');
      if (!app || typeof app.querySelector !== 'function') return;
      if (isComposerEditableInApp(app)) {
        recordComposerEditable();
        return;
      }
      if (typeof MutationObserver !== 'function') return;
      observer = new MutationObserver(() => {
        if (isComposerEditableInApp(app)) recordComposerEditable();
      });
      observer.observe(app, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [
          'contenteditable',
          'data-composer-input',
          'data-dsh-boot',
          'class',
          'style',
          'hidden',
          'inert',
          'aria-disabled',
        ],
      });
      observerTimeout = setTimeout(stopObserver, COMPOSER_OBSERVER_MAX_WAIT_MS);
      (observerTimeout as { unref?: () => void } | undefined)?.unref?.();
      signal.addEventListener('abort', stopObserver, { once: true });
    } catch {
      stopObserver();
    }
  }

  let observingSelection: AbortController | undefined;
  const stopSelectionObservation = () => {
    observingSelection?.abort();
    observingSelection = undefined;
  };
  startComposerObserver();
  if (typeof window !== 'undefined' && !signal.aborted) {
    observeActionLongTasks(signal);
    window.addEventListener('click', recordNewSessionClick, {
      capture: true,
      signal,
    });
    signal.addEventListener(
      'abort',
      () => {
        const actions = accountActionTimings();
        actions.click = undefined;
        actions.pending = undefined;
      },
      { once: true },
    );
  }

  return {
    onBootstrap() {
      if (bootstrapCalledAtMs === undefined)
        bootstrapCalledAtMs = roundMs(safeNow());
    },
    onBundleStart(sealed: boolean) {
      const start = safeNow();
      if (!editableRecorded) {
        bundleCount++;
        if (sealed) bundleSealedCount++;
        else bundleFallbackCount++;
        if (firstBundleStartMs === undefined)
          firstBundleStartMs = roundMs(start);
      }
      let downloadEndedAt: number | undefined;
      let execEnded = false;
      return {
        onDownloadEnd() {
          if (downloadEndedAt !== undefined) return;
          downloadEndedAt = safeNow();
          if (!editableRecorded)
            bundleDownloadMs += Math.max(0, downloadEndedAt - start);
        },
        onExecEnd() {
          if (execEnded) return;
          execEnded = true;
          const end = safeNow();
          if (!editableRecorded) {
            if (downloadEndedAt !== undefined)
              bundleExecMs += Math.max(0, end - downloadEndedAt);
            lastBundleEndMs = roundMs(end);
          }
        },
      };
    },
    onWsCreate() {
      if (wsCreateAtMs === undefined) wsCreateAtMs = roundMs(safeNow());
    },
    onWsOpen() {
      if (wsOpenAtMs === undefined) wsOpenAtMs = roundMs(safeNow());
    },
    onWsAdmit() {
      if (wsAdmitAtMs !== undefined) return;
      wsAdmitAtMs = roundMs(safeNow());
      emitWorkbenchClientTiming('ws-admitted', {
        initAtMs,
        ...(bootstrapCalledAtMs !== undefined && { bootstrapCalledAtMs }),
        bundleCount,
        bundleSealedCount,
        bundleFallbackCount,
        ...(firstBundleStartMs !== undefined && { firstBundleStartMs }),
        ...(lastBundleEndMs !== undefined && { lastBundleEndMs }),
        bundleDownloadMs: roundMs(bundleDownloadMs),
        bundleExecMs: roundMs(bundleExecMs),
        ...(wsCreateAtMs !== undefined && { wsCreateAtMs }),
        ...(wsOpenAtMs !== undefined && { wsOpenAtMs }),
        wsAdmitAtMs,
        ...(wsCreateAtMs !== undefined &&
          wsOpenAtMs !== undefined && {
            wsCreateToOpenMs: roundMs(Math.max(0, wsOpenAtMs - wsCreateAtMs)),
          }),
        ...(wsOpenAtMs !== undefined && {
          wsOpenToAdmitMs: roundMs(Math.max(0, wsAdmitAtMs - wsOpenAtMs)),
        }),
      });
    },
    onRpcStart(endpoint: string) {
      if (editableRecorded) return () => {};
      const start = safeNow();
      const startMs = roundMs(start);
      if (firstRpcStartAtMs === undefined) firstRpcStartAtMs = startMs;
      let finished = false;
      return (outcome) => {
        if (finished || editableRecorded) return;
        finished = true;
        const end = safeNow();
        const endMs = roundMs(end);
        const duration = Math.max(0, end - start);
        lastRpcEndAtMs = endMs;
        rpcTotalCalls++;
        const deduped =
          outcome === 'deduped-inflight' ||
          outcome === 'deduped-cache' ||
          outcome === 'deduped-error';
        if (outcome === 'upstream' || outcome === 'upstream-error')
          rpcUpstreamCalls++;
        if (deduped) rpcDedupedCalls++;
        if (outcome === 'deduped-inflight' || outcome === 'deduped-error')
          rpcInFlightDedupedCalls++;
        if (outcome === 'deduped-cache') rpcShortWindowHits++;
        if (
          outcome === 'upstream-error' ||
          outcome === 'deduped-error' ||
          outcome === 'local-error'
        )
          rpcErrorCalls++;
        let bucket = rpcEndpoints.get(endpoint);
        if (!bucket && rpcEndpoints.size < 32) {
          bucket = {
            count: 0,
            deduped: 0,
            firstStartMs: startMs,
            lastEndMs: endMs,
            totalDurationMs: 0,
          };
          rpcEndpoints.set(endpoint, bucket);
        }
        if (bucket) {
          bucket.count++;
          if (deduped) bucket.deduped++;
          bucket.lastEndMs = endMs;
          bucket.totalDurationMs += duration;
        }
      };
    },
    stopSelectionObservation,
    onSelectStart(kind) {
      const started = safeNow();
      const actions = accountActionTimings();
      const action =
        kind === 'new'
          ? (actions.pending ?? actions.click ?? actionTiming(started))
          : undefined;
      if (action) {
        actions.pending = undefined;
        actions.click = undefined;
        action.mark('browser', 'select');
      }
      const startup = !editableRecorded;
      if (startup) {
        selectCount++;
        firstSelectStartMs ??= roundMs(started);
      }
      const checkpoints: Partial<Record<SelectionCheckpoint, number>> = {};
      let finished = false;
      return {
        timingId: action?.id,
        mark(phase) {
          if (!finished) checkpoints[phase] ??= roundMs(safeNow() - started);
          action?.mark('browser', phase);
        },
        finish(outcome) {
          if (finished) return;
          finished = true;
          const ended = safeNow();
          if (startup && !editableRecorded) firstSelectEndMs ??= roundMs(ended);
          emitWorkbenchClientTiming('selection', {
            kind,
            outcome,
            startup,
            durationMs: roundMs(ended - started),
            intentReadyMs: checkpoints.intent,
            navigationReadyMs: checkpoints.navigation,
            hostReceiptMs: checkpoints.receipt,
            directoryPublishedMs: checkpoints.directory,
          });
        },
        watchEditable(root, nativeSessionId) {
          if (!action || signal.aborted || root.aborted) return;
          stopSelectionObservation();
          observingSelection = new AbortController();
          const active = AbortSignal.any([
            signal,
            root,
            observingSelection.signal,
          ]);
          actions.roots.set(root, action);
          actions.nativeRoots.set(nativeSessionId, root);
          active.addEventListener(
            'abort',
            () => {
              if (actions.nativeRoots.get(nativeSessionId) === root)
                actions.nativeRoots.delete(nativeSessionId);
            },
            { once: true },
          );
          watchRootEditable(active, nativeSessionId, (checkpoint) =>
            action.mark('browser', checkpoint),
          );
        },
      };
    },
    onFirstPrompt: startPromptTiming,
  };
}

function actionTiming(start: number) {
  const id = globalThis.crypto?.randomUUID?.();
  const recorded = new Set<string>();
  return {
    id,
    mark(
      stage: 'browser' | 'prompt',
      checkpoint: string,
      from = start,
      streamRef?: string,
      seenAt = safeNow(),
    ) {
      const key = stage + checkpoint + (streamRef ?? '');
      if (!id || (recorded.has(key) && checkpoint !== 'followRetry')) return;
      recorded.add(key);
      const longTasks =
        stage === 'browser' && checkpoint === 'editable'
          ? accountActionTimings().longTasks.filter(
              ({ startTime }) => startTime >= start && startTime <= seenAt,
            )
          : undefined;
      emitWorkbenchClientTiming('action', {
        timingId: id,
        stage,
        checkpoint,
        elapsedMs: roundMs(seenAt - from),
        ...(streamRef && { streamRef }),
        ...(longTasks && {
          longTaskCount: longTasks.length,
          longTaskMs: roundMs(
            longTasks.reduce((sum, task) => sum + task.duration, 0),
          ),
        }),
      });
    },
  };
}

type ActionTiming = ReturnType<typeof actionTiming>;
type AccountActionTimings = {
  click?: ActionTiming;
  pending?: ActionTiming;
  roots: WeakMap<AbortSignal, ActionTiming>;
  nativeRoots: Map<string, AbortSignal>;
  longTasks: { startTime: number; duration: number }[];
};
const actionTimingKey = Symbol.for('allrice.account-workbench.action-timing');
const newActionTimings = (): AccountActionTimings => ({
  roots: new WeakMap(),
  nativeRoots: new Map(),
  longTasks: [],
});
const nonBrowserTimings = newActionTimings();

function accountActionTimings() {
  if (typeof window === 'undefined') return nonBrowserTimings;
  // Selection and its UI can be loaded by separate browser bundles.
  const page = window as Window & { [actionTimingKey]?: AccountActionTimings };
  return (page[actionTimingKey] ??= newActionTimings());
}

function observeActionLongTasks(signal: AbortSignal) {
  if (
    typeof PerformanceObserver === 'undefined' ||
    !PerformanceObserver.supportedEntryTypes?.includes('longtask')
  )
    return;
  try {
    const { longTasks } = accountActionTimings();
    const observer = new PerformanceObserver((list) => {
      for (const { startTime, duration } of list.getEntries())
        longTasks.push({ startTime, duration });
      if (longTasks.length > 64) longTasks.splice(0, longTasks.length - 64);
    });
    observer.observe({ type: 'longtask' });
    signal.addEventListener(
      'abort',
      () => {
        observer.disconnect();
        longTasks.length = 0;
      },
      { once: true },
    );
  } catch {
    // Performance observation is optional in the resident browser.
  }
}

function recordNewSessionClick(event: MouseEvent) {
  if (
    event.isTrusted &&
    event.target instanceof Element &&
    event.target.closest('button[aria-label$=" 开新会话"]')
  ) {
    const click = actionTiming(safeNow());
    accountActionTimings().click = click;
    click.mark('browser', 'click');
  } else accountActionTimings().click = undefined;
}

function watchRootEditable(
  signal: AbortSignal,
  nativeSessionId: string,
  mark: (checkpoint: 'nativeMount' | 'editable' | 'focusin') => void,
) {
  if (
    typeof document === 'undefined' ||
    typeof document.getElementById !== 'function' ||
    typeof MutationObserver === 'undefined'
  )
    return;
  const mount = document.getElementById('app');
  if (!mount || typeof mount.querySelectorAll !== 'function') return;
  const app = mount;
  const observer = new MutationObserver(check);
  const timeout = setTimeout(stop, COMPOSER_OBSERVER_MAX_WAIT_MS);
  let editable = false;
  let focused = false;
  function stop() {
    clearTimeout(timeout);
    observer.disconnect();
    app.removeEventListener('focusin', onFocus);
    signal.removeEventListener('abort', stop);
  }
  function onFocus(event: FocusEvent) {
    const target = event.target;
    if (
      !(target instanceof HTMLElement) ||
      !target.matches('[data-composer-input][contenteditable="true"]')
    )
      return;
    const content = target.closest<HTMLElement>(
      '[data-conversation-content][data-conversation-session]',
    );
    if (
      content?.dataset.conversationSession !== nativeSessionId ||
      content.closest('[data-sidebar-right-panel]')
    )
      return;
    focused = true;
    mark('focusin');
    if (editable) stop();
  }
  const observed: MutationObserverInit = {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      'class',
      'style',
      'hidden',
      'contenteditable',
      'data-conversation-session',
      'data-composer-input',
      'inert',
      'aria-disabled',
      'disabled',
    ],
  };
  function check() {
    if (signal.aborted) return;
    const content = Array.from(
      app.querySelectorAll<HTMLElement>(
        '[data-conversation-content][data-conversation-session]',
      ),
    ).find(
      (element) =>
        element.dataset.conversationSession === nativeSessionId &&
        !element.closest('[data-sidebar-right-panel]') &&
        isElementVisiblyEditable(element),
    );
    if (!content) return;
    mark('nativeMount');
    if (isComposerEditableInApp(content)) {
      editable = true;
      mark('editable');
      observer.disconnect();
      if (focused) stop();
    }
  }
  observer.observe(app, observed);
  app.addEventListener('focusin', onFocus);
  signal.addEventListener('abort', stop, { once: true });
  check();
}

export function markAccountRootTiming(
  root: AbortSignal,
  checkpoint:
    | 'nativeSessionSeen'
    | 'workspaceMemberSeen'
    | 'retainStart'
    | 'flushStart'
    | 'flushEnd'
    | 'nativeOpenStart'
    | 'nativeOpenEnd'
    | 'historyOpen'
    | 'queueReady'
    | 'guide-prefetch',
) {
  if (!root.aborted)
    accountActionTimings().roots.get(root)?.mark('browser', checkpoint);
}

export function noteAccountGuidePreparation(root: AbortSignal) {
  markAccountRootTiming(root, 'guide-prefetch');
}

export function followAccountActionTiming(
  nativeSessionId: string,
  connectionId: string,
  streamId: string,
) {
  const actions = accountActionTimings();
  const root = actions.nativeRoots.get(nativeSessionId);
  const action = root && actions.roots.get(root);
  if (!action || !root || !globalThis.crypto?.subtle) return;
  const flow = crypto.subtle
    .digest(
      'SHA-256',
      new TextEncoder().encode(JSON.stringify([connectionId, streamId])),
    )
    .then(
      (bytes) =>
        Array.from(new Uint8Array(bytes, 0, 8), (byte) =>
          byte.toString(16).padStart(2, '0'),
        ).join(''),
      () => undefined,
    );
  return (checkpoint: 'followFirstFrame' | 'followRetry') => {
    if (actions.nativeRoots.get(nativeSessionId) !== root) return;
    const seenAt = safeNow();
    void flow.then((streamRef) => {
      if (streamRef)
        action.mark('browser', checkpoint, undefined, streamRef, seenAt);
    });
  };
}

function startPromptTiming(root: AbortSignal) {
  const began = safeNow();
  const timing = accountActionTimings().roots.get(root) ?? actionTiming(began);
  const mark = (
    checkpoint: 'send' | 'submit' | 'pending' | 'lookup' | 'admission',
  ) => timing.mark('prompt', checkpoint, began);
  mark('send');
  return { id: timing.id, mark };
}

let viewTimingSequence = 0;

export function beginAccountViewTiming(
  action: 'switch' | 'create' | 'initial' | 'sidebar',
) {
  const start = safeNow();
  const viewSequence = ++viewTimingSequence;
  const actions = accountActionTimings();
  const timing =
    action === 'create' ? (actions.click ?? actionTiming(start)) : undefined;
  if (timing) {
    actions.click = undefined;
    actions.pending = timing;
  }
  return (checkpoint: 'native-open' | 'editable' | 'failed' | 'cancelled') => {
    if (actions.pending === timing) actions.pending = undefined;
    if (checkpoint === 'native-open') timing?.mark('browser', checkpoint);
    emitWorkbenchClientTiming('selection', {
      action,
      checkpoint,
      viewSequence,
      elapsedMs: roundMs(safeNow() - start),
      ...(timing && { timingId: timing.id }),
    });
  };
}
