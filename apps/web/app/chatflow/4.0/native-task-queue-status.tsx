'use client';

import { Button as WorkbenchButton, StatusNotice } from '@allrice/ui/workbench';
import {
  Button,
  IconClockOutlineRegular,
  InlineEditor,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { useEffect, useRef, useState } from 'react';
import type { useNativeTaskQueue } from '../../../lib/d-entry/use-native-task-queue';
import styles from './native-task-queue-status.module.css';

export function NativeTaskQueueStatus({
  queue,
  threadId,
}: {
  queue: ReturnType<typeof useNativeTaskQueue>;
  threadId: string;
}) {
  const tasks = queue.view?.tasks.filter(
    (task) =>
      task.threadId === threadId &&
      (task.state === 'queued' || task.state === 'uncertain'),
  );
  const [editing, setEditing] = useState<{
    id: string;
    threadId: string;
    text: string;
  } | null>(null);
  const editButtons = useRef(new Map<string, HTMLButtonElement>());
  const restoreFocusId = useRef<string | null>(null);
  const activeEdit =
    editing &&
    editing.threadId === threadId &&
    tasks?.some(
      (task) =>
        task.id === editing.id &&
        task.state === 'queued' &&
        task.source === 'prompt' &&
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
    if (activeEdit || !restoreFocusId.current) return;
    const target = editButtons.current.get(restoreFocusId.current);
    restoreFocusId.current = null;
    target?.focus();
  }, [activeEdit, tasks]);

  const writing =
    queue.cancelling !== null ||
    queue.editing !== null ||
    queue.skipping !== null;
  if (
    !tasks?.length &&
    !queue.error &&
    !queue.notice &&
    !queue.readFailed &&
    !queue.view?.nextCursor
  )
    return null;

  function beginEdit(id: string, text: string) {
    if (writing) return;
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

  return (
    <div className={styles.root} role="group" aria-label="任务队列">
      {queue.readFailed && (
        <StatusNotice className={styles.notice} tone="neutral">
          <IconClockOutlineRegular size={14} aria-hidden="true" />
          <span>
            {queue.retrying ? '正在读取任务队列…' : '任务队列读取失败'}
          </span>
          <WorkbenchButton
            variant="ghost"
            loading={queue.retrying}
            disabled={writing}
            onClick={() => void queue.retryRead()}
          >
            重试
          </WorkbenchButton>
        </StatusNotice>
      )}
      {queue.error && (
        <StatusNotice className={styles.notice} tone="danger">
          <IconClockOutlineRegular size={14} aria-hidden="true" />
          <span>{queue.error.message}</span>
        </StatusNotice>
      )}
      {queue.notice && (
        <StatusNotice className={styles.notice}>{queue.notice}</StatusNotice>
      )}
      {tasks?.length ? (
        <ul className={styles.list}>
          {tasks.map((task) => {
            const isEditing = activeEdit?.id === task.id;
            const editableText =
              task.source === 'prompt' ? task.editableText : undefined;
            return (
              <li key={task.id} className={styles.item}>
                {task.state === 'uncertain' ? (
                  <>
                    <div className={styles.row}>
                      <span role="status">执行结果未确认</span>
                      {task.source === 'prompt' && (
                        <Button
                          size="sm"
                          variant="outline"
                          type="button"
                          className={styles.action}
                          aria-busy={queue.skipping === task.id}
                          disabled={writing}
                          onClick={() => void queue.skip(task.id)}
                        >
                          {queue.skipping === task.id
                            ? '正在恢复队列…'
                            : '跳过并继续'}
                        </Button>
                      )}
                    </div>
                    {task.source === 'prompt' && (
                      <div className={styles.hint}>
                        保留这条任务的记录，继续处理后面的消息。
                      </div>
                    )}
                  </>
                ) : isEditing ? (
                  <div className={styles.editRow}>
                    <span className={styles.editStatus} role="status">
                      排队中
                    </span>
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
                    <div className={styles.actions}>
                      <Button
                        size="sm"
                        variant="primary"
                        type="button"
                        className={styles.action}
                        aria-busy={queue.editing === task.id}
                        disabled={
                          writing || activeEdit.text.trim().length === 0
                        }
                        onClick={() => void saveEdit()}
                      >
                        {queue.editing === task.id ? '正在保存…' : '保存'}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        type="button"
                        className={styles.action}
                        disabled={writing}
                        onClick={() => cancelEdit(task.id)}
                      >
                        取消编辑
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className={styles.row}>
                    <span role="status">
                      {task.source === 'schedule'
                        ? '自动化任务排队中'
                        : '排队中'}
                    </span>
                    {editableText !== undefined && (
                      <span className={styles.preview} title={editableText}>
                        {editableText}
                      </span>
                    )}
                    <div className={styles.actions}>
                      {editableText !== undefined && (
                        <Button
                          ref={(node) => {
                            if (node) editButtons.current.set(task.id, node);
                            else editButtons.current.delete(task.id);
                          }}
                          size="sm"
                          variant="outline"
                          type="button"
                          className={styles.action}
                          disabled={writing}
                          onClick={() => beginEdit(task.id, editableText)}
                        >
                          编辑
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="outline"
                        type="button"
                        className={styles.action}
                        disabled={writing}
                        onClick={() => void queue.cancel(task.id)}
                      >
                        {queue.cancelling === task.id ? '正在取消…' : '取消'}
                      </Button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {queue.view?.nextCursor && (
        <Button
          size="sm"
          variant="outline"
          type="button"
          className={styles.action}
          disabled={queue.loadingMore || writing}
          onClick={() => void queue.loadMore()}
        >
          加载更多任务
        </Button>
      )}
    </div>
  );
}
