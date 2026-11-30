'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, StateDot } from '@deepseek-ai/dsh-client-ui-primitives';
import {
  ChatSessionSchema,
  DEntryPageReconnectSchema,
  DEntrySelectionInputSchema,
  type DEntryIdentity,
  type DEntryPageReconnect,
  type DEntryNativePrewarmTicket,
  type DEntrySelectionInput,
} from '@allrice/contracts';
import {
  openNativePageCarrier,
  pendingPageResult,
} from '../../../lib/d-entry/page-carrier';
import {
  pageClosing,
  pageCompletion,
  pageDirectoryChanged,
  pageDirectoryLoginChanged,
  pageDirectoryRefresh,
  pageDocumentReady,
  pageEditorMounted,
  pageMuxAttach,
  pageNavigate,
  pageEmployeeArchived,
  pageSwitchReady,
  pageSkillsRefreshed,
  pageThreadSwitchCancel,
  pageThreadSwitchPrepare,
  pageThreadSwitchPrepared,
  pageThreadSelected,
  pageNativeThreadSelected,
  pageNativeThreadRegistered,
  pageWorkbenchCommand,
  pageWorkbenchState,
  pageRevoked,
  pageStartupFailed,
  readCreationSelection,
  readPageMessage,
  sendPageMessage,
  setCreationSelection,
  type ActiveSessionArchiveHost,
  type WorkbenchCommand,
} from '../../../lib/d-entry/page-messages';
import { takePageMuxPort } from '../../../lib/d-entry/page-mux-handoff';
import {
  cancelEmployeeCapacityWait,
  EmployeeEntryError,
  employeeEntryQuery,
  prepareEmployeeEntry,
  prewarmEmployeeEntry,
  readEmployeeEntryIdentity,
  type EmployeePrewarmProgress,
} from '../../../lib/d-entry/entry-client';
import { warmPublicProfileAssets } from '../../../lib/d-entry/public-profile-warmup';
import {
  checkPageReconnect,
  reconnectDocumentError,
  startPageReconnect,
} from '../../../lib/d-entry/page-reconnect';
import {
  acknowledgePageNavigation,
  sealIdlePageWrites,
  sealParkedPageIfIdle,
} from '../../../lib/d-entry/page-write-safety';
import {
  createEmployeeMemoryPageWrites,
  type EmployeeMemoryDraftSlot,
} from '../../../lib/memory/employee-memory-page-writes';
import styles from './employee-native-page.module.css';
import {
  EmployeeNativeFrameShell,
  readFrameIntent,
  type EmployeeFrameOwner,
} from './employee-native-frame-shell';

const noStartupAssets: readonly string[] = [];

type Status =
  | 'warming'
  | 'accepted'
  | 'starting'
  | 'restarting'
  | 'waiting-for-capacity'
  | 'restart-confirmation'
  | 'opening'
  | 'ready'
  | 'cancelled'
  | 'failed'
  | 'asset-timeout'
  | 'selection-unavailable'
  | 'sign-in'
  | 'forbidden'
  | 'denied'
  | 'closing'
  | 'unknown';

// Only the browser's wait is bounded. The Worker owns each admitted VM start.
const entryWaitMs = 5 * 60_000;
const warmUpgradeWaitMs = 3_000;
const liveSwitchWaitMs = 10_000;
const closingNoticeMs = 10_000;
const closingConfirmationMs = 60_000;

type ThreadHandoff = {
  selection: DEntrySelectionInput & { threadId: string };
  requestId: string;
  submitted?: boolean;
  scopeId?: string;
  restored?: boolean;
  parked?: boolean;
};

type ActiveArchive = {
  navigation?: {
    selection: DEntrySelectionInput;
    reopen: boolean;
    operationId?: string;
  };
  withdrawn?: () => void;
  joined: Promise<void>;
};

type EntryWarmup = {
  selection: DEntrySelectionInput;
  lifetime: AbortController;
  result: Promise<void>;
  stopAssetDownloads(): void;
  readIdentity():
    Awaited<ReturnType<typeof readEmployeeEntryIdentity>> | undefined;
  progress: {
    current?: { state: EmployeePrewarmProgress; activeLimit?: number };
    ticket?: DEntryNativePrewarmTicket;
    show?(state: EmployeePrewarmProgress, activeLimit?: number): void;
  };
};

function startEntryWarmup(
  selection: DEntrySelectionInput,
  lifetime: AbortController,
  startupAssetUrls: readonly string[],
  ticket?: DEntryNativePrewarmTicket,
  foregroundOpen?: boolean,
): EntryWarmup {
  const progress: EntryWarmup['progress'] = {};
  const assets = new AbortController();
  let identity: ReturnType<EntryWarmup['readIdentity']>;
  const result = prewarmEmployeeEntry(selection, lifetime.signal, {
    ticket,
    trigger: foregroundOpen ? 'open' : 'page',
    ready(checked) {
      if (selection.threadId) identity = checked;
    },
    accepted(accepted) {
      progress.ticket = accepted;
      void warmPublicProfileAssets(
        startupAssetUrls,
        AbortSignal.any([lifetime.signal, assets.signal]),
      );
    },
    progress(state, activeLimit) {
      progress.current = { state, activeLimit };
      progress.show?.(state, activeLimit);
    },
  });
  void result.catch(() => {}); // setup reports the result for this selection.
  return {
    selection,
    lifetime,
    result,
    progress,
    stopAssetDownloads: () => assets.abort(),
    readIdentity: () => identity,
  };
}

async function recoverEmployeeSelection(
  target: DEntrySelectionInput,
  identity: DEntryIdentity,
  signal: AbortSignal,
) {
  const read = (selection: DEntrySelectionInput) =>
    readEmployeeEntryIdentity(selection, signal, 'execute').catch(
      (error: unknown) => {
        if (
          error instanceof EmployeeEntryError &&
          [403, 404, 409].includes(error.status) &&
          !error.reason
        )
          return null;
        throw error;
      },
    );
  const { threadId, ...employee } = target;
  const next = await read(employee);
  const path = (params: Record<string, string>) =>
    '/chatflow/4.0?' + new URLSearchParams(params);
  if (!next) return path({ workspaceId: employee.workspaceId });
  if (
    next.organizationId !== identity.organizationId ||
    next.personId !== identity.personId
  )
    return;
  const thread = threadId ? await read(target) : next;
  // Losing a selected thread is not an intent to create its replacement.
  if (!thread) return;
  if (
    next.employeeRevision !== identity.employeeRevision ||
    next.employeeVersionId !== identity.employeeVersionId
  )
    return path(threadId && thread ? { ...employee, threadId } : employee);
}

async function waitForVisibleEntry(signal: AbortSignal) {
  signal.throwIfAborted();
  if (!document.hidden) return;
  await new Promise<void>((resolve, reject) => {
    const visible = () => {
      if (document.hidden) return;
      document.removeEventListener('visibilitychange', visible);
      signal.removeEventListener('abort', abort);
      resolve();
    };
    const abort = () => reject(signal.reason);
    document.addEventListener('visibilitychange', visible, { signal });
    signal.addEventListener('abort', abort, { once: true });
  });
}

type EmployeeNativePageProps = {
  query: string;
  prepare?: boolean;
  initialUnavailable?: boolean;
  startupAssetUrls?: readonly string[];
  warmIdentity?: DEntryIdentity;
  outerSidebar?: boolean;
};

export function EmployeeNativePage(props: EmployeeNativePageProps) {
  const initial =
    props.prepare && !props.initialUnavailable && readFrameIntent(props.query);
  if (!initial) return <EmployeeNativePane {...props} />;
  return (
    <EmployeeNativeFrameShell
      initial={initial}
      outerSidebar={props.outerSidebar}
      renderFrame={(frame, owner, pendingArea) => (
        <EmployeeNativePane
          {...props}
          query={frame.query}
          warmIdentity={
            frame.query === props.query ? props.warmIdentity : undefined
          }
          owner={owner}
          pendingArea={pendingArea}
          backgroundSource={frame.backgroundSource}
        />
      )}
      fallback={(status, stop) => (
        <EntryStatus
          status={status}
          settled
          stop={stop}
          retry={() => location.reload()}
        />
      )}
    />
  );
}

