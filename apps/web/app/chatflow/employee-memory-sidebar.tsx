'use client';

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  IconButton,
  StatusNotice,
} from '@allrice/ui/workbench';
import {
  IconCloseOutlineRegular,
  Input,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  PersonalMemoryPairSchema,
  type EmployeeAccentColor,
  type EmployeeMemoryRecord,
} from '@allrice/contracts';
import {
  MemoryClientError,
  memoryUnknown,
  type MemoryPair,
  type MemoryRow,
  type MemorySourceRead,
} from '../../lib/memory/employee-memory-client';
import { EmployeeAvatar } from './employee-persona-card';
import { EmployeeMemorySource } from './employee-memory-source';
import type { EmployeeMemoryDraft } from '../../lib/memory/employee-memory-page-writes';
import {
  createEmployeeMemoryDrafts,
  type EmployeeMemoryDraftPort,
} from '../../lib/memory/employee-memory-drafts';
export { createEmployeeMemoryDrafts } from '../../lib/memory/employee-memory-drafts';
export type { EmployeeMemoryDraftPort } from '../../lib/memory/employee-memory-drafts';
import { DshTextarea } from '../../components/dsh-textarea';
import {
  useEmployeeDialogKeyboard,
  useEmployeeDialogLayer,
} from './employee-dialog-keyboard';
import css from './employee-memory-sidebar.module.css';

