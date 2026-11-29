'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import {
  PersonalMemoryPairSchema,
  type EmployeeMemoryRecord,
} from '@allrice/contracts';
import {
  MemoryClientError,
  memoryUnknown,
  type MemoryPair,
  type MemoryRow,
  type MemorySourceRead,
} from '../../lib/memory/employee-memory-client';
import { EmployeeMemoryDeleteConfirmation } from './employee-memory-delete-confirmation';
import { EmployeeMemorySource } from './employee-memory-source';
import type { EmployeeMemoryPageWrites } from '../../lib/memory/employee-memory-page-writes';
import { DshTextarea } from '../../components/dsh-textarea';
import css from './employee-memory-sidebar.module.css';

export type MemorySidebarRow = MemoryRow;
export type MemorySidebarDetail = EmployeeMemoryRecord;
export type MemorySidebarInput = MemoryPair;
type Props = {
  targetKey: string;
  employeeName: string;
  rows: readonly MemorySidebarRow[];
  revalidating?: boolean;
  active?: boolean;
  loading?: boolean;
  error?: string;
  drafts?: Pick<EmployeeMemoryPageWrites, 'readDraft' | 'writeDraft'>;
  onReload: () => void;
  onReadDetail: (
    row: MemorySidebarRow,
    signal: AbortSignal,
  ) => Promise<MemorySidebarDetail>;
  onReadSource?: MemorySourceRead;
  onConfirm: (row: MemorySidebarRow) => Promise<void>;
  onDelete: (row: MemorySidebarRow) => Promise<void>;
  onSave: (
    input: MemorySidebarInput,
    row: MemorySidebarRow | null,
  ) => Promise<void>;
};

export function EmployeeMemorySidebar(props: Props) {
  return <Sidebar key={props.targetKey} {...props} />;
}

const fullMessage =
  '记忆已满（100 / 100）。删掉不再用的记忆后，才能新增或确认新的。';
