'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  PersonalMemoryPairSchema,
  type EmployeeMemoryRecord,
} from '@allrice/contracts';
import { StatusNotice, Button } from '@allrice/ui/workbench';
import {
  Input,
  IconPlusOutlineRegular,
  IconChevronRightOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { DshTextarea } from '../../components/dsh-textarea';
import {
  employeeMemoryClient,
  personalEmployeeMemorySourceReader,
  MemoryAccessLost,
  MemoryClientError,
  memoryUnknown,
  memoryReadFailed,
  type MemoryList,
  type MemoryRow,
  type MemoryTarget,
  type MemoryWriteStore,
  type MemorySourceRead,
} from '../../lib/memory/employee-memory-client';
import { EmployeeDetailsSubview } from './employee-details-modal';
import { EmployeeMemorySource } from './employee-memory-source';
import { WorkbenchIcon } from './workbench-modules';
import css from './employee-memory-entry.module.css';

type Props = MemoryTarget & {
  name: string;
  signal?: AbortSignal;
  onAuthenticationRequired?: () => void;
  onAccessLost?: () => void;
};
type Draft = {
  row: EmployeeMemoryRecord | null;
  summary: string;
  details: string;
};
type DeleteConfirmation = { row: MemoryRow; checkOnly: boolean };
type Clear = { version: string; count: number; key: string; unknown?: boolean };

function sameVersion(row: MemoryRow, detail: EmployeeMemoryRecord) {
  return (
    row.revision === detail.revision && row.pairDigest === detail.pairDigest
  );
}

function memoryDate(timestamp: string) {
  return new Date(timestamp).toLocaleDateString('zh-CN');
}

function memoryStatus(row: MemoryRow) {
  if (row.state === 'pending') return 'pending';
  return row.resident === false ? 'folded' : 'active';
}
const statusLabels = {
  active: '生效中',
  folded: '已归档',
  pending: '历史草稿',
};

export function EmployeeMemoryEntry(props: Props) {
  return (
    <Entry
      key={JSON.stringify([
        props.scopeId,
        props.workspaceId,
        props.instanceId,
        props.headers['x-allrice-expected-session-id'],
        props.headers['x-allrice-expected-viewer-id'],
      ])}
      {...props}
    />
  );
}
function Entry(props: Props) {
  const [opener, setOpener] = useState<HTMLButtonElement | null>(null);
  const [writes] = useState<MemoryWriteStore>(() => new Map());
  const [denied, setDenied] = useState(false);
  const close = useCallback(() => setOpener(null), []);
  const revoke = useCallback(() => {
    setDenied(true);
    close();
  }, [close]);
  useEffect(() => {
    props.signal?.addEventListener('abort', revoke, { once: true });
    return () => props.signal?.removeEventListener('abort', revoke);
  }, [props.signal, revoke]);
  if (denied || props.signal?.aborted) return null;
  return (
    <>
      <Button
        size="field"
        variant="outline"
        startIcon={<WorkbenchIcon kind="experience" size={16} />}
        onClick={(event) => setOpener(event.currentTarget)}
      >
        员工记忆
      </Button>
      {opener && (
        <EmployeeMemoryManager
          {...props}
          opener={opener}
          writes={writes}
          close={close}
          revoke={revoke}
        />
      )}
    </>
  );
}

function EmployeeMemoryManager(
  props: Props & {
    opener: HTMLElement;
    close: () => void;
    revoke: () => void;
    writes: MemoryWriteStore;
  },
) {
  const [page, setPage] = useState<MemoryList | null>(null);
  const [search, setSearch] = useState('');
  const [draft, setDraft] = useState<Draft>();
  const [expanded, setExpanded] = useState<EmployeeMemoryRecord>();
  const [deleting, setDeleting] = useState<DeleteConfirmation>();
  const [clearDraft, setClear] = useState<Clear>();
  const [error, setError] = useState('');
  const [discard, setDiscard] = useState(false);
  const [saving, setSaving] = useState(false);
  const writing = useRef(false);
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  const [more, setMore] = useState<MemoryList>();
  const mounted = useRef(false);
  const [lifetime] = useState(() => new AbortController());
  const [client] = useState(() =>
    employeeMemoryClient(props, props.writes, {
      lifetimeSignal: props.signal
        ? AbortSignal.any([lifetime.signal, props.signal])
        : lifetime.signal,
      readSource: personalEmployeeMemorySourceReader(props.headers),
    }),
  );
  const clear = clearDraft ?? client.pendingClear();
  const {
    revoke,
    onAuthenticationRequired,
    onAccessLost,
    close,
    workspaceId,
    instanceId,
    scopeId,
  } = props;
  const detailRead = useRef<AbortController | null>(null);
  const back = useRef(close);
  const onBack = useCallback(() => back.current(), []);
  const returnToDetail = useCallback(() => {
    if (saving) return;
    setDraft(undefined);
    setDiscard(false);
    setError('');
  }, [saving]);
  const refresh = useCallback(() => {
    detailRead.current?.abort();
    if (!writing.current) setDeleting(undefined);
    setMore(undefined);
    setRevision((n) => n + 1);
  }, []);
  const loseAccess = useCallback(
    (cause: MemoryAccessLost) => {
      lifetime.abort();
      onAccessLost?.();
      revoke();
      if (cause.status === 401) onAuthenticationRequired?.();
    },
    [lifetime, revoke, onAuthenticationRequired, onAccessLost],
  );
  const readSource = useCallback<MemorySourceRead>(
    async (row, signal) => {
      try {
        return await client.source(row, signal);
      } catch (cause) {
        if (!signal.aborted && cause instanceof MemoryAccessLost)
          loseAccess(cause);
        throw cause;
      }
    },
    [client, loseAccess],
  );
  useLayoutEffect(() => {
    back.current = () => {
      if (writing.current) return;
      if (discard) {
        setDiscard(false);
        return;
      }
      if (draft) {
        if (
          draft.summary !== (draft.row?.summary ?? '') ||
          draft.details !== (draft.row?.details ?? '')
        )
          setDiscard(true);
        else setDraft(undefined);
        return;
      }
      if (deleting) {
        setDeleting(undefined);
        return;
      }
      if (expanded) {
        setError('');
        setExpanded(undefined);
        return;
      }
      if (clear && !clear.unknown) {
        setClear(undefined);
        return;
      }
      close();
    };
  });
  useEffect(() => {
    mounted.current = true;
    const changed = (event: Event) => {
      const detail = (event as CustomEvent<Partial<MemoryTarget>>).detail;
      if (
        detail == null ||
        (detail.workspaceId === workspaceId &&
          detail.instanceId === instanceId &&
          (detail.scopeId === undefined || detail.scopeId === scopeId))
      )
        refresh();
    };
    window.addEventListener('allrice:memory-changed', changed);
    return () => {
      window.removeEventListener('allrice:memory-changed', changed);
      mounted.current = false;
      // Strict Mode can immediately remount this same effect.
      queueMicrotask(() => {
        if (!mounted.current) lifetime.abort();
      });
    };
  }, [lifetime, refresh, workspaceId, instanceId, scopeId]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    const load = async () => {
      try {
        const next = await client.list(signal, {
          search,
          activeCursor: more?.nextActiveCursor,
          pendingCursor: more?.nextPendingCursor,
          pageVersion: more?.pageVersion,
        });
        if (signal.aborted) return;
        if (more && next.pageVersion !== more.pageVersion) {
          refresh();
          return;
        }
        if (!more) {
          setExpanded((current) => {
            if (!current) return;
            const row = next[current.state].find(
              (item) => item.id === current.id,
            );
            return row && sameVersion(row, current)
              ? { ...current, resident: row.resident }
              : undefined;
          });
        }
        setPage(
          more
            ? {
                ...next,
                active: more.nextActiveCursor
                  ? [...more.active, ...next.active]
                  : more.active,
                pending: more.nextPendingCursor
                  ? [...more.pending, ...next.pending]
                  : more.pending,
                nextActiveCursor: more.nextActiveCursor
                  ? next.nextActiveCursor
                  : null,
                nextPendingCursor: more.nextPendingCursor
                  ? next.nextPendingCursor
                  : null,
              }
            : next,
        );
      } catch (cause) {
        if (signal.aborted) return;
        if (cause instanceof MemoryAccessLost) loseAccess(cause);
        else if (
          more &&
          cause instanceof MemoryClientError &&
          cause.reason === 'cas_conflict'
        )
          refresh();
        else setError(memoryReadFailed);
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    };
    const timer = setTimeout(() => void load(), search && !more ? 180 : 0);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [client, search, more, revision, loseAccess, refresh]);
  async function inspect(row: MemoryRow) {
    detailRead.current?.abort();
    setError('');
    const guard = new AbortController();
    detailRead.current = guard;
    try {
      const result = await client.detail(row, guard.signal);
      if (guard.signal.aborted) return;
      // The list supplies residency. Never attach it to a different version.
      if (!sameVersion(row, result)) {
        setError('记忆已变化，请重新读取。');
        refresh();
        return;
      }
      setExpanded({ ...result, resident: row.resident });
    } catch (cause) {
      if (guard.signal.aborted) return;
      if (cause instanceof MemoryAccessLost) loseAccess(cause);
      else setError(memoryReadFailed);
    }
  }
  const pair = PersonalMemoryPairSchema.safeParse(
    draft && { summary: draft.summary, details: draft.details },
  );
  const canCheckDelete =
    !deleting &&
    !clear &&
    !draft &&
    !saving &&
    !loading &&
    client.hasPendingDelete();
  const waitingForDeleteReceipt =
    canCheckDelete || (deleting?.checkOnly && !saving);
  const notice = error || (waitingForDeleteReceipt ? memoryUnknown : '');
  // r1-exempt(own-text): 只比对本页固定的读取失败提示，决定是否展示重新读取按钮。
  const canRetryRead = notice === memoryReadFailed;
  const retryList = () => {
    setError('');
    refresh();
  };
  async function write() {
    if (writing.current) return;
    writing.current = true;
    setSaving(true);
    setError('');
    try {
      if (clear)
        await client.clear(
          clear.version,
          clear.key,
          !!clear.unknown,
          lifetime.signal,
          clear.count,
        );
      else if (deleting) {
        if (deleting.checkOnly) await client.checkDelete(deleting.row.id);
        else await client.remove(deleting.row);
      } else if (draft && pair.success) await client.save(pair.data, draft.row);
      else return;
      if (lifetime.signal.aborted || props.signal?.aborted) return;
      setDraft(undefined);
      setDeleting(undefined);
      setClear(undefined);
      setExpanded(undefined);
      setPage(null);
      refresh();
    } catch (cause) {
      if (lifetime.signal.aborted || props.signal?.aborted) return;
      if (cause instanceof MemoryAccessLost) {
        loseAccess(cause);
        return;
      }
      if (cause instanceof MemoryClientError && cause.definitive) {
        setClear(undefined);
        setDeleting(undefined);
        setError(cause.message);
        if (cause.reason === 'cas_conflict') {
          setDraft(undefined);
          refresh();
        }
      } else if (deleting && client.hasPendingDelete(deleting.row.id)) {
        setDeleting({ ...deleting, checkOnly: true });
      } else {
        if (clear) setClear({ ...clear, unknown: true });
        setError(memoryUnknown);
      }
    } finally {
      writing.current = false;
      if (!lifetime.signal.aborted && !props.signal?.aborted) setSaving(false);
    }
  }
  const count = page ? page.counts.active + page.counts.pending : 0;
  const locked = saving || !!clear || !!deleting;
  const showingList = !draft && !expanded;
  const cancel = (
    <Button size="field" variant="outline" disabled={saving} onClick={onBack}>
      取消
    </Button>
  );
  return (
    <EmployeeDetailsSubview
      layout={showingList ? 'fixed-list' : undefined}
      title={
        draft
          ? draft.row
            ? '修改记忆'
            : '新增记忆'
          : expanded
            ? '记忆详情'
            : '员工记忆'
      }
      backIconLabel={
        discard
          ? '返回编辑'
          : deleting
            ? '取消删除'
            : draft?.row
              ? '返回记忆详情'
              : draft || expanded || (clear && !clear.unknown)
                ? '返回记忆列表'
                : '返回员工详情'
      }
      onDismiss={draft || saving ? onBack : undefined}
      opener={props.opener}
      onBack={draft?.row && !discard ? returnToDetail : onBack}
    >
      <section
        className={showingList ? `${css.page} ${css.fixedList}` : css.page}
        aria-label={props.name + '的员工记忆'}
      >
        {notice && (
          <StatusNotice tone="danger">
            {notice}{' '}
            {(canCheckDelete || canRetryRead) && (
              <Button size="field" variant="outline" onClick={retryList}>
                {canCheckDelete ? '核对删除结果' : '重新读取'}
              </Button>
            )}
          </StatusNotice>
        )}
        {draft ? (
          <>
            <div className={css.fields}>
              <label className={css.field}>
                <span>
                  <span>一句话</span>
                  <span>{Array.from(draft.summary).length} / 40 字</span>
                </span>
                <Input
                  className={css.summaryInput}
                  data-modal-autofocus
                  aria-label="一句话"
                  value={draft.summary}
                  disabled={saving}
                  onChange={(e) =>
                    setDraft({ ...draft, summary: e.target.value })
                  }
                />
              </label>
              <label className={css.field}>
                <span>
                  <span>详细说明（选填）</span>
                  <span>{Array.from(draft.details).length} / 2000 字</span>
                </span>
                <DshTextarea
                  aria-label="详细说明（选填）"
                  rows={6}
                  value={draft.details}
                  disabled={saving}
                  onChange={(e) =>
                    setDraft({ ...draft, details: e.target.value })
                  }
                />
              </label>
              <p className={css.hint}>保存后立即生效</p>
            </div>
            {discard ? (
              <div role="alert">
                放弃未保存的修改？
                <div className={css.actions}>
                  <Button
                    size="field"
                    variant="outline"
                    onClick={() => setDiscard(false)}
                  >
                    继续编辑
                  </Button>
                  <Button
                    size="field"
                    onClick={() => {
                      setDiscard(false);
                      setDraft(undefined);
                    }}
                  >
                    放弃修改
                  </Button>
                </div>
              </div>
            ) : (
              <div className={css.actions}>
                <Button
                  size="field"
                  variant="outline"
                  disabled={saving}
                  onClick={draft.row ? returnToDetail : onBack}
                >
                  放弃编辑
                </Button>
                <Button
                  size="field"
                  disabled={!pair.success || saving}
                  onClick={() => void write()}
                >
                  保存
                </Button>
              </div>
            )}
          </>
        ) : expanded ? (
          <>
            <div>
              <small className={css.status} data-state={memoryStatus(expanded)}>
                {statusLabels[memoryStatus(expanded)]}
              </small>
              <h3 className={css.heading}>{expanded.summary}</h3>
            </div>
            <div className={css.footer}>
              <p className={expanded.details ? css.detail : css.empty}>
                {expanded.details ?? '无详细说明'}
              </p>
              <small className={css.meta}>
                {expanded.state === 'pending'
                  ? '添加于 '
                  : expanded.resident === false
                    ? '更新于 '
                    : '生效于 '}
                {memoryDate(expanded.updatedAt)}
              </small>
            </div>
            <EmployeeMemorySource memoryId={expanded.id} onRead={readSource} />
            {deleting ? (
              <div role="alert">
                {!deleting.checkOnly && '删除这条记忆？删除后无法恢复。'}
                <div className={css.actions}>
                  {cancel}
                  <Button
                    size="field"
                    variant="outline"
                    className={css.danger}
                    disabled={saving}
                    onClick={() => void write()}
                  >
                    {deleting.checkOnly ? '核对删除结果' : '确认删除'}
                  </Button>
                </div>
              </div>
            ) : (
              <div className={css.actions}>
                <Button
                  size="field"
                  variant="ghost"
                  className={css.remove}
                  disabled={saving}
                  onClick={() =>
                    setDeleting({
                      row: expanded,
                      checkOnly: client.hasPendingDelete(expanded.id),
                    })
                  }
                >
                  删除
                </Button>
                <Button
                  size="field"
                  disabled={saving || client.hasPendingDelete(expanded.id)}
                  onClick={() =>
                    setDraft({
                      row: expanded,
                      summary: expanded.summary,
                      details: expanded.details ?? '',
                    })
                  }
                >
                  修改
                </Button>
              </div>
            )}
          </>
        ) : (
          <>
            <p>
              {props.name}
              会记住你的工作偏好。已归档的记忆不再自动带入对话，仍可查看或修改。
            </p>
            <div className={css.actions}>
              <Input
                className={css.searchInput}
                aria-label="搜索记忆"
                placeholder="搜索记忆"
                value={search}
                disabled={locked}
                onChange={(e) => {
                  detailRead.current?.abort();
                  setExpanded(undefined);
                  setPage(null);
                  setMore(undefined);
                  setError('');
                  setSearch(e.target.value);
                }}
              />
              <Button
                size="field"
                variant="outline"
                startIcon={<IconPlusOutlineRegular size={16} />}
                disabled={locked || !page}
                onClick={() => {
                  detailRead.current?.abort();
                  setError('');
                  setDraft({ row: null, summary: '', details: '' });
                }}
              >
                添加
              </Button>
            </div>
            <div
              className={css.list}
              role="region"
              aria-label="记忆条目"
              tabIndex={0}
            >
              {page && (
                <div>
                  {[...page.active, ...page.pending].map((row) => (
                    <article key={row.id} className={css.item}>
                      <Button
                        type="button"
                        variant="ghost"
                        className={css.summary}
                        aria-label={
                          row.summary + '，' + statusLabels[memoryStatus(row)]
                        }
                        disabled={locked}
                        onClick={() => void inspect(row)}
                      >
                        <i
                          className={css.itemDot}
                          aria-hidden="true"
                          data-state={memoryStatus(row)}
                        />
                        <span>
                          {row.summary}
                          <small>
                            {row.sourceLabel}
                            {row.state === 'active' && row.resident === false
                              ? ' · 已归档'
                              : ''}{' '}
                            · {memoryDate(row.updatedAt)}
                          </small>
                        </span>
                        <IconChevronRightOutlineRegular size={16} />
                      </Button>
                    </article>
                  ))}
                </div>
              )}
              {loading ? (
                <StatusNotice>正在读取记忆…</StatusNotice>
              ) : (
                page &&
                page.active.length + page.pending.length === 0 && (
                  <p className={css.empty}>
                    {search ? '没有找到相关记忆' : '还没有员工记忆'}
                  </p>
                )
              )}
              {page && (page.nextActiveCursor || page.nextPendingCursor) && (
                <Button
                  size="field"
                  variant="outline"
                  disabled={locked || loading}
                  onClick={() => {
                    setError('');
                    setMore(page);
                  }}
                >
                  加载更多
                </Button>
              )}
            </div>
            {clear ? (
              <div role="alert" className={css.footer}>
                <strong>
                  清空{props.name}的全部 {clear.count} 条员工记忆？
                </strong>
                <p>
                  包括已归档的记忆和历史草稿，清空后无法恢复。聊天记录、员工人设、企业资料、其他员工的记忆和历史审计记录不受影响。
                </p>
                <div className={css.actions}>
                  {!clear.unknown && cancel}
                  <Button
                    size="field"
                    className={css.danger}
                    variant="outline"
                    disabled={saving}
                    onClick={() => void write()}
                  >
                    {clear.unknown ? '核对清空结果' : '确认清空'}
                  </Button>
                </div>
              </div>
            ) : (
              page &&
              count > 0 && (
                <div className={css.footer}>
                  <div className={css.actions}>
                    <Button
                      size="field"
                      className={css.danger}
                      variant="outline"
                      disabled={locked || loading}
                      onClick={() => {
                        detailRead.current?.abort();
                        setError('');
                        setClear({
                          count,
                          version: page.collectionVersion,
                          key: crypto.randomUUID(),
                        });
                      }}
                    >
                      清空员工记忆
                    </Button>
                  </div>
                </div>
              )
            )}
          </>
        )}
      </section>
    </EmployeeDetailsSubview>
  );
}