function EmployeeNativePane({
  query,
  prepare = false,
  initialUnavailable = false,
  startupAssetUrls = noStartupAssets,
  warmIdentity,
  outerSidebar = false,
  owner,
  pendingArea,
  backgroundSource,
}: EmployeeNativePageProps & {
  owner?: EmployeeFrameOwner;
  pendingArea?: HTMLElement | null;
  backgroundSource?: string;
}) {
  const assetUrls = useRef(startupAssetUrls);
  const frame = useRef<HTMLIFrameElement>(null);
  const frameSelection = useRef<DEntrySelectionInput | undefined>(undefined);
  const [source, setSource] = useState<string>();
  const [heldSource, setHeldSource] = useState<string>();
  const [reconnectStatus, setReconnectStatus] = useState<
    'trying' | 'offline' | 'failed'
  >();
  const retryReconnect = useRef<(() => void) | undefined>(undefined);
  const [standaloneMemoryWrites] = useState(createEmployeeMemoryPageWrites);
  const bindMemoryWrites = owner?.bindMemoryWrites ?? standaloneMemoryWrites;
  const [failed, setFailed] = useState(false);
  const [status, setStatus] = useState<Status>(
    initialUnavailable ? 'failed' : prepare && !query ? 'denied' : 'warming',
  );
  const [settled, setSettled] = useState(false);
  const [activeLimit, setActiveLimit] = useState<number>();
  const [activation, setActivation] = useState<{
    query: string;
    confirmedQuery?: string;
    foregroundOpen?: boolean;
    warmup?: EntryWarmup;
    retainFrame?: boolean;
    ticket?: DEntryNativePrewarmTicket;
    warmIdentity?: DEntryIdentity;
    backgroundSource?: string;
  }>({ query, warmIdentity, backgroundSource });
  const activeQuery = activation.query;
  const loaded = useRef<((node: HTMLIFrameElement) => void) | undefined>(
    undefined,
  );
  const replace = useRef<(() => void) | undefined>(undefined);
  const cancel = useRef<(() => void) | undefined>(undefined);
  const resume = useRef<((foregroundOpen?: boolean) => void) | undefined>(
    undefined,
  );
  const pendingWarmup = useRef<EntryWarmup | undefined>(undefined);
  const nextQuery = useRef(query);
  const displayedQuery = useRef(query);
  const lastPropQuery = useRef(query);
  if (lastPropQuery.current !== query) {
    lastPropQuery.current = query;
    nextQuery.current = query;
  }

  useEffect(() => {
    assetUrls.current = startupAssetUrls;
  }, [startupAssetUrls]);

  useEffect(() => {
    const discardPending = () => pendingWarmup.current?.lifetime.abort();
    window.addEventListener('pagehide', discardPending);
    return () => {
      window.removeEventListener('pagehide', discardPending);
      discardPending();
    };
  }, []);

  useEffect(() => {
    displayedQuery.current = activeQuery;
    const pending = pendingWarmup.current;
    pendingWarmup.current = undefined;
    if (pending && pending !== activation.warmup) pending.lifetime.abort();
    if (initialUnavailable || (prepare && !activeQuery)) {
      activation.warmup?.lifetime.abort();
      setStatus(initialUnavailable ? 'failed' : 'denied');
      setSettled(true);
      const changeSelection = () => setActivation({ query: nextQuery.current });
      replace.current = changeSelection;
      return () => {
        if (replace.current === changeSelection) replace.current = undefined;
      };
    }
    const lifetime = activation.warmup?.lifetime ?? new AbortController();
    const speculative = activation.backgroundSource;
    const warmAssetDownloads = new AbortController();
    let carrier: ReturnType<typeof openNativePageCarrier> | undefined;
    let scopeId: string | undefined;
    let unbindMemoryWrites: (() => void) | undefined;
    let memoryDraft: EmployeeMemoryDraftSlot | undefined;
    let resourceScopeId: string | undefined;
    const nativeRegisteredThreads = new Set<string>();
    let nativeSelection:
      | {
          requestId: string;
          selection: DEntrySelectionInput;
          reopen: boolean;
          parked?: boolean;
        }
      | undefined;
    let queuedRowSelection:
      | { selection: DEntrySelectionInput; reopen: boolean; parked?: boolean }
      | undefined;
    let documentIdentity: DEntryIdentity | undefined;
    let queuedCreation: string | undefined;
    let archiveForOuter:
      ((id: string, stop: boolean) => Promise<Response>) | undefined;
    let navigating = false;
    let navigationClosed = false;
    let pendingNavigation:
      { target: string; query: string; archiveHandoff: boolean } | undefined;
    let retired = false;
    let mounted = false;
    let editorMounted = false;
    let bindingRef: string | undefined;
    let recovering: AbortController | undefined;
    let recoveryNeedsJoin = false;
    let retiringRecovery = false;
    let predecessorJoined = false;
    let replacementJoinUnknown = false;
    const replacementJoins = new Set<Promise<void>>();
    let reconnectMount: ReturnType<typeof pendingPageResult<void>> | undefined;
    let releaseHeld: (() => void) | undefined;
    let unregisterArchive: (() => void) | undefined;
    let documentStarted = false;
    let mountObserver: MutationObserver | undefined;
    let discardingPendingDocument = false;
    let remoteRevoked = false;
    let activeArchive: ActiveArchive | undefined;
    const unconfirmedArchives = new Set<string>();
    const archiveLifetime = new AbortController();
    const archiveHost: ActiveSessionArchiveHost = window;
    let selectedQuery = activation.confirmedQuery;
    let selectedEmployee: DEntrySelectionInput | undefined;
    let nextWarmup: EntryWarmup | undefined;
    let warmup = activation.warmup;
    const capacityCancellation = new AbortController();
    let ticket = activation.ticket;
    let resumable = false;
    let superseded = false;
    let timer: number | undefined;
    let closingNotice: number | undefined;
    let closingConfirmation: number | undefined;
    let replacing: Promise<boolean> | undefined;
    let detached = false;
    let switchReady = false;
    let switching: ThreadHandoff | undefined;
    // Another employee can take the address bar before this leaf's handoff
    // completes. Only replay the last history selection sent to this leaf.
    let restoredQuery: string | undefined;
    let switchTimer: number | undefined;
    let local = pendingPageResult<'closed' | 'unknown'>();
    const retainedDocument = activation.retainFrame
      ? frame.current?.contentDocument
      : undefined;
    if (!activation.retainFrame) {
      frameSelection.current = undefined;
      setSource(undefined);
    }
    setFailed(false);
    setStatus('warming');
    setSettled(false);
    function sendToFrame(data: object) {
      const peer = frame.current?.contentWindow;
      if (peer) sendPageMessage(peer, data);
    }
    const send = (type: string, state?: 'closed' | 'unknown') => {
      if (scopeId) sendToFrame({ type, scopeId, state });
    };
    function close() {
      return carrier?.close().then(
        () => {
          send(pageCompletion, 'closed');
          return 'closed' as const;
        },
        () => {
          send(pageCompletion, 'unknown');
          return 'unknown' as const;
        },
      );
    }
    function matchesDocument(url: string) {
      const address = new URL(url);
      const path = '/chatflow/4.0/document';
      return (
        address.origin === location.origin &&
        ((address.pathname === path &&
          address.searchParams.getAll('scopeId').length === 1 &&
          address.searchParams.get('scopeId') === scopeId) ||
          address.pathname.startsWith(path + '/' + scopeId + '/'))
      );
    }
    function retire(showClosing = true) {
      if (replacing) return replacing;
      retiringRecovery = recoveryNeedsJoin;
      recovering?.abort();
      warmup?.stopAssetDownloads();
      warmAssetDownloads.abort();
      if (prepare && showClosing) {
        closingNotice = window.setTimeout(
          () => setStatus('closing'),
          closingNoticeMs,
        );
        // Loss of either completion signal must not leave a perpetual spinner
        // or enable a new page without the old page's actual close proof.
        closingConfirmation = window.setTimeout(
          () => setStatus('unknown'),
          closingConfirmationMs,
        );
      }
      replacing = (async () => {
        const recoveryJoined = async () => {
          if (!retiringRecovery) return true;
          await Promise.all(replacementJoins);
          return predecessorJoined && !replacementJoinUnknown;
        };
        // A render change keeps the old iframe and its authenticated sender
        // attached until both halves have settled.
        if (!mounted || !frame.current) {
          // A dispatched open can be creating the irreversible native root.
          // Stop taking its result into the UI, then close after it settles.
          if (!speculative && prepare && carrier?.dispatched)
            await carrier.ready.catch(() => {});
          lifetime.abort();
          const [remote] = await Promise.all([close(), setting]);
          return remote !== 'unknown' && (await recoveryJoined());
        }
        send(pageRevoked);
        // A request stalled before its first HTML never installed a local
        // lifecycle. Cancel that navigation, and observe the blank document
        // before confirming local closure. An issued document still joins.
        if (!documentStarted) {
          try {
            const win = frame.current.contentWindow;
            const previous = frame.current.contentDocument;
            if (
              win &&
              previous &&
              (previous.URL === 'about:blank' ||
                previous === retainedDocument ||
                (matchesDocument(previous.URL) &&
                  !Reflect.get(win, '__ALLRICE_EMPLOYEE_DOCUMENT__')))
            ) {
              discardingPendingDocument = true;
              win.stop();
              win.location.replace('about:blank');
            }
          } catch {
            // An uninspectable document must supply its real completion.
          }
        }
        const [remote, entry] = await Promise.all([close(), local.promise]);
        return (
          remote === 'closed' && entry === 'closed' && (await recoveryJoined())
        );
      })()
        .then((closed) => {
          // The closing carrier can suppress a title notice whose write made
          // it into the directory just before the Worker joined.
          if (closed) owner?.directoryChanged();
          return closed;
        })
        .catch(() => false)
        .finally(() => {
          window.clearTimeout(closingNotice);
          window.clearTimeout(closingConfirmation);
        });
      return replacing;
    }
    function commitRoute(
      query: string,
      push?: boolean,
      creationRequestId?: string,
    ) {
      if (owner) owner.route(query, push, creationRequestId);
      else if (push)
        history.pushState(history.state, '', '/chatflow/4.0?' + query);
      else if (push === false)
        history.replaceState(history.state, '', '/chatflow/4.0?' + query);
    }
    function finish(
      status:
        | 'cancelled'
        | 'failed'
        | 'asset-timeout'
        | 'forbidden'
        | 'selection-unavailable'
        | 'sign-in'
        | 'restart-confirmation',
      retainTicket = status === 'cancelled',
      join?: Promise<void>,
    ) {
      if (navigating || replace.current !== applyQuery) return;
      if (speculative && owner && !editorMounted) {
        owner.revoked();
        return;
      }
      if (switching?.restored && restoredQuery !== undefined)
        nextQuery.current = restoredQuery;
      navigating = true;
      mountObserver?.disconnect();
      resumable = retainTicket;
      const authorityLost = status === 'sign-in' || status === 'forbidden';
      if (authorityLost) setSettled(true);
      window.clearTimeout(timer);
      setStatus(status);
      void Promise.all([retire(!authorityLost), join]).then(([closed]) => {
        if (replace.current !== applyQuery) return;
        if (closed) {
          retired = true;
          if (nextQuery.current !== displayedQuery.current) {
            activateSelection(nextQuery.current);
            return;
          }
          frameSelection.current = undefined;
          setSource(undefined);
          setStatus(status);
          setSettled(true);
        } else if (authorityLost) {
          setSource(undefined);
          setSettled(true);
        } else setStatus('unknown');
      });
    }
    function failedDocument(state: 'closed' | 'unknown') {
      if (recovering && !retiringRecovery) {
        reconnectMount?.reject(new EmployeeEntryError(503));
        return;
      }
      local.resolve(state);
      if (prepare) finish('failed');
      else {
        setFailed(true);
        void close();
      }
    }
    const documentLoaded = (node: HTMLIFrameElement) => {
      if (!scopeId || node !== frame.current || !mounted) return;
      try {
        const doc = node.contentDocument;
        if (doc?.URL === 'about:blank') {
          if (discardingPendingDocument && !documentStarted)
            local.resolve('closed');
          return;
        }
        if (!doc) return failedDocument('unknown');
        const exact = matchesDocument(doc.URL);
        const child = node.contentWindow as
          | (Window & { __ALLRICE_EMPLOYEE_DOCUMENT__?: { scopeId: string } })
          | null;
        if (
          exact &&
          child?.__ALLRICE_EMPLOYEE_DOCUMENT__?.scopeId === scopeId
        ) {
          if (owner && doc.documentElement)
            doc.documentElement.inert = !owner.interactive();
          documentStarted = true;
          return;
        }
        if (discardingPendingDocument && exact && !documentStarted) return;
        if (recovering && !retiringRecovery && exact) {
          reconnectMount?.reject(reconnectDocumentError(doc));
          return;
        }
        // The two authenticated document handlers return a JSON problem
        // before any owned document exists. An uninspectable or changed
        // document has no equivalent local completion proof.
        failedDocument(
          exact && !documentStarted && doc.contentType === 'application/json'
            ? 'closed'
            : 'unknown',
        );
      } catch {
        failedDocument('unknown');
      }
    };
    loaded.current = documentLoaded;
    function activateSelection(
      query: string,
      warmup?: EntryWarmup,
      reuseFrame = true,
    ) {
      const params = new URLSearchParams(query);
      const same = (key: 'workspaceId' | 'employeeInstanceId') =>
        params.getAll(key).length === 1 &&
        params.get(key) === frameSelection.current?.[key];
      setActivation({
        query,
        warmup,
        // Old local/remote resources have already joined. Keep the DOM frame
        // while the new thread obtains its own page scope and document.
        retainFrame:
          reuseFrame &&
          !!frame.current &&
          same('workspaceId') &&
          same('employeeInstanceId'),
      });
    }
    const applyQuery = () => {
      if (recovering) return;
      if (navigating) {
        if (nextQuery.current !== displayedQuery.current) {
          nextWarmup?.lifetime.abort();
          nextWarmup = undefined;
          superseded = true;
        }
        if (retired && nextQuery.current !== displayedQuery.current)
          activateSelection(nextQuery.current);
        return;
      }
      navigating = true;
      window.clearTimeout(timer);
      void retire().then((closed) => {
        if (replace.current !== applyQuery) return;
        if (closed) activateSelection(nextQuery.current);
        else if (prepare) setStatus('unknown');
        else setFailed(true);
      });
    };
    replace.current = applyQuery;
    cancel.current = () => {
      if (navigating) return;
      const current = warmup;
      const pendingTicket = current?.progress.ticket;
      if (
        !current ||
        !pendingTicket ||
        current.progress.current?.activeLimit === undefined
      )
        return finish('cancelled');
      const joined = cancelEmployeeCapacityWait(
        current.selection,
        pendingTicket,
        capacityCancellation.signal,
      ).then(
        (expired) => {
          if (expired) {
            ticket = undefined;
            current.progress.ticket = undefined;
          }
        },
        () => {
          // The local wait is cancelled. Explicit continuation can check the
          // same ticket if the remote cancellation had no confirmed outcome.
        },
      );
      finish('cancelled', true, joined);
    };
    resume.current = (foregroundOpen) => {
      const query = nextQuery.current;
      setActivation({
        query,
        confirmedQuery:
          query === displayedQuery.current ? selectedQuery : undefined,
        foregroundOpen: query === displayedQuery.current && foregroundOpen,
        ticket:
          resumable && query === displayedQuery.current
            ? (ticket ?? warmup?.progress.ticket)
            : undefined,
      });
    };
    function navigate(
      selection: DEntrySelectionInput,
      reopen = false,
      archivedThread?: string,
      operationId?: string,
    ) {
      const params = new URLSearchParams(
        Object.entries(selection).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      );
      const newThread = prepare && !selection.threadId && !reopen;
      const target =
        params.toString() + (newThread ? '&new=' + (operationId ?? '') : '');
      if (pendingNavigation?.target === target) return;
      if (newThread) params.set('new', operationId ?? crypto.randomUUID());
      const joining = !!pendingNavigation;
      pendingNavigation = {
        target,
        query: params.toString(),
        archiveHandoff:
          pendingNavigation?.archiveHandoff ?? archivedThread !== undefined,
      };
      if (joining) {
        nextWarmup?.lifetime.abort();
        nextWarmup = undefined;
        return;
      }
      navigating = true;
      window.clearTimeout(timer);
      const sameEmployee =
        prepare &&
        location.pathname === '/chatflow/4.0' &&
        selectedEmployee?.workspaceId === selection.workspaceId &&
        selectedEmployee.employeeInstanceId === selection.employeeInstanceId;
      if (sameEmployee && !document.hidden) {
        nextWarmup = startEntryWarmup(
          selection,
          new AbortController(),
          assetUrls.current,
        );
      }
      void retire().then(async (closed) => {
        if (replace.current !== applyQuery || detached) return;
        if (closed && archivedThread && owner) {
          const login = await owner.confirmLogin().catch(() => undefined);
          if (replace.current !== applyQuery || detached || login === false)
            return;
          if (login === undefined) {
            nextWarmup?.lifetime.abort();
            nextWarmup = undefined;
            nextQuery.current = pendingNavigation!.query;
            pendingNavigation = undefined;
            setStatus('failed');
            setSettled(true);
            return;
          }
        }
        const query = pendingNavigation!.query;
        pendingNavigation = undefined;
        const warmup = nextWarmup;
        nextWarmup = undefined;
        if (closed) {
          // Back/Forward can return to the old URL while both closes join.
          const pointsToArchived =
            archivedThread !== undefined &&
            restoredSelection(nextQuery.current)?.threadId === archivedThread;
          if (
            !pointsToArchived &&
            (superseded || nextQuery.current !== displayedQuery.current)
          ) {
            warmup?.lifetime.abort();
            activateSelection(nextQuery.current, undefined, !archivedThread);
          } else if (prepare && location.pathname === '/chatflow/4.0') {
            nextQuery.current = query;
            pendingWarmup.current = warmup;
            if (location.search !== '?' + query || owner)
              commitRoute(query, archivedThread === undefined);
            // Remove the archived iframe's joint browser history after it has
            // joined, so Back cannot restore an abandoned native document.
            activateSelection(query, warmup, !archivedThread);
          } else location.assign('/chatflow/4.0?' + query);
        } else {
          warmup?.lifetime.abort();
          if (prepare) setStatus('unknown');
          else setFailed(true);
        }
      });
    }
    function restoredSelection(query: string) {
      const params = new URLSearchParams(query);
      const selection = DEntrySelectionInputSchema.safeParse(
        Object.fromEntries(params),
      );
      if (
        selection.success &&
        params.size === Object.keys(selection.data).length
      )
        return selection.data;
    }
    function stillSelected(selection: DEntrySelectionInput) {
      return (
        selection.threadId === selectedEmployee?.threadId &&
        selection.workspaceId === selectedEmployee?.workspaceId &&
        selection.employeeInstanceId === selectedEmployee?.employeeInstanceId
      );
    }
    function restoreUnavailable() {
      const query = restoredQuery;
      if (query === undefined) return;
      nextQuery.current = query;
      const selection = restoredSelection(query);
      if (selection && stillSelected(selection)) {
        selectedQuery = displayedQuery.current = query;
      } else applyQuery();
    }
    function leaveEmployeePage(workspaceId?: string) {
      const path = workspaceId
        ? '/chatflow/4.0?' + new URLSearchParams({ workspaceId })
        : '/chatflow/4.0';
      if (owner) {
        if (workspaceId) owner.archived(path);
        else owner.resetLogin();
        return;
      }
      navigating = true;
      window.clearTimeout(timer);
      void retire().then((closed) => {
        if (detached || replace.current !== applyQuery) return;
        if (!closed) setStatus('unknown');
        else if (nextQuery.current !== displayedQuery.current)
          activateSelection(nextQuery.current);
        else location.replace(path);
      });
    }
    async function archiveActiveSession(
      identity: DEntryIdentity,
      sender: Window,
      documentScope: string,
      threadScope: string,
      threadId: string,
      stopActivity: boolean,
    ) {
      const source = selectedEmployee;
      const attachedLogin =
        frame.current?.contentDocument?.getElementById('app')?.dataset
          .loginSessionId;
      if (
        (owner && !owner.visible()) ||
        (outerSidebar && !attachedLogin) ||
        sender !== frame.current?.contentWindow ||
        documentScope !== scopeId ||
        threadScope !== resourceScopeId ||
        source?.threadId !== threadId ||
        detached ||
        navigating ||
        navigationClosed ||
        remoteRevoked ||
        switching ||
        activeArchive
      )
        throw new DOMException('Employee page is closed', 'AbortError');
      const joined = pendingPageResult<void>();
      const archive: ActiveArchive = { joined: joined.promise };
      activeArchive = archive;
      const stillCurrent = () =>
        !detached &&
        !navigating &&
        !superseded &&
        replace.current === applyQuery;
      const { threadId: archivedThread, ...employee } = source;
      const query = new URLSearchParams({ ...employee, entry: '4.0' });
      const signal = AbortSignal.any([
        archiveLifetime.signal,
        AbortSignal.timeout(entryWaitMs),
      ]);
      async function continueSelection(confirmed: boolean) {
        if (stillCurrent() && (confirmed || archive.navigation)) {
          // Recheck the login before replaying a queued choice or choosing
          // a replacement. A valid archive receipt may predate logout.
          try {
            const current = await readEmployeeEntryIdentity(
              employee,
              signal,
              'execute',
            );
            if (stillCurrent()) {
              const next = archive.navigation;
              if (
                current.organizationId !== identity.organizationId ||
                current.personId !== identity.personId
              )
                leaveEmployeePage();
              else if (
                next &&
                (confirmed
                  ? next.selection.threadId !== archivedThread
                  : !!next.operationId || !stillSelected(next.selection))
              )
                navigate(
                  next.selection,
                  next.reopen,
                  confirmed ? archivedThread : undefined,
                  next.operationId,
                );
              else if (confirmed)
                navigate(
                  selectedEmployee?.threadId === archivedThread
                    ? employee
                    : (selectedEmployee ?? employee),
                  true,
                  archivedThread,
                );
            }
          } catch (error) {
            if (
              !(error instanceof EmployeeEntryError) ||
              error.reason ||
              ![401, 403, 404, 409].includes(error.status)
            )
              throw error;
            if (stillCurrent())
              leaveEmployeePage(
                error.status === 401 ? undefined : employee.workspaceId,
              );
          }
        }
      }
      const previouslyUnconfirmed = unconfirmedArchives.has(archivedThread);
      unconfirmedArchives.add(archivedThread);
      async function writeArchive() {
        // The archive can revoke the iframe before the Worker returns its
        // native readback and PG projection. Keep this receipt on the shell.
        const response = await fetch(
          `/api/v1/sessions/${encodeURIComponent(archivedThread)}?${query}`,
          {
            method: 'PATCH',
            credentials: 'same-origin',
            headers: {
              'content-type': 'application/json',
              'x-allrice-workspace-id': employee.workspaceId,
              'x-allrice-organization-id': identity.organizationId,
              'x-allrice-expected-viewer-id': identity.personId,
              ...(outerSidebar &&
                attachedLogin && {
                  'x-allrice-expected-session-id': attachedLogin,
                }),
            },
            signal,
            body: JSON.stringify({
              archived: true,
              ...(stopActivity && { stopActivity: true }),
            }),
          },
        );
        if (!response.ok) {
          if (response.status === 409 && !previouslyUnconfirmed) {
            const problem = await response
              .clone()
              .json()
              .catch(() => null);
            // The Worker returns this before a write when it needs explicit
            // permission to stop work. It is not an ambiguous archive.
            if (problem?.error?.code === 'SESSION_ACTIVE')
              unconfirmedArchives.delete(archivedThread);
          }
          return response;
        }
        const session = ChatSessionSchema.parse(
          (await response.clone().json()).session,
        );
        if (
          session.id !== archivedThread ||
          session.organizationId !== identity.organizationId ||
          session.ownerId !== identity.personId ||
          session.workspaceId !== employee.workspaceId ||
          session.employeeInstanceId !== employee.employeeInstanceId ||
          session.visibility !== 'private' ||
          !session.archivedAt
        )
          throw Error('Invalid archived session receipt');
        unconfirmedArchives.delete(archivedThread);
        owner?.recordArchivedThread(archivedThread);
        owner?.directoryChanged();
        return response;
      }
      return writeArchive()
        .then(
          async (response) => {
            await continueSelection(response.ok);
            return response;
          },
          async (error: unknown) => {
            await continueSelection(false);
            throw error;
          },
        )
        .finally(() => {
          activeArchive = undefined;
          joined.resolve();
          if (stillCurrent()) {
            if (archive.withdrawn) archive.withdrawn();
            else if (navigationClosed) finish('failed');
          }
        });
    }

    function cancelSwitch(target: ThreadHandoff) {
      switching = undefined;
      window.clearTimeout(switchTimer);
      sendToFrame({
        type: pageThreadSwitchCancel,
        scopeId,
        requestId: target.requestId,
      });
    }
    function navigateQueuedRow() {
      const queued = queuedRowSelection;
      if (!queued) return false;
      queuedRowSelection = undefined;
      if (queued.parked) {
        if (!owner?.retainedSelectionCurrent(queued.selection)) return false;
        if (!selectRetained(queued.selection)) failRetained(queued.selection);
        return true;
      }
      if (outerSidebar && !owner?.visible()) return true;
      if (stillSelected(queued.selection) && selectedQuery)
        commitRoute(selectedQuery, true);
      else requestNavigation(queued.selection, queued.reopen, true);
      return true;
    }
    function dispatchQueuedCreation() {
      const requestId = queuedCreation;
      queuedCreation = undefined;
      if (!requestId || !owner?.retainedCreationCurrent(requestId))
        return false;
      queuedRowSelection = undefined;
      if (!postWorkbenchCommand({ action: 'new-session', requestId }))
        owner.workbenchState({
          sessionCreateFailed: true,
          creationRequestId: requestId,
        });
      return true;
    }
    function submitSwitch(target: ThreadHandoff) {
      if (!carrier) return;
      target.submitted = true;
      window.clearTimeout(switchTimer);
      switchTimer = window.setTimeout(() => {
        if (switching !== target) return;
        if (target.parked) {
          failRetained(target.selection);
          owner?.revoked();
        } else finish('failed');
      }, liveSwitchWaitMs);
      void carrier
        .switchThread(target.selection.threadId, target.requestId)
        .then((issued) => {
          if (switching !== target || navigating || detached || remoteRevoked)
            return;
          if (!issued) {
            cancelSwitch(target);
            if (dispatchQueuedCreation()) return;
            if (navigateQueuedRow()) return;
            if (target.parked) return failRetained(target.selection);
            if (target.restored) restoreUnavailable();
            else navigate(target.selection);
            return;
          }
          target.scopeId = issued.scopeId;
          // The Worker has joined the previous scope, including any title
          // commit whose notification was fenced during the handoff.
          owner?.directoryChanged();
        })
        .catch((error: unknown) => {
          if (switching !== target) return;
          if (target.restored && restoredQuery !== undefined)
            nextQuery.current = restoredQuery;
          cancelSwitch(target);
          if (target.parked) {
            failRetained(target.selection);
            owner?.revoked();
            return;
          }
          if (error instanceof EmployeeEntryError) {
            if (error.status === 401) return finish('sign-in');
            if ([403, 404].includes(error.status))
              return finish('selection-unavailable');
          }
          finish('failed');
        });
    }
    function beginLiveSwitch(
      selection: DEntrySelectionInput,
      restored = false,
      parked = false,
    ) {
      if (
        !prepare ||
        !carrier ||
        recovering ||
        !scopeId ||
        !switchReady ||
        switching ||
        navigating ||
        detached ||
        navigationClosed ||
        remoteRevoked ||
        superseded ||
        !selection.threadId ||
        document.hidden ||
        location.pathname !== '/chatflow/4.0' ||
        selectedEmployee?.workspaceId !== selection.workspaceId ||
        selectedEmployee.employeeInstanceId !== selection.employeeInstanceId ||
        selectedEmployee.threadId === selection.threadId
      )
        return false;
      const target: ThreadHandoff = {
        selection: { ...selection, threadId: selection.threadId },
        requestId: crypto.randomUUID(),
        restored,
        parked,
      };
      switching = target;
      switchTimer = window.setTimeout(() => {
        if (switching !== target) return;
        cancelSwitch(target);
        if (dispatchQueuedCreation()) return;
        if (navigateQueuedRow()) return;
        if (target.parked) return failRetained(target.selection);
        if (target.restored) restoreUnavailable();
        else if (owner && selectedQuery) {
          commitRoute(selectedQuery, false);
          owner.workbenchState({ foregroundThreadFailed: true });
        }
      }, liveSwitchWaitMs);
      sendToFrame({
        type: pageThreadSwitchPrepare,
        scopeId,
        requestId: target.requestId,
      });
      return true;
    }
    function failRetained(selection: DEntrySelectionInput) {
      owner?.workbenchState({ retainedThreadFailed: selection.threadId });
    }
    function selectRetained(selection: DEntrySelectionInput) {
      if (
        !editorMounted ||
        recovering ||
        navigating ||
        navigationClosed ||
        detached ||
        remoteRevoked ||
        activeArchive ||
        !owner?.retainedSelectionCurrent(selection)
      )
        return false;
      if (switching) {
        queuedRowSelection = { selection, reopen: false, parked: true };
        return true;
      }
      if (!postWorkbenchCommand({ action: 'conversation' })) return false;
      if (selection.threadId && nativeRegisteredThreads.has(selection.threadId))
        return selectNativeThread(selection, false, true);
      return beginLiveSwitch(selection, false, true);
    }
    function verifyMountedEditor() {
      if (mountObserver) return;
      const node = frame.current;
      const document = node?.contentDocument;
      if (!document) return;
      const visibleControl = (element: HTMLElement | null | undefined) => {
        if (!element || element.closest('[hidden]')) return false;
        const { width, height } = element.getBoundingClientRect();
        return (
          width > 0 &&
          height > 0 &&
          document.defaultView?.getComputedStyle(element).visibility ===
            'visible'
        );
      };
      const verify = () => {
        if (
          lifetime.signal.aborted ||
          navigating ||
          detached ||
          remoteRevoked ||
          frame.current !== node ||
          node.contentDocument !== document
        ) {
          mountObserver?.disconnect();
          return;
        }
        const conversation = document.querySelector<HTMLElement>(
          '[data-conversation-content]',
        );
        const editor = conversation?.querySelector<HTMLElement>(
          '[data-composer-input]',
        );
        // A route without a thread may reopen a populated conversation. The
        // native view, not the launch URL, decides whether it has a Hero.
        const phase = conversation?.dataset.contentPhase;
        const editable = editor?.matches(
          '[contenteditable="true"],input:not(:disabled):not([readonly]),textarea:not(:disabled):not([readonly])',
        );
        // The active composer seat also owns native questions, plan reviews,
        // and approvals. Its elected surface can replace the text editor.
        const ready =
          phase === 'hero'
            ? editable &&
              visibleControl(editor) &&
              !editor?.closest('[aria-disabled="true"]') &&
              visibleControl(
                conversation?.querySelector('[data-allrice-hero-brand]'),
              )
            : phase === 'active' &&
              visibleControl(
                conversation?.querySelector('[data-composer-seat]'),
              );
        if (
          !ready ||
          (outerSidebar
            ? !document.documentElement.hasAttribute(
                'data-allrice-outer-sidebar',
              )
            : !document.getElementById('chat-sidebar'))
        )
          return;
        mountObserver?.disconnect();
        window.clearTimeout(timer);
        editorMounted = true;
        setStatus('ready');
        if (
          selectedQuery &&
          location.pathname === '/chatflow/4.0' &&
          nextQuery.current === displayedQuery.current
        ) {
          nextQuery.current = displayedQuery.current = selectedQuery;
          if (owner) {
            const app = document.getElementById('app');
            owner.activate(
              selectedQuery,
              app?.dataset.loginSessionId,
              documentIdentity,
            );
          } else commitRoute(selectedQuery, false);
        }
      };
      // The issued page message proves native boot completed. React can still
      // be hydrating its composer and the managed sidebar in the same document.
      mountObserver = new MutationObserver(verify);
      mountObserver.observe(document, {
        childList: true,
        subtree: true,
        attributeFilter: [
          'contenteditable',
          'disabled',
          'readonly',
          'hidden',
          'aria-disabled',
          'data-content-phase',
          'data-composer-input',
          'data-allrice-hero-brand',
          'style',
        ],
      });
      verify();
    }
    const receive = (event: MessageEvent) => {
      const data = readPageMessage(
        event,
        frame.current?.contentWindow,
        scopeId,
      );
      if (!data) return;
      if (
        data.type === pageNavigate ||
        data.type === pageEmployeeArchived ||
        data.type === pageNativeThreadSelected
      )
        acknowledgePageNavigation(
          frame.current?.contentDocument,
          data.navigationId,
        );
      if (recovering && !retiringRecovery) {
        if (data.type === pageStartupFailed || data.type === pageClosing) {
          reconnectMount?.reject(Error('Replacement workbench did not start'));
          return;
        }
        if (
          data.type !== pageMuxAttach &&
          data.type !== pageDocumentReady &&
          data.type !== pageSwitchReady &&
          data.type !== pageEditorMounted
        )
          return;
        if (data.type === pageEditorMounted) {
          reconnectMount?.resolve();
          return;
        }
      }
      if (
        owner?.ready() &&
        !recovering &&
        !detached &&
        !navigationClosed &&
        !remoteRevoked
      ) {
        if (
          outerSidebar &&
          data.type === pageWorkbenchState &&
          data.sessionCreateFailed === true &&
          typeof data.creationSelectionToken === 'string' &&
          data.resourceScopeId === resourceScopeId
        ) {
          const child = frame.current?.contentDocument;
          if (readCreationSelection(child) !== data.creationSelectionToken)
            return;
          setCreationSelection(child, undefined);
          owner.workbenchState(data);
          return;
        }
        if (
          data.type === pageDirectoryChanged &&
          (!outerSidebar || data.resourceScopeId === resourceScopeId)
        )
          owner.directoryChanged();
        if (
          outerSidebar &&
          data.type === pageNativeThreadRegistered &&
          data.resourceScopeId === resourceScopeId &&
          typeof data.threadId === 'string'
        )
          nativeRegisteredThreads.add(data.threadId);
        if (
          outerSidebar &&
          data.type === pageWorkbenchState &&
          (owner.interactive() || nativeSelection?.parked) &&
          !switching &&
          !navigating &&
          data.resourceScopeId === resourceScopeId
        ) {
          if (
            nativeSelection &&
            data.nativeSelectionFallback === nativeSelection.requestId
          ) {
            const intent = nativeSelection;
            nativeSelection = undefined;
            if (intent.parked) {
              if (
                owner.retainedSelectionCurrent(intent.selection) &&
                !beginLiveSwitch(intent.selection, false, true)
              )
                failRetained(intent.selection);
            } else requestNavigation(intent.selection, intent.reopen);
          } else if (
            nativeSelection &&
            data.nativeSelectionSettled === nativeSelection.requestId
          ) {
            if (
              nativeSelection.parked &&
              selectedQuery &&
              stillSelected(nativeSelection.selection)
            )
              commitRoute(selectedQuery, false);
            nativeSelection = undefined;
          } else owner.workbenchState(data);
        }
        if (data.type === pageDirectoryLoginChanged)
          void owner.confirmLogin().catch(() => {});
        if (
          outerSidebar &&
          data.type === pageWorkbenchState &&
          data.sessionCreateFailed === true &&
          data.resourceScopeId === resourceScopeId &&
          !owner.interactive()
        )
          void owner.confirmLogin().catch(() => {});
      }
      if (data.type === pageMuxAttach) {
        const { resourceScopeId: requestedScope, portId, muxGeneration } = data;
        if (
          !carrier ||
          !scopeId ||
          !bindingRef ||
          data.bindingRef !== bindingRef ||
          typeof requestedScope !== 'string' ||
          typeof portId !== 'string' ||
          typeof muxGeneration !== 'number' ||
          !Number.isSafeInteger(muxGeneration) ||
          muxGeneration < 0 ||
          event.ports.length !== 0 ||
          !mounted ||
          detached ||
          navigating ||
          remoteRevoked
        )
          return;
        try {
          const current = frame.current?.contentDocument;
          if (
            !current ||
            !matchesDocument(current.URL) ||
            current.getElementById('app')?.dataset.bindingRef !== bindingRef
          )
            return;
          const address = {
            scopeId,
            resourceScopeId: requestedScope,
            bindingRef,
            muxGeneration,
          };
          carrier.attachMux(
            () => takePageMuxPort(current, portId, address),
            requestedScope,
            muxGeneration,
          );
        } catch (error) {
          if (recovering && !retiringRecovery) reconnectMount?.reject(error);
          else if (prepare) finish('failed');
          else {
            setFailed(true);
            void close();
          }
        }
        return;
      }
      if (data.type === pageSwitchReady) switchReady = true;
      if (
        data.type === pageThreadSwitchPrepared &&
        switching &&
        switching.requestId === data.requestId &&
        !switching.submitted &&
        !navigating &&
        !detached &&
        !remoteRevoked
      )
        submitSwitch(switching);
      if (
        data.type === pageThreadSelected &&
        switching?.scopeId &&
        data.resourceScopeId === switching.scopeId &&
        !navigating &&
        !detached &&
        !remoteRevoked
      ) {
        const { selection, restored } = switching;
        resourceScopeId = switching.scopeId;
        nativeRegisteredThreads.clear();
        nativeRegisteredThreads.add(selection.threadId!);
        const query = new URLSearchParams({
          workspaceId: selection.workspaceId,
          employeeInstanceId: selection.employeeInstanceId,
          threadId: selection.threadId!,
        }).toString();
        if (nextQuery.current !== displayedQuery.current) return;
        switching = undefined;
        window.clearTimeout(switchTimer);
        selectedEmployee = selection;
        frameSelection.current = selection;
        selectedQuery = query;
        nextQuery.current = displayedQuery.current = query;
        if (outerSidebar) owner?.workbenchReconnected();
        if (dispatchQueuedCreation()) {
          commitRoute(query);
          return;
        }
        if (
          queuedRowSelection?.parked &&
          !owner?.retainedSelectionCurrent(queuedRowSelection.selection)
        )
          queuedRowSelection = undefined;
        if (queuedRowSelection) {
          commitRoute(query);
          navigateQueuedRow();
          return;
        }
        if (!restored) {
          commitRoute(query, true);
        } else {
          const historyQuery = restoredQuery;
          const historySelection =
            historyQuery && restoredSelection(historyQuery);
          if (
            historyQuery &&
            historySelection &&
            stillSelected(historySelection)
          ) {
            // The leaf may have become visible again while its history
            // handoff was pending. Replace that entry with the confirmed thread.
            nextQuery.current =
              displayedQuery.current =
              selectedQuery =
                historyQuery;
            commitRoute(historyQuery, false);
          } else {
            // Keep the confirmed thread in this leaf while draining the
            // newer history selection.
            commitRoute(query);
            queueMicrotask(() => {
              if (!detached && restoredQuery !== undefined)
                restore(restoredQuery);
            });
          }
        }
      }
      if (data.type === pageClosing) {
        navigationClosed = true;
        if (activeArchive) {
          void retire();
        } else {
          if (owner?.ready() && !owner.visible() && !navigating)
            owner.revoked();
          if (prepare && !navigating && !detached) finish('failed');
          else void close();
        }
      }
      if (data.type === pageStartupFailed) {
        if (owner?.ready() && !owner.visible() && !navigating) owner.revoked();
        if (prepare)
          finish(data.reason === 'asset-timeout' ? 'asset-timeout' : 'failed');
        else {
          setFailed(true);
          void close();
        }
      }
      if (data.type === pageDocumentReady) {
        const root = frame.current?.contentDocument?.documentElement;
        if (owner && root) root.inert = !owner.interactive();
        documentStarted = true;
        if (replacing || remoteRevoked) send(pageRevoked);
      }
      if (
        data.type === pageEditorMounted &&
        prepare &&
        !navigating &&
        !remoteRevoked
      )
        verifyMountedEditor();
      if (
        data.type === pageCompletion &&
        (data.state === 'closed' || data.state === 'unknown')
      ) {
        navigationClosed = true;
        local.resolve(data.state);
      }
      if (data.type === pageNativeThreadSelected) {
        const next = DEntrySelectionInputSchema.safeParse(data.selection);
        if (
          !prepare ||
          !carrier ||
          (outerSidebar ? !!switching : switching?.submitted) ||
          data.resourceScopeId !== resourceScopeId ||
          !next.success ||
          !next.data.threadId ||
          next.data.workspaceId !== selectedEmployee?.workspaceId ||
          next.data.employeeInstanceId !==
            selectedEmployee.employeeInstanceId ||
          navigating ||
          remoteRevoked ||
          detached ||
          (typeof data.creationSelectionToken === 'string' &&
            data.creationSelectionToken !==
              readCreationSelection(frame.current?.contentDocument)) ||
          nextQuery.current !== displayedQuery.current ||
          location.pathname !== '/chatflow/4.0'
        )
          return;
        const query = new URLSearchParams({
          workspaceId: next.data.workspaceId,
          employeeInstanceId: next.data.employeeInstanceId,
          threadId: next.data.threadId,
        }).toString();
        if (typeof data.creationSelectionToken === 'string')
          setCreationSelection(frame.current?.contentDocument, undefined);
        // The child already mounted a root registered in this resource
        // scope. Only the saved route changes. External thread selection
        // still uses the existing proof and in-place scope handoff.
        if (activeArchive) activeArchive.navigation = undefined;
        selectedEmployee = next.data;
        frameSelection.current = next.data;
        nextQuery.current = displayedQuery.current = selectedQuery = query;
        if (
          nativeSelection &&
          nativeSelection.selection.threadId !== next.data.threadId
        )
          commitRoute(query);
        else {
          nativeSelection = undefined;
          commitRoute(
            query,
            false,
            typeof data.creationRequestId === 'string'
              ? data.creationRequestId
              : undefined,
          );
        }
      }
      if (
        data.type === pageEmployeeArchived &&
        prepare &&
        !navigating &&
        !detached &&
        !remoteRevoked
      ) {
        leaveEmployeePage(selectedEmployee?.workspaceId);
        return;
      }
      if (data.type === pageNavigate) {
        const next = DEntrySelectionInputSchema.safeParse(data.selection);
        if (
          !next.success ||
          !carrier ||
          (outerSidebar && data.resourceScopeId !== resourceScopeId) ||
          (owner && !owner.interactive()) ||
          detached ||
          navigationClosed ||
          remoteRevoked ||
          superseded
        )
          return;
        const selection = next.data;
        const crossEmployee =
          selection.workspaceId !== selectedEmployee?.workspaceId ||
          selection.employeeInstanceId !== selectedEmployee?.employeeInstanceId;
        if (owner && (crossEmployee || data.resumeEmployee === true)) {
          if (activeArchive) activeArchive.navigation = undefined;
          // The frame pool owns this intent even while this employee's thread
          // is waiting for its own original in-document handoff.
          owner.navigate(
            selection,
            data.reopen === true,
            data.resumeEmployee === true,
          );
          return;
        }
        if (!switching && (!navigating || pendingNavigation)) {
          owner?.foregroundSelectionChanged();
          requestNavigation(selection, data.reopen === true);
        }
      }
    };
    function postWorkbenchCommand(command: WorkbenchCommand) {
      const peer = frame.current?.contentWindow;
      const child = frame.current?.contentDocument;
      if (command.action === 'cancel-creation-selection')
        return setCreationSelection(child, undefined);
      if (
        command.action === 'conversation' ||
        command.action === 'select-session'
      )
        setCreationSelection(child, undefined);
      if (
        !peer ||
        !scopeId ||
        !resourceScopeId ||
        !editorMounted ||
        recovering ||
        detached ||
        navigating ||
        navigationClosed ||
        remoteRevoked ||
        switching
      )
        return false;
      const creationSelectionToken =
        command.action === 'new-session'
          ? (readCreationSelection(child) ?? crypto.randomUUID())
          : undefined;
      if (
        creationSelectionToken &&
        !setCreationSelection(child, creationSelectionToken)
      )
        return false;
      sendPageMessage(peer, {
        type: pageWorkbenchCommand,
        scopeId,
        resourceScopeId,
        ...command,
        ...(creationSelectionToken && { creationSelectionToken }),
      });
      return true;
    }
    function selectNativeThread(
      selection: DEntrySelectionInput,
      reopen: boolean,
      parked = false,
    ) {
      if (!selection.threadId) return false;
      const requestId = crypto.randomUUID();
      if (
        !postWorkbenchCommand({
          action: 'select-session',
          threadId: selection.threadId,
          requestId,
        })
      )
        return false;
      nativeSelection = { requestId, selection, reopen, parked };
      return true;
    }
    function requestNavigation(
      selection: DEntrySelectionInput,
      reopen: boolean,
      preferNative = false,
    ) {
      if (recovering) {
        const params = new URLSearchParams({ ...selection });
        if (!selection.threadId && !reopen)
          params.set('new', crypto.randomUUID());
        nextQuery.current = params.toString();
        return;
      }
      if (selection.threadId && owner?.wasThreadArchived(selection.threadId)) {
        owner.navigate(selection, reopen, false);
        return;
      }
      if (
        outerSidebar &&
        preferNative &&
        owner?.visible() &&
        selection.workspaceId === selectedEmployee?.workspaceId &&
        selection.employeeInstanceId === selectedEmployee.employeeInstanceId
      ) {
        const target = selection.threadId;
        if (switching) {
          queuedRowSelection = { selection, reopen };
          switching.restored = false;
          return;
        }
        if (!activeArchive) {
          if (
            !target &&
            !reopen &&
            owner.interactive() &&
            postWorkbenchCommand({ action: 'new-session' })
          )
            return;
          if (
            target &&
            nativeRegisteredThreads.has(target) &&
            selectNativeThread(selection, reopen)
          )
            return;
        }
        nativeSelection = undefined;
      }
      if (
        !pendingNavigation &&
        selection.threadId &&
        selectedEmployee?.threadId === selection.threadId &&
        selectedEmployee.workspaceId === selection.workspaceId &&
        selectedEmployee.employeeInstanceId === selection.employeeInstanceId
      )
        return;
      if (activeArchive) {
        activeArchive.navigation = { selection, reopen };
      } else if (!beginLiveSwitch(selection)) {
        navigate(selection, reopen);
      }
    }
    window.addEventListener('message', receive);
    const leaving = () => {
      if (detached) return;
      detached = true;
      recovering?.abort();
      releaseHeld?.();
      unregisterArchive?.();
      capacityCancellation.abort();
      archiveLifetime.abort();
      nextWarmup?.lifetime.abort();
      lifetime.abort();
      send(pageRevoked);
      if (!speculative && prepare && carrier?.dispatched && !scopeId)
        void carrier.ready.catch(() => {}).then(close);
      else void close();
    };
    window.addEventListener('pagehide', leaving);
    const restore = (query: string) => {
      queuedRowSelection = undefined;
      restoredQuery = query;
      if (recovering) {
        nextQuery.current = query;
        return;
      }
      if (activeArchive) {
        try {
          const { selection, operationId } = employeeEntryQuery(query, prepare);
          activeArchive.navigation = {
            selection,
            reopen: operationId === undefined,
            operationId,
          };
        } catch {
          // An invalid history address cannot replace a pending entry.
        }
        return;
      }
      if (switching && !navigating) {
        // Finish the current authority handoff, then consume the latest URL.
        // Closing the same carrier here would interrupt both navigations.
        switching.restored = true;
        return;
      }
      if (query === displayedQuery.current) {
        if (navigating) nextQuery.current = query;
        return;
      }
      const restored = restoredSelection(query);
      if (restored) {
        if (stillSelected(restored)) {
          nextQuery.current = query;
          if (!navigating) selectedQuery = displayedQuery.current = query;
          return;
        }
        if (beginLiveSwitch(restored, true)) return;
      }
      nextQuery.current = query;
      if (switching || query !== displayedQuery.current) applyQuery();
    };
    const restoreQuery = () => {
      if (location.pathname === '/chatflow/4.0')
        restore(location.search.slice(1));
    };
    if (!owner) window.addEventListener('popstate', restoreQuery);
    const parsedEntry = Promise.resolve().then(() =>
      employeeEntryQuery(activation.confirmedQuery ?? activeQuery, prepare),
    );
    // The shell owns only its wait; the Worker owns an accepted cold start.
    const showPrewarm = (state: EmployeePrewarmProgress, limit?: number) => {
      if (lifetime.signal.aborted || navigating) return;
      setActiveLimit(limit);
      setStatus(
        limit !== undefined
          ? 'waiting-for-capacity'
          : activation.retainFrame
            ? 'warming'
            : state,
      );
    };
    const startPrewarming = () =>
      prepare
        ? parsedEntry.then(async ({ selection }) => {
            await waitForVisibleEntry(lifetime.signal);
            lifetime.signal.throwIfAborted();
            warmup ??= startEntryWarmup(
              selection,
              lifetime,
              assetUrls.current,
              ticket,
              activation.foregroundOpen,
            );
            warmup.progress.show = showPrewarm;
            const progress = warmup.progress.current;
            if (progress) showPrewarm(progress.state, progress.activeLimit);
            await warmup.result;
          })
        : undefined;
    let prewarming =
      activation.warmIdentity || speculative ? undefined : startPrewarming();
    void prewarming?.catch(() => {}); // setup reports the same rejection.
    const opening = () => {
      ticket = undefined;
      if (warmup) warmup.progress.ticket = undefined;
      setStatus('opening');
      window.clearTimeout(timer);
      timer = window.setTimeout(() => finish('failed'), entryWaitMs);
    };
    function mountDocument(
      opened: Awaited<ReturnType<typeof openNativePageCarrier>['ready']>,
      identity: DEntryIdentity,
      selection: DEntrySelectionInput,
      params: URLSearchParams,
    ) {
      const issued = opened.scopeReference;
      scopeId = resourceScopeId = issued.scopeId;
      documentIdentity = identity;
      nativeRegisteredThreads.clear();
      if (selection.threadId) nativeRegisteredThreads.add(selection.threadId);
      nativeSelection = undefined;
      bindingRef = opened.bindingRef;
      selectedEmployee = selection;
      frameSelection.current = selection;
      params.set('scopeId', issued.scopeId);
      if (outerSidebar) params.set('embed', '1');
      if (prepare) {
        const bindings: NonNullable<
          ActiveSessionArchiveHost['__ALLRICE_ARCHIVE_ACTIVE_SESSIONS__']
        > = (archiveHost.__ALLRICE_ARCHIVE_ACTIVE_SESSIONS__ ??= new Map());
        bindings.set(issued.scopeId, (...args) =>
          archiveActiveSession(identity, ...args),
        );
        archiveForOuter = (id, stop) => {
          const sender = frame.current?.contentWindow;
          if (!sender || scopeId !== issued.scopeId || !resourceScopeId)
            return Promise.reject(
              new DOMException('Employee page is closed', 'AbortError'),
            );
          return archiveActiveSession(
            identity,
            sender,
            issued.scopeId,
            resourceScopeId,
            id,
            stop,
          );
        };
        unregisterArchive = () => bindings.delete(issued.scopeId);
      }
      // A replacement for the same verified login/binding receives the old
      // pane's draft. An ordinary mount starts with a fresh slot.
      if (!recovering) memoryDraft = { current: null };
      unbindMemoryWrites = bindMemoryWrites(
        window,
        issued.scopeId,
        identity,
        () => !recovering && (owner?.visible() ?? true),
        () => frame.current?.contentWindow ?? null,
        memoryDraft,
      );
      mounted = true;
      return '/chatflow/4.0/document?' + params;
    }

    function beginReconnect(identity: DEntryIdentity) {
      const target = selectedEmployee;
      const oldFrame = frame.current;
      const oldWindow = oldFrame?.contentWindow;
      const previousSource = oldFrame?.getAttribute('src');
      const doc = oldFrame?.contentDocument;
      const app = doc?.getElementById('app');
      const parsed = DEntryPageReconnectSchema.safeParse({
        scopeId,
        sessionId: app?.dataset.loginSessionId,
        bindingRef,
        identity: { ...identity, threadId: target?.threadId },
      });
      if (
        !prepare ||
        !editorMounted ||
        !target?.threadId ||
        !parsed.success ||
        !previousSource ||
        !oldWindow ||
        !doc ||
        !app ||
        !resourceScopeId ||
        !matchesDocument(doc.URL) ||
        app.dataset.scopeId !== scopeId ||
        app.dataset.bindingRef !== bindingRef ||
        recovering ||
        navigating ||
        navigationClosed ||
        replacing ||
        retired ||
        switching ||
        detached ||
        superseded ||
        remoteRevoked ||
        activeArchive ||
        unconfirmedArchives.size ||
        !sealIdlePageWrites(app, resourceScopeId)
      )
        return false;

      const selection = target;
      const proof = parsed.data;
      // A child acknowledgement can clear its local command while the outer
      // sidebar still displays the optimistic selection.
      const interrupted = outerSidebar
        ? owner?.reconnectSelection()
        : undefined;
      const heldScopeId = proof.scopeId;
      const recovery = new AbortController();
      recovering = recovery;
      recoveryNeedsJoin = true;
      predecessorJoined = false;
      replacementJoinUnknown = false;
      replacementJoins.clear();
      editorMounted = false;
      mounted = false;
      remoteRevoked = true;
      navigationClosed = true;
      documentStarted = switchReady = false;
      switching = undefined;
      window.clearTimeout(switchTimer);
      unbindMemoryWrites?.();
      unregisterArchive?.();
      doc.documentElement.inert = true;
      setHeldSource(previousSource);
      setSource(undefined);
      const connectionState = () => (navigator.onLine ? 'trying' : 'offline');
      const updateConnection = () =>
        setReconnectStatus((status) =>
          status === 'failed' ? status : connectionState(),
        );
      window.addEventListener('offline', updateConnection, {
        signal: recovery.signal,
      });
      window.addEventListener('online', updateConnection, {
        signal: recovery.signal,
      });
      setReconnectStatus(connectionState());
      scopeId = resourceScopeId = undefined;
      releaseHeld = () => {
        sendPageMessage(oldWindow, { type: pageRevoked, scopeId: heldScopeId });
        sendPageMessage(oldWindow, {
          type: pageCompletion,
          scopeId: heldScopeId,
          state: 'unknown',
        });
      };

      async function attempt(signal: AbortSignal) {
        await checkPageReconnect(proof, selection, signal);
        signal.throwIfAborted();
        const candidate = (carrier = connect(
          proof.identity,
          selection,
          false,
          proof,
        ));
        const replacement = (reconnectMount = pendingPageResult<void>());
        void replacement.promise.catch(() => {});
        const stop = () => {
          replacement.reject(signal.reason);
          if (retiringRecovery) void candidate.close().catch(() => {});
          else candidate.abandon();
        };
        signal.addEventListener('abort', stop, { once: true });
        let ready = false;
        try {
          const opened = await candidate.ready;
          predecessorJoined = true;
          // The Worker did not issue this scope until every older attempt
          // under the original login/scope had retired.
          replacementJoinUnknown = false;
          replacementJoins.clear();
          signal.throwIfAborted();
          if (opened.bindingRef !== proof.bindingRef)
            throw new EmployeeEntryError(403);
          remoteRevoked = false;
          local = pendingPageResult<'closed' | 'unknown'>();
          const params = new URLSearchParams({ ...selection });
          setSource(mountDocument(opened, proof.identity, selection, params));
          await replacement.promise;
          signal.throwIfAborted();
          if (
            frame.current?.contentDocument?.getElementById('app')?.dataset
              .loginSessionId !== proof.sessionId
          )
            throw new EmployeeEntryError(401);
          ready = true;
        } catch (error) {
          // Browsers expose an HTTP upgrade rejection as an opaque socket
          // failure. Recheck current auth before treating it as repairable.
          if (
            error instanceof EmployeeEntryError &&
            error.status === 404 &&
            !signal.aborted
          ) {
            // The document can return 404 when a second network loss fenced
            // this candidate scope. Only an independent execute read can
            // distinguish that from a lost thread or employee.
            await checkPageReconnect(proof, selection, signal);
            throw new EmployeeEntryError(503);
          }
          if (!candidate.dispatched && !signal.aborted)
            await checkPageReconnect(proof, selection, signal);
          throw error;
        } finally {
          signal.removeEventListener('abort', stop);
          reconnectMount = undefined;
          if (!ready && !retiringRecovery) {
            unbindMemoryWrites?.();
            unregisterArchive?.();
            send(pageRevoked);
            scopeId = resourceScopeId = undefined;
            documentStarted = switchReady = mounted = false;
            remoteRevoked = true;
            let closeDeadline: number | undefined;
            const expired = new Promise<boolean>((resolve) => {
              closeDeadline = window.setTimeout(() => {
                candidate.abandon();
                resolve(false);
              }, closingConfirmationMs);
            });
            const joined = Promise.race([
              candidate.close().then(
                () => true,
                () => false,
              ),
              expired,
            ]).then((confirmed) => {
              window.clearTimeout(closeDeadline);
              if (replacementJoins.delete(joined) && !confirmed)
                replacementJoinUnknown = true;
            });
            replacementJoins.add(joined);
            setSource(undefined);
          }
        }
      }
      const retry = startPageReconnect(recovery.signal, attempt, (outcome) => {
        if (outcome === 'failed') {
          setReconnectStatus('failed');
          return;
        }
        recovering = undefined;
        retryReconnect.current = undefined;
        recovery.abort();
        releaseHeld?.();
        releaseHeld = undefined;
        setHeldSource(undefined);
        setReconnectStatus(undefined);
        if (outcome !== 'ready') {
          if (memoryDraft) memoryDraft.current = null;
          setSource(undefined);
          setStatus(outcome);
          setSettled(true);
          if (outcome === 'sign-in') owner?.resetLogin();
          return;
        }
        editorMounted = true;
        recoveryNeedsJoin = false;
        navigationClosed = false;
        // The replacement can now refresh against the same verified login.
        // Its joined predecessor may have missed a directory notification.
        owner?.directoryChanged();
        const hasNextQuery = nextQuery.current !== displayedQuery.current;
        if (outerSidebar)
          owner?.workbenchReconnected(
            !hasNextQuery && selectedQuery && interrupted
              ? { query: selectedQuery, interrupted }
              : undefined,
          );
        if (hasNextQuery) applyQuery();
      });
      retryReconnect.current = () => {
        setReconnectStatus(connectionState());
        retry();
      };
      return true;
    }
    const connect = (
      identity: DEntryIdentity,
      selection: DEntrySelectionInput,
      warm?: boolean,
      reconnect?: DEntryPageReconnect,
    ) => {
      const connection = openNativePageCarrier(
        identity,
        selection,
        (reason) => {
          if (carrier !== connection) return;
          if (recovering) {
            reconnectMount?.reject(reason ?? new EmployeeEntryError(403));
            return;
          }
          const target = selectedEmployee;
          const denied =
            reason instanceof EmployeeEntryError &&
            [401, 403].includes(reason.status);
          const recover =
            mounted && prepare && target && !navigating && !superseded
              ? (signal: AbortSignal) =>
                  recoverEmployeeSelection(target, identity, signal)
              : undefined;
          remoteRevoked = true;
          unbindMemoryWrites?.();
          send(pageRevoked);
          const reportWithdrawal = () => {
            // A confirmed archive already owns selection and both close
            // proofs. Still check the login without discarding its slot.
            const archiveHandoff = pendingNavigation?.archiveHandoff === true;
            if (mounted || owner?.ready())
              owner?.revoked(
                denied ? undefined : recover,
                archiveHandoff || (denied && owner.visible()),
              );
            if (archiveHandoff) return;
            if (!prepare && !lifetime.signal.aborted) setFailed(true);
            // Before issuance, ready's rejection is handled by setting below.
            if (prepare && mounted)
              finish(
                denied
                  ? reason.status === 401
                    ? 'sign-in'
                    : 'forbidden'
                  : 'failed',
              );
            // Password changes and logout can revoke this carrier before their
            // responses reach the iframe. Only the current cookie decides where
            // the outer page goes.
            if (mounted && !owner && !denied)
              void retire()
                .then(async (closed) => {
                  const stillCurrent = () =>
                    !detached &&
                    !superseded &&
                    nextQuery.current === displayedQuery.current &&
                    replace.current === applyQuery;
                  if (!closed || !stillCurrent()) return;
                  const response = await fetch('/api/v1/auth/session', {
                    credentials: 'same-origin',
                    cache: 'no-store',
                    signal: lifetime.signal,
                  });
                  // The unqualified entry checks the cookie again on navigation.
                  if (!stillCurrent()) return;
                  if (response.status === 401) {
                    location.replace('/chatflow/4.0');
                    return;
                  }
                  if (!response.ok || !recover) return;
                  const path = await recover(lifetime.signal);
                  if (path && stillCurrent() && target === selectedEmployee)
                    location.replace(path);
                })
                .catch(() => {});
          };
          if (activeArchive) {
            activeArchive.withdrawn = reportWithdrawal;
            void retire();
          } else reportWithdrawal();
        },
        {
          warm,
          reconnect,
          backgroundSource: reconnect ? undefined : speculative,
          onDisconnected: () =>
            carrier === connection &&
            (!speculative || !!owner?.visible()) &&
            beginReconnect(identity),
          onDirectoryChanged(changedScopeId) {
            if (
              carrier === connection &&
              !recovering &&
              !detached &&
              !navigationClosed &&
              !remoteRevoked &&
              (changedScopeId === resourceScopeId ||
                changedScopeId === switching?.scopeId)
            )
              owner?.directoryChanged(true);
          },
          onSkillsRefreshed(refreshedScopeId, muxGeneration) {
            if (
              carrier !== connection ||
              !mounted ||
              navigating ||
              detached ||
              remoteRevoked ||
              (refreshedScopeId !== resourceScopeId &&
                refreshedScopeId !== switching?.scopeId)
            )
              return;
            sendToFrame({
              type: pageSkillsRefreshed,
              scopeId,
              resourceScopeId: refreshedScopeId,
              muxGeneration,
            });
          },
        },
      );
      return connection;
    };
    const setup = async () => {
      const entry = await parsedEntry;
      const { params } = entry;
      let selection = entry.selection;
      let identity: DEntryIdentity | undefined;
      let opened: Awaited<ReturnType<typeof connect>['ready']> | undefined;
      const warm = activation.warmIdentity;
      if (speculative) {
        if (!selection.threadId) throw new EmployeeEntryError(403);
        await waitForVisibleEntry(lifetime.signal);
        identity = await readEmployeeEntryIdentity(selection, lifetime.signal);
        await waitForVisibleEntry(lifetime.signal);
        lifetime.signal.throwIfAborted();
        selectedQuery = params.toString();
        carrier = connect(identity, selection);
        opened = await carrier.ready;
        opening();
      }
      if (
        !opened &&
        prepare &&
        !entry.operationId &&
        warm &&
        selection.threadId &&
        warm.threadId === selection.threadId &&
        warm.workspaceId === selection.workspaceId &&
        warm.employeeInstanceId === selection.employeeInstanceId
      ) {
        await waitForVisibleEntry(lifetime.signal);
        void warmPublicProfileAssets(
          assetUrls.current,
          AbortSignal.any([lifetime.signal, warmAssetDownloads.signal]),
        );
        selectedQuery = params.toString();
        timer = window.setTimeout(() => finish('failed'), entryWaitMs);
        const attempt = (carrier = connect(warm, selection, true));
        const upgradeTimer = window.setTimeout(() => {
          if (!attempt.dispatched) void attempt.close().catch(() => {});
        }, warmUpgradeWaitMs);
        try {
          opened = await attempt.ready;
          identity = warm;
          opening();
        } catch (error) {
          warmAssetDownloads.abort();
          lifetime.signal.throwIfAborted();
          // Before the page command it is safe to fall back to the cold path.
          // A dispatched attempt must retain its normal failure and close.
          if (attempt.dispatched) throw error;
          await attempt.close();
          carrier = undefined;
          remoteRevoked = false;
          window.clearTimeout(timer);
        } finally {
          window.clearTimeout(upgradeTimer);
        }
      }
      if (!opened || !identity) {
        prewarming ??= startPrewarming();
        selection = prepare
          ? await prepareEmployeeEntry(
              entry,
              lifetime.signal,
              opening,
              prewarming,
              outerSidebar ? owner?.expectedLogin() : undefined,
            )
          : entry.selection;
        if (selection.threadId && !entry.selection.threadId)
          params.set('threadId', selection.threadId);
        if (prepare && selection.threadId) selectedQuery = params.toString();
        identity =
          warmup?.readIdentity() ??
          (await readEmployeeEntryIdentity(selection, lifetime.signal));
        lifetime.signal.throwIfAborted();
        carrier = connect(identity, selection);
        opened = await carrier.ready;
      }
      lifetime.signal.throwIfAborted();
      if (prepare && selection.threadId && !entry.selection.threadId)
        owner?.directoryChanged(true);
      if (navigating) {
        scopeId = opened.scopeReference.scopeId;
        return;
      }
      const documentUrl = mountDocument(opened, identity, selection, params);
      const retainedWindow = activation.retainFrame
        ? frame.current?.contentWindow
        : undefined;
      // A child URL replacement must not insert a second history item that
      // intercepts the outer page's Back/Forward after a thread switch.
      if (retainedWindow) retainedWindow.location.replace(documentUrl);
      else setSource(documentUrl);
    };
    const setting = setup().catch((error: unknown) => {
      if (lifetime.signal.aborted) return;
      if (!prepare) return setFailed(true);
      if (!(error instanceof EmployeeEntryError)) return finish('failed');
      if (error.reason === 'UPGRADE_OPEN_REQUIRED')
        return finish('restart-confirmation');
      const responseMismatch = error.reason === 'response-mismatch';
      if (error.status === 401) {
        if (outerSidebar && owner?.expectedLogin())
          void owner.confirmLogin().then(
            (current) => {
              if (current) finish('sign-in');
            },
            () => finish('sign-in'),
          );
        else finish('sign-in');
      } else if (error.status === 403 && !responseMismatch) finish('forbidden');
      else if (responseMismatch || [400, 404].includes(error.status))
        finish('selection-unavailable');
      else finish('failed', error.status === 408);
    });
    const unregister = owner?.register({
      element: () => frame.current,
      prewarmSource() {
        if (
          !editorMounted ||
          recovering ||
          navigating ||
          detached ||
          remoteRevoked ||
          switching ||
          activeArchive
        )
          return;
        const editor = frame.current?.contentDocument?.querySelector(
          '[data-composer-input][contenteditable="true"]',
        );
        if (
          editor &&
          !editor.closest('[inert], [aria-disabled="true"], [hidden]')
        )
          return resourceScopeId;
      },
      sealParkedIfIdle() {
        const doc = frame.current?.contentDocument;
        return (
          !!doc &&
          !!resourceScopeId &&
          editorMounted &&
          !recovering &&
          !navigating &&
          !detached &&
          !remoteRevoked &&
          !switching &&
          !activeArchive &&
          sealParkedPageIfIdle(doc, resourceScopeId)
        );
      },
      command(command) {
        if (command.action === 'cancel-creation-selection') {
          queuedCreation = undefined;
          queuedRowSelection = undefined;
          return postWorkbenchCommand(command);
        }
        if (
          command.action === 'new-session' &&
          command.requestId &&
          switching &&
          !activeArchive
        ) {
          queuedCreation = command.requestId;
          return true;
        }
        return (
          (command.action === 'appearance' ||
            (command.action === 'new-session' &&
              !!command.requestId &&
              !activeArchive) ||
            owner.interactive()) &&
          postWorkbenchCommand(command)
        );
      },
      archive: (id, stop) =>
        archiveForOuter?.(id, stop) ??
        Promise.reject(
          new DOMException('Employee page is closed', 'AbortError'),
        ),
      archiveEmployee: () => leaveEmployeePage(selectedEmployee?.workspaceId),
      refreshDirectory() {
        if (
          scopeId &&
          !detached &&
          !navigating &&
          !navigationClosed &&
          !remoteRevoked
        )
          send(pageDirectoryRefresh);
      },
      select: (selection, reopen) =>
        requestNavigation(selection, reopen, outerSidebar),
      selectRetained,
      restore,
      async retire() {
        navigating = true;
        mountObserver?.disconnect();
        unbindMemoryWrites?.();
        window.clearTimeout(timer);
        window.clearTimeout(switchTimer);
        nextWarmup?.lifetime.abort();
        const expiry = window.setTimeout(() => {
          lifetime.abort();
          local.resolve('unknown');
          carrier?.abandon();
        }, closingConfirmationMs);
        try {
          const [closed] = await Promise.all([retire(), activeArchive?.joined]);
          return closed;
        } finally {
          window.clearTimeout(expiry);
        }
      },
    });
    return () => {
      unregister?.();
      mountObserver?.disconnect();
      window.clearTimeout(timer);
      window.clearTimeout(closingNotice);
      window.clearTimeout(closingConfirmation);
      window.clearTimeout(switchTimer);
      if (warmup) warmup.progress.show = undefined;
      leaving();
      unbindMemoryWrites?.();
      if (loaded.current === documentLoaded) loaded.current = undefined;
      if (replace.current === applyQuery) replace.current = undefined;
      cancel.current = undefined;
      resume.current = undefined;
      window.removeEventListener('message', receive);
      window.removeEventListener('pagehide', leaving);
      window.removeEventListener('popstate', restoreQuery);
    };
  }, [
    activation,
    activeQuery,
    bindMemoryWrites,
    prepare,
    initialUnavailable,
    owner,
    outerSidebar,
  ]);

  useEffect(() => {
    if (nextQuery.current !== displayedQuery.current) replace.current?.();
  }, [query, activeQuery]);

  const entryStatus = prepare && status !== 'ready' && (
    <EntryStatus
      status={status}
      activeLimit={activeLimit}
      settled={initialUnavailable || settled}
      stop={() => cancel.current?.()}
      retry={() => {
        if (initialUnavailable) location.reload();
        else resume.current?.(status === 'restart-confirmation');
      }}
    />
  );
  return (
    <main
      data-employee-selection={activeQuery}
      className={outerSidebar ? styles.outerPane : undefined}
    >
      {[
        ...new Set([heldSource, source].filter((url): url is string => !!url)),
      ].map((url) => (
        <iframe
          key={url}
          ref={url === heldSource ? undefined : frame}
          title="员工工作区"
          data-page-mux="v1"
          data-page-mux-offer=""
          src={url}
          inert={url === heldSource}
          onLoad={(event) => {
            if (url !== heldSource && event.nativeEvent.isTrusted)
              loaded.current?.(event.currentTarget);
          }}
          referrerPolicy="no-referrer"
          className={
            url !== heldSource &&
            (heldSource || (prepare && status !== 'ready'))
              ? styles.startingFrame
              : undefined
          }
          style={{
            display: 'block',
            width: '100%',
            height: outerSidebar ? '100%' : '100dvh',
            border: 0,
          }}
        />
      ))}
      {(reconnectStatus === 'failed' || reconnectStatus === 'offline') && (
        <div className={styles.reconnecting} role="status">
          连接暂未恢复
          {reconnectStatus === 'failed' && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => retryReconnect.current?.()}
            >
              重试连接
            </Button>
          )}
        </div>
      )}
      {pendingArea ? createPortal(entryStatus, pendingArea) : entryStatus}
      {!prepare && failed && <p role="alert">当前入口暂不可用</p>}
    </main>
  );
}