export type MemorySidebarRow = MemoryRow;
export type MemorySidebarDetail = EmployeeMemoryRecord;
export type MemorySidebarInput = MemoryPair;
type Props = {
  targetKey: string;
  employeeName: string;
  employeeColor?: EmployeeAccentColor;
  rows: readonly MemorySidebarRow[];
  pendingTotal?: number;
  pendingPage?: { loading: boolean; error: boolean; load: () => void };
  revalidating?: boolean;
  active?: boolean;
  loading?: boolean;
  error?: string;
  drafts?: EmployeeMemoryDraftPort;
  onReload?: () => void;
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
const noSubscription = () => () => {};
const notSaving = () => false;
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

function draftVersionChanged(
  row: MemorySidebarRow | null,
  current: MemorySidebarRow | null,
) {
  return Boolean(
    row &&
    current &&
    (current.revision !== row.revision ||
      current.pairDigest !== row.pairDigest ||
      current.state !== row.state),
  );
}

function Sidebar(props: Props) {
  const [localDrafts] = useState(createEmployeeMemoryDrafts);
  const drafts = props.drafts ?? localDrafts;
  const [selected, setSelected] = useState<MemorySidebarRow | null>(null);
  const [detail, setDetail] = useState<MemorySidebarDetail | null>(null);
  const [editing, setEditing] = useState(false);
  const [draftConflict, setDraftConflict] = useState(false);
  const [deleting, setDeleting] = useState<{
    row: MemorySidebarRow;
    fromDetail: boolean;
  } | null>(null);
  const [summary, setSummary] = useState('');
  const [details, setDetails] = useState('');
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const editDraft = useRef<EmployeeMemoryDraft | null>(null);
  const pendingWrite = useRef(false);
  const restoredDraft = useRef(false);
  const readController = useRef<AbortController | null>(null);
  const deleteCancel = useRef<HTMLButtonElement>(null);
  const detailDelete = useRef<HTMLButtonElement>(null);
  const dialogPopup = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const captureOpener = () => {
    if (!selected && !editing && typeof document !== 'undefined') {
      const current = document.activeElement;
      if (current instanceof HTMLElement) openerRef.current = current;
    }
  };
  const deleteTitle = useId();
  const deleteTarget = useId();
  const deleteDescription = `${deleteTitle} ${deleteTarget}`;
  const returnToDetail = useRef(false);
  const alive = useRef(true);
  const active = props.rows
    .filter((row) => row.state === 'active')
    .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const pending = props.rows
    .filter((row) => row.state === 'pending')
    .toSorted((a, b) => Date.parse(b.capturedAt) - Date.parse(a.capturedAt));
  const full = active.length >= 100;
  const available = !props.loading && !props.revalidating && !props.error;
  const saving = useSyncExternalStore(
    drafts.subscribeDrafts ?? noSubscription,
    () => drafts.isSaving?.(selected) ?? false,
    notSaving,
  );

  useLayoutEffect(() => {
    if (!available || props.active === false || restoredDraft.current) return;
    const draft = drafts.readDraft?.();
    const row = draft?.row ?? null;
    const current = row && props.rows.find((entry) => entry.id === row.id);
    if (row && !current) return;
    restoredDraft.current = true;
    if (!draft) return;
    setDraftConflict(draftVersionChanged(row, current ?? null));
    editDraft.current = draft;
    setSelected(row);
    setSummary(draft.summary);
    setDetails(draft.details);
    setError(drafts.readDraftError?.(draft) ?? '');
    setEditing(true);
  }, [available, drafts, props.active, props.rows]);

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
    if (props.active === false) return;
    if (deleting) deleteCancel.current?.focus({ preventScroll: true });
    else if (returnToDetail.current) {
      returnToDetail.current = false;
      detailDelete.current?.focus({ preventScroll: true });
    }
  }, [deleting, props.active]);

  const dismiss = useCallback((message = '') => {
    readController.current?.abort();
    editDraft.current = null;
    setSelected(null);
    setDetail(null);
    setEditing(false);
    setDraftConflict(false);
    setReading(false);
    setDeleting(null);
    setError(message);
  }, []);
  useLayoutEffect(
    () =>
      drafts.subscribeDrafts?.((change) => {
        if (
          change.type === 'refresh' &&
          selected &&
          change.conflict?.id === selected.id &&
          !draftVersionChanged(change.conflict, selected)
        )
          setDraftConflict(true);
        if (
          change.type === 'save-failed' &&
          editDraft.current === change.draft
        ) {
          setError(change.message);
          if (change.conflict) setDraftConflict(true);
        }
        if (
          change.type === 'saved' &&
          editDraft.current === change.draft &&
          !pendingWrite.current
        )
          dismiss();
      }),
    [drafts, dismiss, selected],
  );
  useLayoutEffect(() => {
    if (
      available &&
      props.active !== false &&
      !pendingWrite.current &&
      selected &&
      !props.rows.some(({ id }) => id === selected.id)
    )
      dismiss('这条记忆已无法查看。');
  }, [available, dismiss, props.active, props.rows, selected]);

  function close() {
    if (pendingWrite.current || (editing && saving)) return;
    if (deleting) cancelDelete();
    else dismiss();
  }
  const dialogOpen = props.active !== false && Boolean(selected || editing);
  const dialogBlocked = busy || (editing && saving);
  const { ignoreEscape } = useEmployeeDialogKeyboard(dialogOpen);
  const setLayer = useEmployeeDialogLayer(close, dialogOpen, {
    lockScroll: true,
  });
  const setPopup = useCallback(
    (node: HTMLDivElement | null) => {
      dialogPopup.current = node;
      setLayer(node);
    },
    [setLayer],
  );
  const wasDialogOpen = useRef(false);
  useLayoutEffect(() => {
    const previouslyOpen = wasDialogOpen.current;
    wasDialogOpen.current = dialogOpen;
    if (previouslyOpen && !dialogOpen && props.active !== false) {
      const opener = openerRef.current;
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    }
  }, [dialogOpen, props.active]);
  useLayoutEffect(() => {
    if (!dialogOpen || !editing) return;
    dialogPopup.current
      ?.querySelector<HTMLElement>('[data-modal-autofocus]')
      ?.focus({ preventScroll: true });
  }, [dialogOpen, editing]);
  async function read(row: MemorySidebarRow) {
    captureOpener();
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
  function draftFor(row: MemorySidebarRow | null) {
    const draft = drafts.readDraft?.(row);
    return draft?.row?.id === row?.id ? draft : undefined;
  }
  function edit(value: MemorySidebarDetail | null) {
    if (drafts.isSaving?.(value)) return;
    captureOpener();
    const draft = draftFor(value);
    editDraft.current = draft ?? null;
    readController.current?.abort();
    setSelected(draft ? draft.row : value);
    setDetail(value);
    setSummary(draft?.summary ?? value?.summary ?? '');
    setDetails(draft?.details ?? value?.details ?? '');
    setError(draft ? (drafts.readDraftError?.(draft) ?? '') : '');
    setReading(false);
    setEditing(true);
    setDraftConflict(
      draftVersionChanged(draft?.row ?? null, value) ||
        (draftConflict && Boolean(value && selected?.id === value.id)),
    );
  }
  function discard() {
    if (pendingWrite.current || saving) return;
    if (draftFor(selected)) drafts.writeDraft?.(null, selected);
    close();
  }
  function updateDraft(summary: string, details: string) {
    setSummary(summary);
    setDetails(details);
    const draft = { row: selected, summary, details };
    editDraft.current = draft;
    drafts.writeDraft?.(draft);
  }
  async function mutate(action: () => Promise<void>) {
    if (pendingWrite.current) return;
    pendingWrite.current = true;
    setBusy(true);
    setError('');
    try {
      await action();
      if (!alive.current) return;
      editDraft.current = null;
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
    captureOpener();
    setError('');
    setDeleting({ row, fromDetail: selected !== null });
    if (!selected) setSelected(row);
  }
  function cancelDelete() {
    if (pendingWrite.current) return;
    if (deleting?.fromDetail) returnToDetail.current = true;
    else dismiss();
    setDeleting(null);
    setError('');
  }
  const canSave =
    available &&
    !saving &&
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
            <Button
              type="button"
              variant="ghost"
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
            </Button>
            {row.state === 'pending' && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  className={css.confirm}
                  disabled={busy || full || !available}
                  onClick={() => void mutate(() => props.onConfirm(row))}
                >
                  确认
                </Button>
                <IconButton
                  type="button"
                  variant="ghost"
                  className={css.remove}
                  aria-label={`删除${row.summary}`}
                  disabled={busy || !available}
                  onClick={() => askDelete(row)}
                >
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1"
                    aria-hidden="true"
                  >
                    <path d="M2.5 2.5L13.5 13.5M13.5 2.5L2.5 13.5" />
                  </svg>
                </IconButton>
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
        <EmployeeAvatar
          name={props.employeeName}
          accentColor={props.employeeColor}
          className={css.avatar}
        />
        <div className={css.heading}>
          <h3>{props.employeeName} · 记忆</h3>
          <small>（确认后生效）</small>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={css.add}
          startIcon={
            <svg
              width="14"
              height="14"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1"
              aria-hidden="true"
            >
              <path d="M8 2V14M2 8H14" />
            </svg>
          }
          disabled={busy || full || !available}
          onClick={() => edit(null)}
        >
          新增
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
            {props.onReload && (
              <Button
                type="button"
                variant="ghost"
                className={css.inlineAction}
                onClick={props.onReload}
              >
                重试
              </Button>
            )}
          </p>
        ) : (
          <>
            {full && (
              <StatusNotice className={css.warning}>{fullMessage}</StatusNotice>
            )}
            {pending.length > 0 && (
              <section aria-label="待确认">
                <h4 className={css.group}>
                  待确认 {props.pendingTotal ?? pending.length}
                </h4>
                {renderRows(pending)}
                {props.pendingPage && (
                  <div className={css.pagination}>
                    {props.pendingPage.error && (
                      <span role="alert">更多记忆读取失败</span>
                    )}
                    <Button
                      type="button"
                      variant={props.pendingPage.error ? 'outline' : 'ghost'}
                      className={
                        props.pendingPage.error ? css.confirm : undefined
                      }
                      disabled={busy || !available || props.pendingPage.loading}
                      aria-busy={props.pendingPage.loading}
                      onClick={props.pendingPage.load}
                    >
                      {props.pendingPage.loading
                        ? '正在读取…'
                        : props.pendingPage.error
                          ? '重试'
                          : '加载更多'}
                    </Button>
                  </div>
                )}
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
      {/* Pane-owned dialog: useEmployeeDialogLayer traps Tab/Escape and locks
          body scroll while modal={false} keeps host dock tabs/alerts reachable. */}
      <Dialog
        open={dialogOpen}
        modal={false}
        disablePointerDismissal={dialogBlocked}
        onOpenChange={(open, event) => {
          if (open) return;
          const outsideNonBackdrop =
            event.reason === 'outside-press' &&
            event.event instanceof Event &&
            (event.event.target as Element | null)?.getAttribute?.(
              'data-slot',
            ) !== 'workbench-dialog-backdrop';
          if (
            dialogBlocked ||
            event.reason === 'focus-out' ||
            outsideNonBackdrop ||
            ignoreEscape(event.reason, event.event)
          ) {
            event.cancel();
          } else {
            close();
          }
        }}
      >
        {dialogOpen && (
          <DialogContent
            ref={setPopup}
            aria-modal="true"
            aria-label={
              editing
                ? selected
                  ? '修改记忆'
                  : '新增记忆'
                : (shown?.summary ?? '记忆')
            }
            aria-labelledby={undefined}
            size={deleting ? 'compact' : 'default'}
            initialFocus={() =>
              (deleting
                ? deleteCancel.current
                : editing
                  ? dialogPopup.current?.querySelector<HTMLElement>(
                      '[data-modal-autofocus]',
                    )
                  : null) ?? true
            }
            finalFocus={() =>
              openerRef.current?.isConnected ? openerRef.current : true
            }
          >
            <DialogHeader
              className={css.dialogHeader}
              close={
                <IconButton
                  aria-label="关闭"
                  disabled={dialogBlocked}
                  onClick={close}
                >
                  <IconCloseOutlineRegular size={16} />
                </IconButton>
              }
            >
              {deleting ? (
                <DialogTitle id={deleteTitle}>确认删除这条记忆？</DialogTitle>
              ) : editing ? (
                <DialogTitle>{selected ? '修改记忆' : '新增记忆'}</DialogTitle>
              ) : (
                <>
                  <span className={css.status}>
                    <i
                      className={`${css.dot} ${shown?.state === 'pending' ? css.pending : ''}`}
                    />
                    {shown?.state === 'active' ? '生效中' : '待确认'}
                  </span>
                  <DialogTitle className={css.detailTitle}>
                    {shown?.summary}
                  </DialogTitle>
                </>
              )}
            </DialogHeader>
            {deleting ? (
              <>
                <DialogBody className={css.dialogBody}>
                  <p id={deleteTarget} className={css.deleteSummary}>
                    {deleting.row.summary}
                  </p>
                  {error && (
                    <p role="alert" className={css.message}>
                      {error}
                    </p>
                  )}
                </DialogBody>
                <DialogFooter className={css.footer}>
                  <Button
                    ref={deleteCancel}
                    type="button"
                    variant="outline"
                    data-modal-autofocus
                    aria-describedby={deleteDescription}
                    disabled={busy}
                    onClick={cancelDelete}
                  >
                    取消
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    tone="danger"
                    aria-describedby={deleteDescription}
                    disabled={busy || !available}
                    onClick={() =>
                      void mutate(async () => {
                        await props.onDelete(deleting.row);
                        if (draftFor(deleting.row))
                          drafts.writeDraft?.(null, deleting.row);
                      })
                    }
                  >
                    删除
                  </Button>
                </DialogFooter>
              </>
            ) : editing ? (
              <form
                className={css.form}
                aria-label={`${props.employeeName} · ${selected ? '修改记忆' : '新增记忆'}`}
                onSubmit={(event) => {
                  event.preventDefault();
                  if (canSave) {
                    const submitted = editDraft.current;
                    if (
                      pendingWrite.current ||
                      (submitted && draftFor(selected) !== submitted)
                    )
                      return;
                    const end = submitted
                      ? drafts.beginSave?.(submitted)
                      : undefined;
                    if (end === null) return;
                    void mutate(async () => {
                      try {
                        await props.onSave(
                          {
                            summary: summary.trim(),
                            details: details.trim() ? details : null,
                          },
                          selected,
                        );
                        if (submitted) {
                          if (drafts.confirmDraft)
                            drafts.confirmDraft(submitted);
                          else if (draftFor(selected) === submitted)
                            drafts.writeDraft?.(null, selected);
                        }
                      } catch (cause) {
                        if (submitted)
                          drafts.failDraft?.(
                            submitted,
                            cause instanceof MemoryClientError
                              ? cause.message
                              : memoryUnknown,
                            cause instanceof MemoryClientError &&
                              cause.reason === 'cas_conflict',
                          );
                        throw cause;
                      } finally {
                        end?.();
                      }
                    });
                  }
                }}
              >
                <DialogBody className={css.dialogBody}>
                  <label className={css.field}>
                    <span>
                      <span>一句话</span>
                      <span>{size(summary)} / 40 字</span>
                    </span>
                    <Input
                      className={css.summaryInput}
                      value={summary}
                      disabled={busy || saving}
                      data-modal-autofocus
                      onChange={(event) =>
                        updateDraft(event.target.value, details)
                      }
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
                      disabled={busy || saving}
                      onChange={(event) =>
                        updateDraft(summary, event.target.value)
                      }
                      rows={6}
                    />
                  </label>
                  <p className={css.hint}>
                    保存后立即生效 · 生效中 {active.length} / 100
                  </p>
                  {props.error && (
                    <p role="alert" className={css.message}>
                      {props.error}{' '}
                      <Button
                        type="button"
                        variant="ghost"
                        className={css.inlineAction}
                        disabled={busy}
                        onClick={props.onReload}
                      >
                        重试
                      </Button>
                    </p>
                  )}
                  {(draftConflict || error) && (
                    <p role="alert" className={css.message}>
                      {draftConflict
                        ? '记忆已变化，请重新读取后再操作。'
                        : error}
                    </p>
                  )}
                </DialogBody>
                <DialogFooter className={css.footer}>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy || saving}
                    onClick={discard}
                  >
                    放弃编辑
                  </Button>
                  <Button type="submit" disabled={busy || !canSave}>
                    保存
                  </Button>
                </DialogFooter>
              </form>
            ) : (
              <>
                <DialogBody className={css.dialogBody}>
                  {reading ? (
                    <p role="status" className={css.reading}>
                      正在读取记忆…
                    </p>
                  ) : selected && error ? (
                    <p role="alert" className={css.message}>
                      {error}{' '}
                      <Button
                        type="button"
                        variant="ghost"
                        className={css.inlineAction}
                        disabled={busy}
                        onClick={() => selected && void read(selected)}
                      >
                        重试
                      </Button>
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
                </DialogBody>
                <DialogFooter className={css.footer}>
                  <Button
                    ref={detailDelete}
                    type="button"
                    variant="ghost"
                    tone="danger"
                    className={css.deleteAction}
                    disabled={busy || !shown || !available}
                    onClick={() => shown && askDelete(shown)}
                  >
                    删除
                  </Button>
                  <Button
                    type="button"
                    variant={shown?.state === 'active' ? 'default' : 'outline'}
                    disabled={busy || saving || !detail || !available}
                    onClick={() => detail && edit(detail)}
                  >
                    修改
                  </Button>
                  {shown?.state === 'pending' && (
                    <Button
                      type="button"
                      disabled={busy || full || !detail || !available}
                      onClick={() =>
                        detail && void mutate(() => props.onConfirm(detail))
                      }
                    >
                      确认
                    </Button>
                  )}
                </DialogFooter>
              </>
            )}
          </DialogContent>
        )}
      </Dialog>
    </section>
  );
}
