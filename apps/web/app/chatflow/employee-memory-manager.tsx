'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { EmployeeAccentColor } from '@allrice/contracts';
import {
  useOptionalWorkbenchQueryScope,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import {
  employeeMemoryClient,
  MemoryAccessLost,
  MemoryClientError,
  memoryReadFailed,
  memorySignInRequired,
  type MemoryWriteStore,
  type EmployeeMemorySourceReader,
  type MemorySourceRead,
} from '../../lib/memory/employee-memory-client';
import {
  createEmployeeMemoryList,
  type EmployeeMemoryListSource,
} from '../../lib/memory/employee-memory-list';
import type {
  EmployeeMemoryDraft,
  EmployeeMemoryPageWrites,
} from '../../lib/memory/employee-memory-page-writes';
import {
  EmployeeMemorySidebar,
  createEmployeeMemoryDrafts,
  type EmployeeMemoryDraftPort,
  type MemorySidebarRow,
} from './employee-memory-sidebar';

type Props = {
  scopeId: string;
  workspaceId: string;
  instanceId: string;
  headers: Record<string, string>;
  employeeName?: string;
  employeeColor?: EmployeeAccentColor;
  refreshKey?: string;
  lifetimeSignal?: AbortSignal;
  ownerSignal?: AbortSignal;
  onSignInRequired?: () => void;
  assertCurrent?: () => void;
  active?: boolean;
  writes?: MemoryWriteStore;
  pageWrites?: EmployeeMemoryPageWrites;
  drafts?: ReturnType<typeof createEmployeeMemoryDrafts>;
  readSource?: EmployeeMemorySourceReader;
  listSource?: EmployeeMemoryListSource;
  queryScope?: WorkbenchQueryScope;
};

/** The production owner host consumes only the complete schemaVersion2 API. */
export function EmployeeMemoryManager(props: Props) {
  const localWrites = useRef<MemoryWriteStore>(new Map());
  const credentials = JSON.stringify(Object.entries(props.headers).sort());
  const headers = useMemo(
    () => Object.fromEntries(JSON.parse(credentials)),
    [credentials],
  );
  return (
    <Manager
      key={`${props.scopeId}/${props.workspaceId}/${props.instanceId}/${credentials}`}
      {...props}
      headers={headers}
      writes={props.writes ?? localWrites.current}
    />
  );
}
function Manager(props: Props & { writes: MemoryWriteStore }) {
  const inheritedScope = useOptionalWorkbenchQueryScope();
  const queryScope = props.queryScope ?? inheritedScope ?? undefined;
  const detailLru = useMemo(() => queryScope?.createLru(32), [queryScope]);
  const [localDrafts] = useState(createEmployeeMemoryDrafts);
  const ownedDrafts = props.drafts ?? localDrafts;
  const alive = useRef(true);
  const active = useRef(props.active !== false);
  const unconfirmedRollbacks = useRef<Set<() => Promise<void>>>(new Set());
  const source = useRef({});
  const client = useMemo(
    () =>
      employeeMemoryClient(props, props.writes, {
        readSource: props.readSource,
        lifetimeSignal: props.lifetimeSignal,
        assertCurrent: props.assertCurrent,
      }),
    [
      props.scopeId,
      props.workspaceId,
      props.instanceId,
      props.headers,
      props.writes,
      props.readSource,
      props.lifetimeSignal,
      props.assertCurrent,
    ],
  );
  const clearDrafts = useCallback(() => {
    ownedDrafts.clear();
    props.pageWrites?.writeDraft?.(null);
  }, [ownedDrafts, props.pageWrites]);
  function clearItemDraft(row: MemorySidebarRow) {
    ownedDrafts.writeDraft(null, row);
    const bridge = props.pageWrites;
    if (bridge?.readDraft?.()?.row?.id === row.id) bridge.writeDraft?.(null);
  }
  const list = useMemo(
    () =>
      props.listSource ??
      createEmployeeMemoryList(
        async (signal, cursor) => {
          try {
            return await client.list(signal, cursor);
          } catch (cause) {
            if (!signal?.aborted && cause instanceof MemoryAccessLost) {
              if (cause.status === 401) props.onSignInRequired?.();
              clearDrafts();
            }
            throw cause;
          }
        },
        props.lifetimeSignal,
        { queryScope },
      ),
    [
      client,
      props.listSource,
      props.lifetimeSignal,
      props.onSignInRequired,
      clearDrafts,
      queryScope,
    ],
  );
  const {
    page,
    error,
    loading,
    revalidating,
    recheckingAccess,
    loadingMore,
    moreFailed,
    accessRevision,
  } = useSyncExternalStore(list.subscribe, list.getSnapshot, list.getSnapshot);
  useLayoutEffect(() => {
    alive.current = true;
    const rollbacks = unconfirmedRollbacks.current;
    return () => {
      alive.current = false;
      // Never leave an unconfirmed optimistic mutation as committed state after
      // the originating tab unmounts; the in-flight HTTP receipt will still
      // notify the new tab once the server acknowledges the write.
      for (const rollback of [...rollbacks].reverse()) {
        void rollback();
      }
      rollbacks.clear();
    };
  }, []);
  useLayoutEffect(() => {
    active.current = props.active !== false;
  }, [props.active]);
  const available = useCallback(() => {
    if (
      !alive.current ||
      props.lifetimeSignal?.aborted ||
      props.ownerSignal?.aborted
    )
      return false;
    try {
      props.assertCurrent?.();
      return true;
    } catch {
      return false;
    }
  }, [props.assertCurrent, props.lifetimeSignal, props.ownerSignal]);
  const clearPrivate = useCallback(() => {
    const revision = list.getSnapshot().accessRevision;
    clearDrafts();
    if (list.getSnapshot().accessRevision === revision) list.clear();
  }, [list, clearDrafts]);
  useLayoutEffect(() => {
    const scopeSignal = queryScope?.signal;
    const ownerSignal = props.ownerSignal;
    const listSignal = props.listSource?.signal;
    if (scopeSignal?.aborted || ownerSignal?.aborted || listSignal?.aborted) {
      clearPrivate();
      return;
    }
    const onRevoked = () => clearPrivate();
    const signals = new Set<AbortSignal>();
    if (scopeSignal) signals.add(scopeSignal);
    if (ownerSignal) signals.add(ownerSignal);
    if (listSignal) signals.add(listSignal);
    for (const sig of signals) {
      sig.addEventListener('abort', onRevoked, { once: true });
    }
    return () => {
      for (const sig of signals) {
        sig.removeEventListener('abort', onRevoked);
      }
    };
  }, [clearPrivate, props.ownerSignal, props.listSource?.signal, queryScope]);
  useLayoutEffect(
    () =>
      ownedDrafts.subscribeDrafts((change) => {
        if (change.type === 'revoked' && !props.listSource) list.clear();
        if (!props.listSource && available()) {
          if (change.type === 'recheck-access')
            void list.refresh(undefined, { recheckAccess: true });
          else if (change.type === 'refresh')
            void list.refresh(undefined, { silent: false });
        }
      }),
    [available, list, ownedDrafts, props.listSource],
  );
  useLayoutEffect(() => {
    if (
      page &&
      !recheckingAccess &&
      page.pending.length === page.counts.pending
    )
      ownedDrafts.pruneDrafts(
        new Set([...page.active, ...page.pending].map(({ id }) => id)),
      );
  }, [ownedDrafts, page, recheckingAccess]);
  const drafts = useMemo(() => {
    const storage: EmployeeMemoryDraftPort = props.pageWrites?.writeDraft
      ? props.pageWrites
      : ownedDrafts;
    return {
      confirmDraft: storage.confirmDraft,
      failDraft: storage.failDraft,
      readDraftError: storage.readDraftError,
      isSaving: storage.isSaving,
      beginSave: storage.beginSave,
      subscribeDrafts: storage.subscribeDrafts,
      readDraft: (row?: MemorySidebarRow | null) =>
        storage.readDraft?.(row) ?? null,
      writeDraft(
        draft: EmployeeMemoryDraft | null,
        row?: MemorySidebarRow | null,
      ) {
        if (
          !draft ||
          (available() &&
            !list.getSnapshot().recheckingAccess &&
            list.getSnapshot().accessRevision === accessRevision)
        )
          storage.writeDraft?.(draft, row);
      },
    };
  }, [accessRevision, available, list, ownedDrafts, props.pageWrites]);
  const load = useCallback(
    (signal?: AbortSignal, options?: { silent?: boolean }) => {
      if (available() && !signal?.aborted)
        return list.refresh(props.listSource ? undefined : signal, options);
    },
    [list, available, props.listSource],
  );
  const recheckItemAccess = useCallback(
    (cause: MemoryAccessLost, item = true) => {
      if (cause.status === 401) props.onSignInRequired?.();
      // Item denials also cover vanished sources. Recheck the employee list
      // before clearing a draft, even if the writing conversation was closed.
      if (item && (cause.status === 403 || cause.status === 404))
        ownedDrafts.recheckAccess();
      else if (available()) clearPrivate();
      else clearDrafts();
    },
    [available, clearDrafts, clearPrivate, ownedDrafts, props.onSignInRequired],
  );
  const readSource = useCallback<MemorySourceRead>(
    async (row, signal) => {
      try {
        return await client.source(row, signal);
      } catch (cause) {
        if (available() && !signal.aborted && cause instanceof MemoryAccessLost)
          recheckItemAccess(cause);
        throw cause;
      }
    },
    [client, available, recheckItemAccess],
  );
  useEffect(() => {
    if (props.active === false) return;
    const controller = new AbortController();
    if (available()) {
      if (props.listSource) void list.ensure();
      else void load(controller.signal);
    }
    return () => controller.abort();
  }, [available, list, load, props.active, props.refreshKey, props.listSource]);
  useEffect(() => {
    if (props.listSource) return;
    if (props.pageWrites)
      return props.pageWrites.subscribe((origin) => {
        if (source.current !== origin) void load(undefined, { silent: false });
      });
    const listener = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.scopeId === props.scopeId && detail.source !== source.current)
        void load(undefined, { silent: false });
    };
    window.addEventListener('allrice:memory-changed', listener);
    return () => window.removeEventListener('allrice:memory-changed', listener);
  }, [load, props.listSource, props.pageWrites, props.scopeId]);
  function assertTab() {
    if (!active.current || !available() || list.getSnapshot().recheckingAccess)
      throw new DOMException('Memory panel is closed', 'AbortError');
  }
  async function changed(
    intent: Parameters<EmployeeMemoryPageWrites['mutate']>[0],
  ) {
    let rollback: (() => Promise<void>) | undefined;
    if (!props.pageWrites && intent.action === 'confirm') {
      rollback = list.optimisticConfirm(intent.row);
    } else if (!props.pageWrites && intent.action === 'remove') {
      rollback = list.optimisticRemove(intent.row);
    }
    if (rollback) unconfirmedRollbacks.current.add(rollback);
    try {
      if (props.pageWrites)
        await props.pageWrites.mutate(intent, assertTab, source.current);
      else {
        const writer = employeeMemoryClient(props, props.writes, {
          lifetimeSignal: props.lifetimeSignal,
          assertCurrent: assertTab,
        });
        if (intent.action === 'save')
          await writer.save(intent.pair, intent.row);
        else await writer[intent.action](intent.row);
      }
    } catch (cause) {
      if (rollback) unconfirmedRollbacks.current.delete(rollback);
      // Only a verified 201/200/204 receipt resolves.
      if (cause instanceof MemoryAccessLost) {
        // A denied mutation can leave the record readable. Recheck current
        // access before dropping a draft the user can still edit.
        recheckItemAccess(cause, Boolean(intent.row));
      } else {
        await rollback?.();
        if (
          cause instanceof MemoryClientError &&
          cause.reason === 'cas_conflict'
        ) {
          ownedDrafts.refresh(intent.row ?? undefined);
          if (props.pageWrites) await load(undefined, { silent: false });
        } else if (
          available() &&
          cause instanceof MemoryClientError &&
          ['memory_limit_reached', 'contract_changed'].includes(
            cause.reason ?? '',
          )
        )
          await load(undefined, { silent: false });
      }
      throw cause;
    }
    if (rollback) unconfirmedRollbacks.current.delete(rollback);
    // The document owns write receipts across tab visits. A newer tab in the
    // same document must refresh even after the tab that sent the write closed.
    if (
      !props.pageWrites &&
      (available() || Boolean(props.ownerSignal && !props.ownerSignal.aborted))
    )
      window.dispatchEvent(
        new CustomEvent('allrice:memory-changed', {
          detail: {
            scopeId: props.scopeId,
            workspaceId: props.workspaceId,
            instanceId: props.instanceId,
            source: source.current,
          },
        }),
      );
    else if (!props.pageWrites && !props.ownerSignal?.aborted)
      ownedDrafts.refresh();
    // A failed read after acknowledged success is a read error, never a new write.
    if (available() && !props.listSource)
      await load(undefined, { silent: false });
  }
  const signedOut = props.ownerSignal?.aborted === true;
  const scopeRevoked =
    signedOut ||
    queryScope?.signal.aborted === true ||
    props.listSource?.signal?.aborted === true;
  return (
    <div
      role="region"
      aria-label="个人记忆"
      style={{ height: '100%', minHeight: 0 }}
    >
      <EmployeeMemorySidebar
        targetKey={`${props.scopeId}/${props.workspaceId}/${props.instanceId}/${signedOut ? 'signed-out' : scopeRevoked ? 'revoked' : accessRevision}`}
        drafts={drafts}
        active={!scopeRevoked && props.active !== false && !recheckingAccess}
        employeeName={props.employeeName ?? 'AI 员工'}
        employeeColor={props.employeeColor}
        rows={page && !scopeRevoked ? [...page.pending, ...page.active] : []}
        pendingTotal={scopeRevoked ? undefined : page?.counts.pending}
        pendingPage={
          !scopeRevoked && page?.nextPendingCursor
            ? {
                loading: loadingMore || revalidating,
                error: moreFailed,
                load() {
                  if (available() && active.current) void list.loadMore();
                },
              }
            : undefined
        }
        loading={
          !scopeRevoked && (loading || (recheckingAccess && revalidating))
        }
        revalidating={revalidating}
        error={
          signedOut
            ? memorySignInRequired
            : scopeRevoked
              ? error || memoryReadFailed
              : error
        }
        onReload={
          scopeRevoked
            ? undefined
            : () => void load(undefined, { silent: false })
        }
        onReadSource={readSource}
        onReadDetail={async (row, signal) => {
          const detailKey = `memory-detail:${row.id}:${row.revision}:${row.pairDigest}`;
          try {
            if (queryScope && detailLru && !queryScope.signal.aborted) {
              return await detailLru.fetch({
                resource: detailKey,
                read: (scopeSignal) =>
                  client.detail(row, AbortSignal.any([scopeSignal, signal])),
                staleTime: 60_000,
                gcTime: 120_000,
              });
            }
            return await client.detail(row, signal);
          } catch (cause) {
            if (
              available() &&
              !signal.aborted &&
              cause instanceof MemoryAccessLost
            ) {
              if (queryScope && !queryScope.signal.aborted) {
                void queryScope.evict(detailKey).catch(() => {});
              }
              if (cause.status === 403 || cause.status === 404)
                clearItemDraft(row);
              recheckItemAccess(cause);
            }
            throw cause;
          }
        }}
        onSave={(pair, row) => changed({ action: 'save', pair, row })}
        onConfirm={(row) => changed({ action: 'confirm', row })}
        onDelete={(row) => changed({ action: 'remove', row })}
      />
    </div>
  );
}
