'use client';

import { Button as WorkbenchButton, StatusNotice } from '@allrice/ui/workbench';
import {
  Button,
  IconClockOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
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
  const writing = queue.cancelling !== null || queue.skipping !== null;
  if (
    !tasks?.length &&
    !queue.error &&
    !queue.notice &&
    !queue.readFailed &&
    !queue.view?.nextCursor
  )
    return null;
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
        <ul
          style={{
            font: 'var(--ar-font-caption)',
            listStyle: 'none',
            padding: 0,
            margin: 0,
            display: 'grid',
            gap: 'var(--ar-space-1)',
          }}
        >
          {tasks.map((task) => (
            <li key={task.id}>
              {task.state === 'uncertain' ? (
                <>
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      gap: 'var(--ar-space-2)',
                    }}
                  >
                    <span role="status">执行结果未确认</span>
                    {task.source === 'prompt' && (
                      <Button
                        size="sm"
                        variant="outline"
                        type="button"
                        style={{ font: 'inherit' }}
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
                    <div style={{ color: 'var(--dsw-alias-label-secondary)' }}>
                      保留这条任务的记录，继续处理后面的消息。
                    </div>
                  )}
                </>
              ) : (
                <>
                  <span role="status">
                    {task.source === 'schedule' ? '自动化任务排队中' : '排队中'}
                  </span>{' '}
                  <Button
                    size="sm"
                    variant="outline"
                    type="button"
                    style={{ font: 'inherit' }}
                    disabled={writing}
                    onClick={() => void queue.cancel(task.id)}
                  >
                    {queue.cancelling === task.id ? '正在取消…' : '取消'}
                  </Button>
                </>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {queue.view?.nextCursor && (
        <Button
          size="sm"
          variant="outline"
          type="button"
          disabled={queue.loadingMore || writing}
          onClick={() => void queue.loadMore()}
        >
          加载更多任务
        </Button>
      )}
    </div>
  );
}
