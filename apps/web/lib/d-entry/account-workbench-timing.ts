type WorkbenchClientTimingPhase =
  'workbench-init' | 'ws-admitted' | 'composer-editable' | 'selection';

type SelectionCheckpoint = 'navigation' | 'receipt' | 'directory';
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
  onSelectStart(kind: 'switch' | 'new'): {
    mark(phase: SelectionCheckpoint): void;
    finish(outcome: SelectionOutcome): void;
  };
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

  startComposerObserver();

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
    onSelectStart(kind) {
      const started = safeNow();
      const startup = !editableRecorded;
      if (startup) {
        selectCount++;
        firstSelectStartMs ??= roundMs(started);
      }
      const checkpoints: Partial<Record<SelectionCheckpoint, number>> = {};
      let finished = false;
      return {
        mark(phase) {
          if (!finished) checkpoints[phase] ??= roundMs(safeNow() - started);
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
            navigationReadyMs: checkpoints.navigation,
            hostReceiptMs: checkpoints.receipt,
            directoryPublishedMs: checkpoints.directory,
          });
        },
      };
    },
  };
}

let viewTimingSequence = 0;

export function beginAccountViewTiming(
  action: 'switch' | 'create' | 'initial' | 'sidebar',
) {
  const start = safeNow();
  const viewSequence = ++viewTimingSequence;
  return (
    checkpoint: 'preview' | 'native-open' | 'editable' | 'failed' | 'cancelled',
  ) =>
    emitWorkbenchClientTiming('selection', {
      action,
      checkpoint,
      viewSequence,
      elapsedMs: roundMs(safeNow() - start),
    });
}
