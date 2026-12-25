'use client';

import type { DEntryTaskQueueAttachmentSummary } from '@allrice/contracts';
import { Button, IconButton, StatusNotice } from '@allrice/ui/workbench';
import {
  FileTypeIcon,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconClockOutlineRegular,
  IconCloseOutlineRegular,
  IconEditOutlineRegular,
  IconQueueOutlineRegular,
  IconSendOutlineRegular,
  IconTrashOutlineRegular,
  IconWarningTriangleOutlineRegular,
  InlineEditor,
  Tooltip,
  fileSizeText,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { useNativeTaskQueue } from '../../../lib/d-entry/use-native-task-queue';
import styles from './native-task-queue-status.module.css';

export type NativeTaskQueuePendingAttachment =
  | Readonly<{
      type: 'image';
      value: Readonly<{
        previewUrl: string;
        name?: string;
      }>;
    }>
  | Readonly<{
      type: 'file';
      value: Readonly<{
        attachmentId?: string;
        name: string;
        bytes: number;
      }>;
    }>;

export type NativeTaskQueuePendingSubmission = Readonly<{
  requestId: string;
  placement: 'transcript' | 'queued' | 'steering';
  text: string;
  attachments: readonly NativeTaskQueuePendingAttachment[];
}>;

const EMPTY_PENDING: readonly NativeTaskQueuePendingSubmission[] = [];

function QueueFileChip({
  name,
  bytes,
}: {
  name: string;
  bytes?: number | undefined;
}) {
  return (
    <span className={styles.file} aria-label={`文件 ${name}`} title={name}>
      <span className={styles.fileIcon} aria-hidden="true">
        <FileTypeIcon path={name} size={16} />
      </span>
      <span className={styles.fileName}>{name}</span>
      {bytes !== undefined && (
        <span className={styles.fileSize}>{fileSizeText(bytes)}</span>
      )}
    </span>
  );
}

function PendingAttachmentList({
  attachments,
}: {
  attachments: readonly NativeTaskQueuePendingAttachment[];
}) {
  if (attachments.length === 0) return null;
  return (
    <span className={styles.attachments}>
      {attachments.map((attachment, index) =>
        attachment.type === 'image' ? (
          <img
            key={`${attachment.value.previewUrl}:${index}`}
            className={styles.thumb}
            src={attachment.value.previewUrl}
            alt={attachment.value.name ?? '排队图片'}
          />
        ) : (
          <QueueFileChip
            key={`${attachment.value.attachmentId ?? attachment.value.name}:${index}`}
            name={attachment.value.name}
            bytes={attachment.value.bytes}
          />
        ),
      )}
    </span>
  );
}

function PersistedAttachmentList({
  attachments,
  localSubmission,
}: {
  attachments: readonly DEntryTaskQueueAttachmentSummary[];
  localSubmission?: NativeTaskQueuePendingSubmission | undefined;
}) {
  if (attachments.length === 0) return null;
  // When the browser's in-memory submission echo is still alive for this
  // requestId, reuse its real object URL thumbnails and exact file metadata
  // for a seamless zero-flicker transition from optimistic echo to PG row.
  if (
    localSubmission &&
    localSubmission.attachments.length === attachments.length
  ) {
    return <PendingAttachmentList attachments={localSubmission.attachments} />;
  }
  return (
    <span className={styles.attachments}>
      {attachments.map((attachment, index) =>
        attachment.kind === 'image' ? (
          <span
            key={`image:${attachment.name ?? index}:${index}`}
            className={styles.thumbPlaceholder}
            aria-label={attachment.name ?? '排队图片'}
            title={attachment.name ?? '排队图片'}
          >
            <FileTypeIcon kind="image" size={16} aria-hidden="true" />
          </span>
        ) : (
          <QueueFileChip
            key={`file:${attachment.name ?? index}:${index}`}
            name={attachment.name ?? '附件'}
            bytes={attachment.bytes}
          />
        ),
      )}
    </span>
  );
}

export function NativeTaskQueueStatus({
  queue,
  threadId,
  sessionId,
  composerSubmission,
  pendingSubmissions = EMPTY_PENDING,
  running = false,
  queueMutable = true,
  canSteer = false,
  hasExternalNotify = false,
  renderUserText,
}: {
  queue: ReturnType<typeof useNativeTaskQueue>;
  threadId: string;
  sessionId: string;
  composerSubmission?:
    Readonly<{ sessionId: string; requestId: string }> | undefined;
  pendingSubmissions?: readonly NativeTaskQueuePendingSubmission[];
  running?: boolean;
  queueMutable?: boolean;
  canSteer?: boolean;
  hasExternalNotify?: boolean;
  renderUserText?: (text: string) => ReactNode;
}) {
  const threadTasks = useMemo(
    () =>
      queue.view?.tasks.filter(
        (task) =>
          task.threadId === threadId &&
          (task.state === 'queued' || task.state === 'uncertain'),
      ) ?? [],
    [queue.view?.tasks, threadId],
  );

  const uncertainTasks = useMemo(
    () => threadTasks.filter((task) => task.state === 'uncertain'),
    [threadTasks],
  );

  // Deduplicate local pending submissions against ALL active+queued tasks for
  // this thread (not only queued) so a task moving into reserved/running never
  // flashes back as a ghost optimistic row before inbox frames arrive.
  const admittedRequestIds = useMemo(() => {
    const ids = new Set<string>();
    for (const task of queue.view?.tasks ?? []) {
      if (task.threadId === threadId && task.requestId) {
        ids.add(task.requestId);
      }
    }
    return ids;
  }, [queue.view?.tasks, threadId]);

  const pendingByRequestId = useMemo(() => {
    const map = new Map<string, NativeTaskQueuePendingSubmission>();
    for (const submission of pendingSubmissions) {
      map.set(submission.requestId, submission);
    }
    return map;
  }, [pendingSubmissions]);

  // A durable row can arrive before the native composer hands off the draft.
  // Accepted submissions already in the Session snapshot can render normally.
  const composerRequestId =
    composerSubmission?.sessionId === sessionId &&
    !pendingByRequestId.has(composerSubmission.requestId)
      ? composerSubmission.requestId
      : undefined;
  const queuedTasks = useMemo(
    () =>
      threadTasks.filter(
        (task) =>
          task.state === 'queued' &&
          !(
            composerRequestId &&
            task.source === 'prompt' &&
            task.requestId === composerRequestId
          ),
      ),
    [threadTasks, composerRequestId],
  );

  const pendingQueue = useMemo(
    () =>
      pendingSubmissions.filter(
        (submission) =>
          submission.placement === 'queued' &&
          !admittedRequestIds.has(submission.requestId),
      ),
    [pendingSubmissions, admittedRequestIds],
  );

  const normalRowCount = queuedTasks.length + pendingQueue.length;
  const [collapsed, setCollapsed] = useState(true);
  const [editing, setEditing] = useState<{
    id: string;
    threadId: string;
    text: string;
  } | null>(null);
  const listId = useId();
  const editButtons = useRef(new Map<string, HTMLElement>());
  const restoreFocusId = useRef<string | null>(null);

  const activeEdit =
    editing &&
    queueMutable &&
    editing.threadId === threadId &&
    queuedTasks.some(
      (task) =>
        task.id === editing.id &&
        task.source === 'prompt' &&
        !task.steering &&
        task.editableText !== undefined,
    )
      ? editing
      : null;

  const { clearEditValidationError } = queue;
  useEffect(() => {
    if (editing && !activeEdit) {
      clearEditValidationError();
      setEditing(null);
    }
  }, [editing, activeEdit, clearEditValidationError]);

  useEffect(() => {
    if (normalRowCount === 0 && !collapsed) {
      setCollapsed(true);
    }
  }, [normalRowCount, collapsed]);

  useEffect(() => {
    if (activeEdit || !restoreFocusId.current) return;
    const target = editButtons.current.get(restoreFocusId.current);
    restoreFocusId.current = null;
    target?.focus();
  }, [activeEdit, queuedTasks]);

  const writing =
    queue.cancelling !== null ||
    queue.editing !== null ||
    queue.skipping !== null ||
    queue.steering !== null;

  const showError =
    queue.error !== null &&
    (!hasExternalNotify ||
      queue.error.kind === 'permission' ||
      queue.error.dismissible === true);

  const hasPanelContent =
    uncertainTasks.length > 0 ||
    normalRowCount > 0 ||
    Boolean(queue.view?.nextCursor);
  const hasNotices = queue.readFailed || showError || Boolean(queue.notice);

  if (!hasPanelContent && !hasNotices) return null;

  const interactionActive = queueMutable && (activeEdit !== null || writing);
  const expanded = !collapsed || interactionActive;
  const listVisible = normalRowCount === 1 || expanded;

  function beginEdit(id: string, text: string) {
    if (writing || !queueMutable) return;
    queue.clearEditValidationError();
    setEditing({ id, threadId, text });
  }

  function cancelEdit(id: string) {
    if (writing) return;
    queue.clearEditValidationError();
    restoreFocusId.current = id;
    setEditing(null);
  }

  async function saveEdit() {
    if (!activeEdit || writing || activeEdit.text.trim().length === 0) return;
    const { id, text } = activeEdit;
    const outcome = await queue.edit(id, text);
    if (
      outcome === 'edited' ||
      outcome === 'already_started' ||
      outcome === 'not_editable' ||
      outcome === 'not_found' ||
      outcome === 'permission'
    ) {
      if (outcome === 'edited') restoreFocusId.current = id;
      setEditing((current) => (current?.id === id ? null : current));
    }
  }

  function renderPreviewContent(text: string) {
    if (renderUserText) return renderUserText(text);
    return text;
  }

  return (
    <div
      className={
        hasPanelContent
          ? styles.dock
          : `${styles.dock} ${styles.dockNoticesOnly}`
      }
      role="group"
      aria-label="任务队列"
      data-queue-dock=""
    >
      {hasNotices && (
        <div className={styles.notices}>
          {queue.readFailed && (
            <StatusNotice className={styles.notice} tone="neutral">
              <IconClockOutlineRegular size={14} aria-hidden="true" />
              <span>
                {queue.retrying ? '正在读取任务队列…' : '任务队列读取失败'}
              </span>
              <Button
                variant="ghost"
                size="sm"
                loading={queue.retrying}
                disabled={writing}
                onClick={() => void queue.retryRead()}
              >
                重试
              </Button>
            </StatusNotice>
          )}
          {showError && queue.error && (
            <StatusNotice className={styles.notice} tone="danger">
              <IconWarningTriangleOutlineRegular size={14} aria-hidden="true" />
              <span>{queue.error.message}</span>
            </StatusNotice>
          )}
          {queue.notice && (
            <StatusNotice className={styles.notice}>
              {queue.notice}
            </StatusNotice>
          )}
        </div>
      )}

      {hasPanelContent && (
        <div className={styles.panel}>
          {uncertainTasks.length > 0 && (
            <ul className={styles.uncertainList} aria-label="异常待确认任务">
              {uncertainTasks.map((task) => (
                <li
                  key={task.id}
                  className={`${styles.row} ${styles.uncertainRow}`}
                >
                  <span
                    className={`${styles.lead} ${styles.leadWarn}`}
                    aria-hidden="true"
                  >
                    <IconWarningTriangleOutlineRegular size={14} />
                  </span>
                  <div className={styles.uncertainCopy}>
                    <span className={styles.uncertainTitle} role="status">
                      执行结果未确认
                    </span>
                    {task.source === 'prompt' && (
                      <span className={styles.uncertainHint}>
                        保留这条任务的记录，继续处理后面的消息。
                      </span>
                    )}
                  </div>
                  {task.source === 'prompt' && (
                    <Button
                      size="sm"
                      variant="outline"
                      type="button"
                      className={styles.compactBtn}
                      aria-busy={queue.skipping === task.id}
                      disabled={writing}
                      onClick={() => void queue.skip(task.id)}
                    >
                      {queue.skipping === task.id
                        ? '正在恢复队列…'
                        : '跳过并继续'}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}

          {normalRowCount > 1 && (
            <Button
              size="md"
              variant="ghost"
              type="button"
              className={styles.header}
              aria-controls={listId}
              aria-expanded={expanded}
              disabled={interactionActive}
              onClick={() => setCollapsed((value) => !value)}
            >
              <span className={styles.lead} aria-hidden="true">
                <IconQueueOutlineRegular size={14} />
              </span>
              <span className={styles.count}>{normalRowCount} 条排队消息</span>
              {!listVisible && pendingQueue.length > 0 && (
                <span className={styles.status} role="status">
                  发送中…
                </span>
              )}
              <span className={styles.chevron} aria-hidden="true">
                {expanded ? (
                  <IconChevronDownOutlineRegular size={14} />
                ) : (
                  <IconChevronUpOutlineRegular size={14} />
                )}
              </span>
            </Button>
          )}

          {normalRowCount > 0 && (
            <ul id={listId} className={styles.list} hidden={!listVisible}>
              {listVisible &&
                queuedTasks.map((task) => {
                  const isSchedule = task.source === 'schedule';
                  const isSteeringRow =
                    task.steering === true || queue.steering === task.id;
                  const isEditing = activeEdit?.id === task.id;
                  const editableText =
                    task.source === 'prompt' && !isSteeringRow
                      ? task.editableText
                      : undefined;
                  const previewText = isSchedule
                    ? '自动化任务排队中'
                    : (task.previewText ?? task.editableText ?? '');
                  const localSubmission = task.requestId
                    ? pendingByRequestId.get(task.requestId)
                    : undefined;
                  const canSteerRow =
                    !isSchedule &&
                    !isSteeringRow &&
                    canSteer &&
                    running &&
                    queueMutable;

                  return (
                    <li key={task.id} className={styles.row}>
                      {normalRowCount === 1 && (
                        <span className={styles.lead} aria-hidden="true">
                          {isSchedule ? (
                            <IconClockOutlineRegular size={14} />
                          ) : (
                            <IconQueueOutlineRegular size={14} />
                          )}
                        </span>
                      )}

                      {isEditing ? (
                        <InlineEditor
                          className={styles.editor}
                          value={activeEdit.text}
                          label="编辑排队消息"
                          onChange={(text) => {
                            if (!writing)
                              setEditing({ id: task.id, threadId, text });
                          }}
                          onSave={() => void saveEdit()}
                          onCancel={() => cancelEdit(task.id)}
                        />
                      ) : (
                        <>
                          {!isSchedule &&
                            task.attachments &&
                            task.attachments.length > 0 && (
                              <PersistedAttachmentList
                                attachments={task.attachments}
                                localSubmission={localSubmission}
                              />
                            )}
                          <span
                            className={styles.preview}
                            title={previewText || undefined}
                            role={isSchedule ? 'status' : undefined}
                          >
                            {isSchedule
                              ? previewText
                              : previewText
                                ? renderPreviewContent(previewText)
                                : null}
                          </span>
                        </>
                      )}

                      {isSteeringRow && (
                        <span className={styles.status} role="status">
                          插话中…
                        </span>
                      )}

                      {queueMutable && task.source !== 'delegation' && (
                        <div className={styles.actions}>
                          {isEditing ? (
                            <>
                              <Tooltip
                                portal
                                label="保存排队消息"
                                side="bottom"
                                delayMs={500}
                              >
                                <IconButton
                                  size="xs"
                                  variant="ghost"
                                  type="button"
                                  className={styles.action}
                                  aria-label="保存排队消息"
                                  aria-busy={queue.editing === task.id}
                                  disabled={
                                    writing ||
                                    activeEdit.text.trim().length === 0
                                  }
                                  onClick={() => void saveEdit()}
                                >
                                  <IconCheckOutlineRegular size={14} />
                                </IconButton>
                              </Tooltip>
                              <Tooltip
                                portal
                                label="取消编辑"
                                side="bottom"
                                delayMs={500}
                              >
                                <IconButton
                                  size="xs"
                                  variant="ghost"
                                  type="button"
                                  className={styles.action}
                                  aria-label="取消编辑"
                                  disabled={writing}
                                  onClick={() => cancelEdit(task.id)}
                                >
                                  <IconCloseOutlineRegular size={14} />
                                </IconButton>
                              </Tooltip>
                            </>
                          ) : isSchedule ? (
                            <Tooltip
                              portal
                              label="删除排队消息"
                              side="bottom"
                              delayMs={500}
                            >
                              <IconButton
                                size="xs"
                                variant="ghost"
                                type="button"
                                className={styles.action}
                                aria-label="删除排队消息"
                                aria-busy={queue.cancelling === task.id}
                                disabled={writing}
                                onClick={() => void queue.cancel(task.id)}
                              >
                                <IconTrashOutlineRegular size={14} />
                              </IconButton>
                            </Tooltip>
                          ) : isSteeringRow ? (
                            <>
                              <IconButton
                                size="xs"
                                variant="ghost"
                                type="button"
                                className={styles.action}
                                aria-label="编辑排队消息"
                                title="插话中…"
                                disabled
                              >
                                <IconEditOutlineRegular size={14} />
                              </IconButton>
                              <IconButton
                                size="xs"
                                variant="ghost"
                                type="button"
                                className={styles.action}
                                aria-label="删除排队消息"
                                title="插话中…"
                                disabled
                              >
                                <IconTrashOutlineRegular size={14} />
                              </IconButton>
                              <IconButton
                                size="xs"
                                variant="ghost"
                                type="button"
                                className={styles.action}
                                aria-label="插话发送"
                                title="插话中…"
                                aria-busy={queue.steering === task.id}
                                disabled
                              >
                                <IconSendOutlineRegular size={14} />
                              </IconButton>
                            </>
                          ) : (
                            <>
                              <Tooltip
                                portal
                                label="编辑排队消息"
                                side="bottom"
                                delayMs={500}
                                disabled={editableText === undefined}
                              >
                                <IconButton
                                  ref={(node) => {
                                    if (node)
                                      editButtons.current.set(task.id, node);
                                    else editButtons.current.delete(task.id);
                                  }}
                                  size="xs"
                                  variant="ghost"
                                  type="button"
                                  className={styles.action}
                                  aria-label="编辑排队消息"
                                  title={
                                    editableText === undefined
                                      ? '包含附件的消息暂不支持编辑'
                                      : undefined
                                  }
                                  disabled={
                                    writing || editableText === undefined
                                  }
                                  onClick={() => {
                                    if (editableText !== undefined)
                                      beginEdit(task.id, editableText);
                                  }}
                                >
                                  <IconEditOutlineRegular size={14} />
                                </IconButton>
                              </Tooltip>
                              <Tooltip
                                portal
                                label="删除排队消息"
                                side="bottom"
                                delayMs={500}
                              >
                                <IconButton
                                  size="xs"
                                  variant="ghost"
                                  type="button"
                                  className={styles.action}
                                  aria-label="删除排队消息"
                                  aria-busy={queue.cancelling === task.id}
                                  disabled={writing}
                                  onClick={() => void queue.cancel(task.id)}
                                >
                                  <IconTrashOutlineRegular size={14} />
                                </IconButton>
                              </Tooltip>
                              <Tooltip
                                portal
                                label="插话发送"
                                side="bottom"
                                delayMs={500}
                                disabled={!canSteerRow}
                              >
                                <IconButton
                                  size="xs"
                                  variant="ghost"
                                  type="button"
                                  className={styles.action}
                                  aria-label="插话发送"
                                  title={
                                    !canSteerRow
                                      ? '仅运行中可插话发送'
                                      : undefined
                                  }
                                  disabled={writing || !canSteerRow}
                                  onClick={() => void queue.steer(task.id)}
                                >
                                  <IconSendOutlineRegular size={14} />
                                </IconButton>
                              </Tooltip>
                            </>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}

              {listVisible &&
                pendingQueue.map((submission) => (
                  <li
                    key={submission.requestId}
                    className={`${styles.row} ${styles.pendingRow}`}
                    data-submission-echo=""
                  >
                    {normalRowCount === 1 && (
                      <span className={styles.lead} aria-hidden="true">
                        <IconQueueOutlineRegular size={14} />
                      </span>
                    )}
                    <PendingAttachmentList
                      attachments={submission.attachments}
                    />
                    <span
                      className={styles.preview}
                      title={submission.text || undefined}
                    >
                      {submission.text
                        ? renderPreviewContent(submission.text)
                        : null}
                    </span>
                    <span className={styles.status} role="status">
                      发送中…
                    </span>
                    {queueMutable && (
                      <div className={styles.actions}>
                        <IconButton
                          size="xs"
                          variant="ghost"
                          type="button"
                          className={styles.action}
                          aria-label="编辑排队消息"
                          title="发送中…"
                          disabled
                        >
                          <IconEditOutlineRegular size={14} />
                        </IconButton>
                        <IconButton
                          size="xs"
                          variant="ghost"
                          type="button"
                          className={styles.action}
                          aria-label="删除排队消息"
                          title="发送中…"
                          disabled
                        >
                          <IconTrashOutlineRegular size={14} />
                        </IconButton>
                        <IconButton
                          size="xs"
                          variant="ghost"
                          type="button"
                          className={styles.action}
                          aria-label="插话发送"
                          title="发送中…"
                          disabled
                        >
                          <IconSendOutlineRegular size={14} />
                        </IconButton>
                      </div>
                    )}
                  </li>
                ))}
            </ul>
          )}

          {queue.view?.nextCursor && (
            <div className={styles.more}>
              <span className={styles.moreHint}>还有更多排队任务</span>
              <Button
                size="sm"
                variant="outline"
                type="button"
                className={styles.compactBtn}
                disabled={queue.loadingMore || writing}
                onClick={() => void queue.loadMore()}
              >
                {queue.loadingMore ? '正在加载…' : '加载更多任务'}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
