'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import type { EmployeeAccentColor } from '@allrice/contracts';
import {
  employeeMemoryClient,
  MemoryAccessLost,
  MemoryClientError,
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
  type createEmployeeMemoryDrafts,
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
  assertCurrent?: () => void;
  active?: boolean;
  writes?: MemoryWriteStore;
  pageWrites?: EmployeeMemoryPageWrites;
  drafts?: ReturnType<typeof createEmployeeMemoryDrafts>;
  readSource?: EmployeeMemorySourceReader;
  listSource?: EmployeeMemoryListSource;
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
  const alive = useRef(true);
  const active = useRef(props.active !== false);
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
    props.drafts?.clear();
    props.pageWrites?.writeDraft?.(null);
  }, [props.drafts, props.pageWrites]);
  const list = useMemo(
    () =>
      props.listSource ??
      createEmployeeMemoryList(async (signal) => {
        try {
          return await client.list(signal);
        } catch (cause) {
          if (!signal?.aborted && cause instanceof MemoryAccessLost)
            clearDrafts();
          throw cause;
        }
      }, props.lifetimeSignal),
    [client, props.listSource, props.lifetimeSignal, clearDrafts],
  );
  const { page, error, loading, revalidating, accessRevision } =
    useSyncExternalStore(list.subscribe, list.getSnapshot, list.getSnapshot);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useLayoutEffect(() => {
    active.current = props.active !== false;
  }, [props.active]);
  const available = useCallback(() => {
    if (!alive.current || props.lifetimeSignal?.aborted) return false;
    try {
      props.assertCurrent?.();
      return true;
    } catch {
      return false;
    }
  }, [props.assertCurrent, props.lifetimeSignal]);
  const clearPrivate = useCallback(() => {
    const revision = list.getSnapshot().accessRevision;
    clearDrafts();
    if (list.getSnapshot().accessRevision === revision) list.clear();
  }, [list, clearDrafts]);
  useLayoutEffect(
    () =>
      props.listSource
        ? undefined
        : props.drafts?.subscribeDrafts((change) => {
            if (change.type === 'revoked') list.clear();
          }),
    [list, props.drafts, props.listSource],
  );
  const drafts = useMemo(() => {
    const storage: EmployeeMemoryDraftPort | undefined = props.pageWrites
      ?.writeDraft
      ? props.pageWrites
      : props.drafts;
    if (!storage) return;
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
          (available() && list.getSnapshot().accessRevision === accessRevision)
        )
          storage.writeDraft?.(draft, row);
      },
    };
  }, [accessRevision, available, list, props.drafts, props.pageWrites]);
  const load = useCallback(
    (
      signal?: AbortSignal,
      options?: { silent?: boolean; joinInitial?: boolean },
    ) => {
      if (available() && !signal?.aborted)
        return list.refresh(props.listSource ? undefined : signal, options);
    },
    [list, available, props.listSource],
  );
  const recheckMissing = useCallback(
    (row?: MemorySidebarRow | null) => {
      // An item 404 can hide loss of the employee scope. Withhold the old
      // view while the list rechecks authority, and preserve unrelated drafts.
      if (row && drafts?.readDraft?.(row)?.row?.id === row.id)
        drafts.writeDraft?.(null, row);
      list.clear();
      void load(undefined, { silent: false });
    },
    [drafts, list, load],
  );
  const readSource = useCallback<MemorySourceRead>(
    async (row, signal) => {
      try {
        return await client.source(row, signal);
      } catch (cause) {
        if (
          available() &&
          !signal.aborted &&
          cause instanceof MemoryAccessLost
        ) {
          if (cause.status === 404) recheckMissing();
          else clearPrivate();
        }
        throw cause;
      }
    },
    [client, clearPrivate, available, recheckMissing],
  );
  useEffect(() => {
    if (props.active === false) return;
    const controller = new AbortController();
    void load(controller.signal, { joinInitial: Boolean(props.listSource) });
    return () => controller.abort();
  }, [load, props.active, props.refreshKey, props.listSource]);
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
    if (!active.current || !available())
      throw new DOMException('Memory panel is closed', 'AbortError');
  }
  async function changed(
    intent: Parameters<EmployeeMemoryPageWrites['mutate']>[0],
  ) {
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
      // Only a verified 201/200/204 receipt resolves.
      if (cause instanceof MemoryAccessLost) {
        if (cause.status === 404 && intent.row) {
          if (available()) recheckMissing(intent.row);
        } else if (available()) clearPrivate();
        else clearDrafts();
      } else if (
        available() &&
        cause instanceof MemoryClientError &&
        ['memory_limit_reached', 'cas_conflict', 'contract_changed'].includes(
          cause.reason ?? '',
        )
      )
        await load(undefined, { silent: false });
      throw cause;
    }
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
    // A failed read after acknowledged success is a read error, never a new write.
    if (available() && !props.listSource)
      await load(undefined, { silent: false });
  }
  return (
    <div
      role="region"
      aria-label="个人记忆"
      style={{ height: '100%', minHeight: 0 }}
    >
      <EmployeeMemorySidebar
        targetKey={`${props.scopeId}/${props.workspaceId}/${props.instanceId}/${accessRevision}`}
        drafts={drafts}
        active={props.active}
        employeeName={props.employeeName ?? 'AI 员工'}
        employeeColor={props.employeeColor}
        rows={page ? [...page.pending, ...page.active] : []}
        loading={loading}
        revalidating={revalidating}
        error={error}
        onReload={() => void load(undefined, { silent: false })}
        onReadSource={readSource}
        onReadDetail={async (row, signal) => {
          try {
            return await client.detail(row, signal);
          } catch (cause) {
            if (
              available() &&
              !signal.aborted &&
              cause instanceof MemoryAccessLost
            ) {
              if (cause.status === 404) recheckMissing(row);
              else clearPrivate();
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