const messages = {
  warming: ['正在打开对话', '马上就好。'],
  accepted: ['正在准备你的工作台', '准备好会自动打开对话。'],
  starting: ['正在启动工作台', '第一次启动需要一两分钟，留在这页就行。'],
  'waiting-for-capacity': [
    '正在等待工作台名额',
    '有空位会自动继续，也可以取消等待。',
  ],
  restarting: ['版本已更新，正在重新启动员工', '重启后会继续打开工作台。'],
  'restart-confirmation': ['版本已更新', '打开员工工作台需要先重启员工。'],
  opening: ['工作台已就绪', '正在打开对话。'],
  failed: ['暂时打不开工作台', '可以点重试，或者返回员工页。'],
  'asset-timeout': [
    '工作台资源下载超时',
    '自动重试后仍未下载完成，可以点重试。',
  ],
  cancelled: ['已取消等待', '可以继续打开工作台。'],
  'selection-unavailable': ['暂时打不开这条对话', '可以返回员工页重选。'],
  'sign-in': ['请重新登录', '登录后再打开工作台。'],
  forbidden: ['当前请求未获授权', '请确认登录账号和工作区权限。'],
  denied: ['当前账号无法打开这个工作台', '请确认登录账号和工作区权限。'],
  closing: ['正在结束上一次连接', '旧连接结束后可以继续。'],
  unknown: ['暂时无法打开工作台', '无法确认旧连接已关闭。'],
} as const;

