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
  if (
    !tasks?.length &&
    !queue.error &&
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
            disabled={queue.cancelling !== null}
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
      {tasks?.length ? (
        <ul>
          {tasks.map((task) => (
            <li key={task.id}>
              {task.state === 'uncertain' ? (
                <span role="status">等待核对执行结果</span>
              ) : (
                <>
                  <span role="status">
                    {task.source === 'schedule' ? '自动化任务排队中' : '排队中'}
                  </span>{' '}
                  <Button
                    size="sm"
                    variant="outline"
                    type="button"
                    disabled={queue.cancelling !== null}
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
          disabled={queue.loadingMore || queue.cancelling !== null}
          onClick={() => void queue.loadMore()}
        >
          加载更多任务
        </Button>
      )}
    </div>
  );
}