const size = (value: string) => Array.from(value).length;
const unboundSource: MemorySourceRead = async () => {
  throw Error('Memory source reader is not bound');
};
function dateParts(value: string) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const pad = (part: number) => String(part).padStart(2, '0');
  return {
    day: `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    time: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
    today: date.toDateString() === new Date().toDateString(),
  };
}
function listDate(value: string) {
  const parts = dateParts(value);
  return parts ? (parts.today ? '今天' : parts.day) : '';
}

function Sidebar(props: Props) {
  const [selected, setSelected] = useState<MemorySidebarRow | null>(null);
  const [detail, setDetail] = useState<MemorySidebarDetail | null>(null);
  const [editing, setEditing] = useState(false);
  const [draftConflict, setDraftConflict] = useState(false);
  const [deleting, setDeleting] = useState<MemorySidebarRow | null>(null);
  const [summary, setSummary] = useState('');
  const [details, setDetails] = useState('');
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pendingWrite = useRef(false);
  const restoredDraft = useRef(false);
  const readController = useRef<AbortController | null>(null);
  const detailHeader = useRef<HTMLElement | null>(null);
  const restoreDetailLayer = useRef<(() => void) | null>(null);
  const alive = useRef(true);
  const active = props.rows
    .filter((row) => row.state === 'active')
    .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const pending = props.rows
    .filter((row) => row.state === 'pending')
    .toSorted((a, b) => Date.parse(b.capturedAt) - Date.parse(a.capturedAt));
  const full = active.length >= 100;
  const available = !props.loading && !props.revalidating && !props.error;

  useLayoutEffect(() => {
    if (!available || props.active === false || restoredDraft.current) return;
    restoredDraft.current = true;
    const draft = props.drafts?.readDraft?.();
    if (!draft) return;
    const row = draft.row;
    const current = row && props.rows.find((entry) => entry.id === row.id);
    if (row && !current) {
      props.drafts?.writeDraft?.(null);
      return;
    }
    if (
      row &&
      current &&
      (current.revision !== row.revision ||
        current.pairDigest !== row.pairDigest ||
        current.state !== row.state)
    ) {
      setDraftConflict(true);
      setError('记忆已变化，请重新读取后再操作。');
    }
    setSelected(row);
    setSummary(draft.summary);
    setDetails(draft.details);
    setEditing(true);
  }, [available, props.active, props.drafts, props.rows]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      readController.current?.abort();
    };
  }, []);
  // Detail, edit and delete retain the exact selected snapshot. A background
  // list refresh cannot silently replace its identity, revision or pairDigest.
  useLayoutEffect(() => {
    if (!deleting || props.active === false) return;
    const layer =
      detailHeader.current?.closest('[role="dialog"]')?.parentElement;
    if (!layer) return;
    const previousInert = layer.inert;
    const previousHidden = layer.getAttribute('aria-hidden');
    const restore = () => {
      layer.inert = previousInert;
      if (previousHidden === null) layer.removeAttribute('aria-hidden');
      else layer.setAttribute('aria-hidden', previousHidden);
    };
    // Native Modal has already moved focus into its top layer. Only this
    // sidebar's retained parent layer is hidden from assistive technology.
    layer.inert = true;
    layer.setAttribute('aria-hidden', 'true');
    restoreDetailLayer.current = restore;
    return () => {
      restore();
      if (restoreDetailLayer.current === restore)
        restoreDetailLayer.current = null;
    };
  }, [deleting, props.active]);

  function close() {
    if (pendingWrite.current) return;
    props.drafts?.writeDraft?.(null);
    readController.current?.abort();
    setSelected(null);
    setDetail(null);
    setEditing(false);
    setDraftConflict(false);
    setReading(false);
    setError('');
  }
  async function read(row: MemorySidebarRow) {
    props.drafts?.writeDraft?.(null);
    readController.current?.abort();
    const controller = new AbortController();
    readController.current = controller;
    setSelected(row);
    setDetail(null);
    setEditing(false);
    setDraftConflict(false);
    setError('');
    setReading(true);
    try {
      const value = await props.onReadDetail(row, controller.signal);
      if (!alive.current || controller.signal.aborted) return;
      if (value.id !== row.id) throw Error('Memory target changed');
      setDetail(value);
    } catch {
      if (alive.current && !controller.signal.aborted)
        setError('记忆读取失败，请重试。');
    } finally {
      if (alive.current && !controller.signal.aborted) setReading(false);
    }
  }
  function edit(value: MemorySidebarDetail | null) {
    props.drafts?.writeDraft?.(null);
    readController.current?.abort();
    setSelected(value);
    setDetail(value);
    setSummary(value?.summary ?? '');
    setDetails(value?.details ?? '');
    setError('');
    setReading(false);
    setEditing(true);
    setDraftConflict(false);
  }
  async function mutate(action: () => Promise<void>) {
    if (pendingWrite.current) return;
    pendingWrite.current = true;
    setBusy(true);
    setError('');
    try {
      await action();
      props.drafts?.writeDraft?.(null);
      if (!alive.current) return;
      setSelected(null);
      setDetail(null);
      setEditing(false);
      setDeleting(null);
    } catch (cause) {
      if (alive.current)
        setError(
          cause instanceof MemoryClientError ? cause.message : memoryUnknown,
        );
    } finally {
      pendingWrite.current = false;
      if (alive.current) setBusy(false);
    }
  }
  function askDelete(row: MemorySidebarRow) {
    setError('');
    setDeleting(row);
  }
  function cancelDelete() {
    if (pendingWrite.current) return;
    // Re-enable the invoking control before native Modal's layout cleanup
    // restores focus, including Escape and mask cancellation.
    restoreDetailLayer.current?.();
    setDeleting(null);
    setError('');
  }
  const canSave =
    available &&
    !draftConflict &&
    summary.trim().length > 0 &&
    size(summary) <= 40 &&
    size(details) <= 2000 &&
    PersonalMemoryPairSchema.safeParse({
      summary,
      details: details.trim() ? details : null,
    }).success &&
    (!full || selected?.state === 'active');
  const shown = detail ?? selected;
  const timestamp = shown
    ? dateParts(shown.state === 'active' ? shown.updatedAt : shown.capturedAt)
    : null;
  function renderRows(rows: MemorySidebarRow[]) {
    return (
      <ul className={css.list}>
        {rows.map((row) => (
          <li key={row.id} className={css.row} data-memory-id={row.id}>
            <button
              type="button"
              className={css.open}
              disabled={busy || !available}
              onClick={() => void read(row)}
            >
              <span
                className={`${css.dot} ${row.state === 'pending' ? css.pending : ''}`}
                aria-hidden="true"
              />
              <span className={css.summary}>{row.summary}</span>
              <time
                className={css.date}
                dateTime={
                  row.state === 'active' ? row.updatedAt : row.capturedAt
                }
              >
                {listDate(
                  row.state === 'active' ? row.updatedAt : row.capturedAt,
                )}
              </time>
            </button>
            {row.state === 'pending' && (
              <>
                <button
                  type="button"
                  className={css.confirm}
                  disabled={busy || full || !available}
                  onClick={() => void mutate(() => props.onConfirm(row))}
                >
                  确认
                </button>
                <button
                  type="button"
                  className={css.remove}
                  aria-label={`删除${row.summary}`}
                  disabled={busy || !available}
                  onClick={() => askDelete(row)}
                >
                  ×
                </button>
              </>
            )}
          </li>
        ))}
      </ul>
    );
  }
  return (
    <section className={css.panel} aria-label={`${props.employeeName} · 记忆`}>
      <header className={css.header}>
        <span className={css.avatar} aria-hidden="true">
          {Array.from(props.employeeName)[0]}
        </span>
        <div className={css.heading}>
          <h3>{props.employeeName} · 记忆</h3>
          <small>（确认后生效）</small>
        </div>
        <Button
          type="button"
          variant="outline"
          className={css.add}
          disabled={busy || full || !available}
          onClick={() => edit(null)}
        >
          ＋ 新增
        </Button>
      </header>
      <div className={css.body}>
        {props.loading ? (
          <p role="status" className={css.reading}>
            正在读取记忆…
          </p>
        ) : props.error ? (
          <p role="alert" className={css.message}>
            {props.error}{' '}
            <button type="button" onClick={props.onReload}>
              重试
            </button>
          </p>
        ) : (
          <>
            {full && <p className={css.warning}>{fullMessage}</p>}
            {pending.length > 0 && (
              <section aria-label="待确认">
                <h4 className={css.group}>待确认 {pending.length}</h4>
                {renderRows(pending)}
              </section>
            )}
            {props.rows.length ? (
              <section aria-label="生效中">
                <h4 className={css.group}>
                  <span>生效中</span>
                  <span>{active.length} / 100</span>
                </h4>
                {renderRows(active)}
              </section>
            ) : (
              <div className={css.empty}>
                <h4>还没有记忆</h4>
                <p>
                  聊天里提到的习惯和规则，{props.employeeName}{' '}
                  会记下来等你确认；也可以直接新增。
                </p>
              </div>
            )}
          </>
        )}
        {error && !selected && !editing && !deleting && (
          <p role="alert" className={css.message}>
            {error}
          </p>
        )}
      </div>
      <Modal
        key={editing ? 'edit' : 'detail'}
        open={props.active !== false && Boolean(selected || editing)}
        onClose={close}
        headless
        title={
          editing
            ? selected
              ? '修改记忆'
              : '新增记忆'
            : (shown?.summary ?? '记忆')
        }
        className={css.dialog}
      >
        <header ref={detailHeader} className={css.dialogHeader}>
          {editing ? (
            <h2>{selected ? '修改记忆' : '新增记忆'}</h2>
          ) : (
            <span className={css.status}>
              <i
                className={`${css.dot} ${shown?.state === 'pending' ? css.pending : ''}`}
              />
              {shown?.state === 'active' ? '生效中' : '待确认'}
            </span>
          )}
          <button
            type="button"
            className={css.close}
            aria-label="关闭"
            disabled={busy}
            onClick={close}
          >
            ×
          </button>
        </header>
        {editing ? (
          <form
            aria-label={`${props.employeeName} · ${selected ? '修改记忆' : '新增记忆'}`}
            onSubmit={(event) => {
              event.preventDefault();
              if (canSave)
                void mutate(() =>
                  props.onSave(
                    {
                      summary: summary.trim(),
                      details: details.trim() ? details : null,
                    },
                    selected,
                  ),
                );
            }}
          >
            <div className={css.dialogBody}>
              <label className={css.field}>
                <span>
                  <span>一句话</span>
                  <span>{size(summary)} / 40 字</span>
                </span>
                <Input
                  value={summary}
                  disabled={busy}
                  data-modal-autofocus
                  onChange={(event) => {
                    const value = event.target.value;
                    setSummary(value);
                    props.drafts?.writeDraft?.({
                      row: selected,
                      summary: value,
                      details,
                    });
                  }}
                  required
                />
              </label>
              <label className={css.field}>
                <span>
                  <span>详细说明（选填）</span>
                  <span>{size(details)} / 2000 字</span>
                </span>
                <DshTextarea
                  value={details}
                  disabled={busy}
                  onChange={(event) => {
                    const value = event.target.value;
                    setDetails(value);
                    props.drafts?.writeDraft?.({
                      row: selected,
                      summary,
                      details: value,
                    });
                  }}
                  rows={6}
                />
              </label>
              <p className={css.hint}>
                保存后立即生效 · 生效中 {active.length} / 100
              </p>
              {props.error && (
                <p role="alert" className={css.message}>
                  {props.error}{' '}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={props.onReload}
                  >
                    重试
                  </button>
                </p>
              )}
              {error && (
                <p role="alert" className={css.message}>
                  {error}
                </p>
              )}
            </div>
            <footer className={css.footer}>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={close}
              >
                取消
              </Button>
              <Button
                type="submit"
                variant="primary"
                disabled={busy || !canSave}
              >
                保存
              </Button>
            </footer>
          </form>
        ) : (
          <>
            <div className={css.dialogBody}>
              <h2 className={css.detailTitle}>{shown?.summary}</h2>
              {reading ? (
                <p role="status" className={css.reading}>
                  正在读取记忆…
                </p>
              ) : error ? (
                <p role="alert" className={css.message}>
                  {error}{' '}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => selected && void read(selected)}
                  >
                    重试
                  </button>
                </p>
              ) : (
                detail &&
                (detail.details ? (
                  <p className={css.detailBody}>{detail.details}</p>
                ) : (
                  <p className={css.emptyDetails}>没有详细说明</p>
                ))
              )}
              {timestamp && (
                <p className={css.meta}>
                  {shown?.state === 'active'
                    ? `生效于 ${timestamp.day}`
                    : `添加于 ${timestamp.today ? '今天' : timestamp.day} ${timestamp.time}`}
                </p>
              )}
              {detail && !reading && (
                <EmployeeMemorySource
                  memoryId={detail.id}
                  active={props.active}
                  onRead={props.onReadSource ?? unboundSource}
                />
              )}
            </div>
            <footer className={css.footer}>
              <Button
                type="button"
                variant="ghost"
                className={css.deleteAction}
                disabled={busy || !shown || !available}
                onClick={() => shown && askDelete(shown)}
              >
                删除
              </Button>
              <Button
                type="button"
                variant={shown?.state === 'active' ? 'primary' : 'outline'}
                disabled={busy || !detail || !available}
                onClick={() => detail && edit(detail)}
              >
                修改
              </Button>
              {shown?.state === 'pending' && (
                <Button
                  type="button"
                  variant="primary"
                  disabled={busy || full || !detail || !available}
                  onClick={() =>
                    detail && void mutate(() => props.onConfirm(detail))
                  }
                >
                  确认
                </Button>
              )}
            </footer>
          </>
        )}
      </Modal>
      <EmployeeMemoryDeleteConfirmation
        memory={deleting}
        visible={props.active}
        busy={busy}
        error={error}
        onCancel={cancelDelete}
        onDelete={() => deleting && void mutate(() => props.onDelete(deleting))}
      />
    </section>
  );
}
