'use client';

import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import type { useNativeTaskQueue } from '../../../lib/d-entry/use-native-task-queue';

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
  if (!tasks?.length && !queue.error && !queue.view?.nextCursor) return null;
  return (
    <div aria-label="任务队列">
      {queue.error && <div role="alert">{queue.error}</div>}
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