export function EntryStatus({
  status,
  activeLimit,
  settled,
  stop,
  retry,
}: {
  status: Exclude<Status, 'ready'>;
  activeLimit?: number;
  settled: boolean;
  stop?(): void;
  retry(): void;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const resumeButton = useRef<HTMLButtonElement>(null);
  function holdInlineFocus(button: HTMLButtonElement) {
    const node = surface.current;
    if (
      node?.closest('[role="region"][data-employee-transition]') &&
      button === node.ownerDocument.activeElement
    )
      node.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    const node = surface.current;
    const dialog = node
      ?.closest('[data-employee-transition]')
      ?.closest<HTMLElement>('[role="dialog"]');
    if (node && dialog && !dialog.contains(node.ownerDocument.activeElement))
      dialog.focus({ preventScroll: true });
    if (
      node &&
      status === 'cancelled' &&
      settled &&
      node.ownerDocument.activeElement === node
    )
      resumeButton.current?.focus({ preventScroll: true });
  }, [status, settled]);
  const [title, description] = messages[status];
  const starting = [
    'warming',
    'accepted',
    'starting',
    'waiting-for-capacity',
    'restarting',
    'opening',
  ].includes(status);
  const failedOpening = status === 'failed' || status === 'asset-timeout';
  const resumable =
    status === 'cancelled' ||
    status === 'restart-confirmation' ||
    failedOpening;
  const canReturn = status === 'failed' || status === 'selection-unavailable';
  const attention =
    failedOpening ||
    [
      'selection-unavailable',
      'sign-in',
      'forbidden',
      'denied',
      'unknown',
    ].includes(status);
  return (
    <div className={styles.status} ref={surface} tabIndex={-1}>
      <section>
        <div role={attention ? 'alert' : 'status'} aria-atomic="true">
          {starting && <StateDot state="ongoing" size={28} />}
          <h1>{title}</h1>
          <p>
            {status === 'waiting-for-capacity' &&
              activeLimit !== undefined &&
              `当前工作台的 ${activeLimit} 个运行名额已占用。`}
            {description}
          </p>
          {failedOpening && (
            <p>如果一直打不开，请关闭浏览器扩展或者用无痕窗口再试</p>
          )}
        </div>
        {starting && stop && (
          <Button
            variant="outline"
            className={styles.action}
            onClick={(event) => {
              holdInlineFocus(event.currentTarget);
              stop();
            }}
          >
            取消等待
          </Button>
        )}
        {resumable && (
          <Button
            variant="primary"
            ref={resumeButton}
            className={styles.action}
            disabled={!settled}
            onClick={(event) => {
              holdInlineFocus(event.currentTarget);
              retry();
            }}
          >
            {status === 'restart-confirmation'
              ? '打开员工'
              : status === 'cancelled'
                ? '继续'
                : '重试'}
          </Button>
        )}
        {status === 'unknown' && (
          <Button
            variant="outline"
            className={styles.action}
            onClick={() => location.reload()}
          >
            刷新页面
          </Button>
        )}
        {canReturn && settled && <a href="/chatflow/4.0">返回员工页</a>}
        {status === 'sign-in' && settled && (
          <a href="/login?next=%2Fchatflow%2F4.0">重新登录</a>
        )}
      </section>
    </div>
  );
}
