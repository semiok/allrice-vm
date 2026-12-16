'use client';

import { useLayoutEffect, useRef } from 'react';
import { StatusNotice, Button } from '@allrice/ui/workbench';
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives';
import { accountEntryWaitingCss } from '../../../lib/d-entry/account-entry-waiting-style';
import { accountPreparingText } from '../../../lib/d-entry/account-workbench-timing';
import styles from './employee-entry-status.module.css';

export type EmployeeEntryStatus =
  | 'warming'
  | 'account-preparing'
  | 'first-employee-creating'
  | 'first-employee-failed'
  | 'accepted'
  | 'starting'
  | 'restarting'
  | 'waiting-for-capacity'
  | 'restart-confirmation'
  | 'opening'
  | 'ready'
  | 'cancelled'
  | 'failed'
  | 'asset-timeout'
  | 'selection-unavailable'
  | 'sign-in'
  | 'forbidden'
  | 'denied'
  | 'closing'
  | 'unknown';

const messages = {
  warming: ['正在打开对话', '马上就好。'],
  'account-preparing': accountPreparingText,
  'first-employee-creating': [
    'AI 员工创建中',
    '正在创建第一段对话，完成后会自动打开。',
  ],
  'first-employee-failed': ['暂时无法创建小 A', '点重试，继续完成首次设置。'],
  accepted: ['正在准备你的工作台', '准备好会自动打开对话。'],
  starting: ['正在启动工作台', '第一次启动需要一两分钟，留在这页就行。'],
  'waiting-for-capacity': [
    '正在等待工作台名额',
    '有空位会自动继续，也可以取消等待。',
  ],
  restarting: ['版本已更新，正在重新启动员工', '重启后会继续打开工作台。'],
  'restart-confirmation': ['版本已更新', '打开员工工作台需要先重启员工。'],
  opening: ['工作台已就绪', '正在打开对话。'],
  failed: ['暂时打不开工作台', '可以点重试，或者返回员工页。'],
  'asset-timeout': [
    '工作台资源下载超时',
    '自动重试后仍未下载完成，可以点重试。',
  ],
  cancelled: ['已取消等待', '可以继续打开工作台。'],
  'selection-unavailable': ['暂时打不开这条对话', '可以返回员工页重选。'],
  'sign-in': ['请重新登录', '登录后再打开工作台。'],
  forbidden: ['当前请求未获授权', '请确认登录账号和工作区权限。'],
  denied: ['当前账号无法打开这个工作台', '请确认登录账号和工作区权限。'],
  closing: ['正在结束上一次连接', '旧连接结束后可以继续。'],
  unknown: ['暂时无法打开工作台', '无法确认旧连接已关闭。'],
} as const;

export function EntryStatus({
  status,
  activeLimit,
  settled,
  stop,
  retry,
}: {
  status: Exclude<EmployeeEntryStatus, 'ready'>;
  activeLimit?: number;
  settled: boolean;
  stop?(): void;
  retry(): void;
}) {
  const surface = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = surface.current;
    const dialog = node
      ?.closest('[data-employee-transition]')
      ?.closest<HTMLElement>('[role="dialog"]');
    if (node && dialog && !dialog.contains(node.ownerDocument.activeElement))
      dialog.focus({ preventScroll: true });
  }, [status]);
  const [title, description] = messages[status];
  const starting = [
    'warming',
    'accepted',
    'starting',
    'waiting-for-capacity',
    'restarting',
    'opening',
  ].includes(status);
  const failedOpening = status === 'failed' || status === 'asset-timeout';
  const failedCreation = status === 'first-employee-failed';
  const setup =
    status === 'account-preparing' ||
    status === 'first-employee-creating' ||
    failedCreation;
  const setupWaiting = setup && !failedCreation;
  const resumable =
    status === 'cancelled' ||
    status === 'restart-confirmation' ||
    failedOpening ||
    failedCreation;
  const canReturn =
    status === 'failed' ||
    status === 'selection-unavailable' ||
    status === 'denied';
  const attention =
    failedOpening ||
    failedCreation ||
    [
      'selection-unavailable',
      'sign-in',
      'forbidden',
      'denied',
      'unknown',
    ].includes(status);
  return (
    <div
      className={
        setup ? `${styles.status} ${styles.setupStatus}` : styles.status
      }
      ref={surface}
      data-allrice-account-wait-surface={setupWaiting || undefined}
    >
      {setupWaiting && <style>{accountEntryWaitingCss}</style>}
      <section>
        <div
          role={attention ? 'alert' : 'status'}
          aria-atomic="true"
          data-allrice-account-wait={setupWaiting || undefined}
        >
          {starting && <StateDot state="ongoing" size={28} />}
          {setupWaiting && (
            <div data-allrice-account-wait-indicator>
              <StateDot state="ongoing" size={28} />
            </div>
          )}
          <h1>{title}</h1>
          <p>
            {status === 'waiting-for-capacity' &&
              activeLimit !== undefined &&
              `当前工作台的 ${activeLimit} 个运行名额已占用。`}
            {description}
          </p>
          {failedOpening && (
            <p>如果一直打不开，请关闭浏览器扩展或者用无痕窗口再试</p>
          )}
        </div>
        {starting && stop && (
          <Button variant="outline" className={styles.action} onClick={stop}>
            取消等待
          </Button>
        )}
        {resumable && (
          <Button className={styles.action} disabled={!settled} onClick={retry}>
            {status === 'restart-confirmation'
              ? '打开员工'
              : status === 'cancelled'
                ? '继续'
                : '重试'}
          </Button>
        )}
        {status === 'unknown' && (
          <Button
            variant="outline"
            className={styles.action}
            onClick={() => location.reload()}
          >
            刷新页面
          </Button>
        )}
        {canReturn && settled && <a href="/chatflow/4.0">返回员工页</a>}
        {status === 'sign-in' && settled && (
          <a href="/login?next=%2Fchatflow%2F4.0">重新登录</a>
        )}
      </section>
    </div>
  );
}

export function EmployeeAccountUnavailable({
  status,
  retryTo,
}: {
  status: 'failed' | 'selection-unavailable' | 'denied';
  retryTo?: string;
}) {
  return (
    <EntryStatus
      status={status}
      settled
      retry={() => (retryTo ? location.assign(retryTo) : location.reload())}
    />
  );
}

export function EmployeeFirstConversationPrompt({
  creating,
  failed,
  onCreate,
}: {
  creating: boolean;
  failed: boolean;
  onCreate(): void;
}) {
  return (
    <main className={styles.status}>
      <section>
        <h1>开始与员工对话</h1>
        <Button
          variant="default"
          type="button"
          className={styles.action}
          disabled={creating}
          onClick={onCreate}
        >
          {creating ? '正在创建会话' : '新建会话'}
        </Button>
        {failed && (
          <StatusNotice tone="danger">暂时无法创建会话，请重试。</StatusNotice>
        )}
      </section>
    </main>
  );
}
