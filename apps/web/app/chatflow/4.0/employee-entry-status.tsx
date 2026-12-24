'use client';

import { useLayoutEffect, useRef, type ReactNode, type Ref } from 'react';
import { Button } from '@allrice/ui/workbench';
import {
  EntryActionIcon,
  EntryIllustration,
  type EntryScene,
} from './employee-entry-illustrations';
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

const entryPath = '/';
const signInPath = '/login?next=%2F';
const navigation = {
  'sign-in': { href: signInPath, label: '重新登录', icon: 'login' },
  'switch-account': { href: signInPath, label: '切换账号', icon: 'swap' },
  workbench: { href: entryPath, label: '打开工作台', icon: 'arrow' },
} as const;
const defaultRetryAction = { label: '重试', icon: 'retry' } as const;

type Presentation = {
  scene: EntryScene;
  title: string;
  description: string;
  moving?: boolean;
  cancellable?: boolean;
  alert?: boolean;
  retryAction?: { label: string; icon?: 'retry' };
  link?: keyof typeof navigation;
};

const workspaceStarting = {
  scene: 'workspace-start',
  title: '正在启动工作空间',
  description: '准备好后会自动继续',
  moving: true,
} as const;

const workbenchLoading = {
  scene: 'workbench-load',
  title: '正在加载工作台',
  description: '准备好后会自动打开',
  moving: true,
  cancellable: true,
} as const;

const workbenchFailed = {
  scene: 'workbench-failed',
  title: '暂时打不开工作台',
  description: '如果一直打不开，请关闭当前页面再次进入',
  alert: true,
  retryAction: defaultRetryAction,
} as const;

const accessDenied = {
  scene: 'access-denied',
  title: '当前账号无法访问工作台',
  description: '请确认工作区权限，或切换其他账号登录',
  alert: true,
  link: 'switch-account',
} as const;

// The ready result hands off to the workbench and does not render an entry card.
const presentations: Record<
  Exclude<EmployeeEntryStatus, 'ready'>,
  Presentation
> = {
  warming: workbenchLoading,
  'account-preparing': workspaceStarting,
  'first-employee-creating': {
    scene: 'employee-create',
    title: '正在创建 AI 员工',
    description: '正在为你和小 A 准备专属工作台',
    moving: true,
  },
  'first-employee-failed': {
    scene: 'employee-create-failed',
    title: '暂时无法创建员工',
    description: '请重试，继续完成首次设置',
    alert: true,
    retryAction: defaultRetryAction,
  },
  accepted: { ...workspaceStarting, cancellable: true },
  starting: { ...workspaceStarting, cancellable: true },
  restarting: {
    scene: 'reconnect',
    title: '正在重新连接',
    description: '连接恢复后会自动继续',
    moving: true,
    cancellable: true,
  },
  'waiting-for-capacity': {
    scene: 'workspace-start',
    title: '正在等待工作台名额',
    description: '有空位会自动继续，也可以取消等待。',
    moving: true,
    cancellable: true,
  },
  'restart-confirmation': {
    scene: 'reconnect',
    title: '版本已更新',
    description: '打开员工工作台需要先重启员工。',
    retryAction: { label: '打开员工' },
  },
  opening: workbenchLoading,
  cancelled: {
    scene: 'reconnect',
    title: '已取消等待',
    description: '可以继续打开工作台。',
    retryAction: { label: '继续' },
  },
  failed: workbenchFailed,
  'asset-timeout': workbenchFailed,
  'selection-unavailable': {
    scene: 'conversation-unavailable',
    title: '暂时打不开这条对话',
    description: '你可以先进入工作台，打开其他对话',
    alert: true,
    link: 'workbench',
  },
  'sign-in': {
    scene: 'sign-in',
    title: '登录状态已失效',
    description: '请重新登录以继续打开工作台',
    alert: true,
    link: 'sign-in',
  },
  forbidden: accessDenied,
  denied: accessDenied,
  closing: {
    scene: 'reconnect',
    title: '正在结束上一次连接',
    description: '旧连接结束后可以继续。',
    moving: true,
  },
  unknown: {
    scene: 'reconnect',
    title: '暂时无法打开工作台',
    description: '无法确认旧连接已关闭。',
    alert: true,
  },
};

function StatusSurface({
  status,
  presentation,
  descriptionPrefix,
  embedded,
  children,
}: {
  status: Exclude<EmployeeEntryStatus, 'ready'> | 'no-employees';
  presentation: Presentation;
  descriptionPrefix?: string;
  embedded?: boolean;
  children?: ReactNode;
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

  return (
    <div
      ref={surface}
      className={styles.status}
      data-employee-entry-status={status}
      data-entry-embedded={embedded || undefined}
    >
      <section className={styles.panel}>
        <div role={presentation.alert ? 'alert' : 'status'} aria-atomic="true">
          <EntryIllustration
            scene={presentation.scene}
            moving={presentation.moving ?? false}
          />
          <div className={styles.copy}>
            <h1>{presentation.title}</h1>
            <p>
              {descriptionPrefix}
              {presentation.description}
            </p>
          </div>
        </div>
        <div className={styles.actions}>{children}</div>
      </section>
    </div>
  );
}

export function EntryStatus({
  status,
  activeLimit,
  settled,
  embedded,
  stop,
  retry,
  logout,
}: {
  status: Exclude<EmployeeEntryStatus, 'ready'>;
  activeLimit?: number;
  settled: boolean;
  embedded?: boolean;
  stop?(): void;
  retry?(): void;
  logout?: { pending: boolean; failed: boolean; run(): Promise<void> };
}) {
  const presentation = presentations[status];
  const { retryAction } = presentation;
  const link = presentation.link && navigation[presentation.link];
  return (
    <StatusSurface
      status={status}
      presentation={presentation}
      embedded={embedded}
      descriptionPrefix={
        status === 'waiting-for-capacity' && activeLimit !== undefined
          ? `当前工作台的 ${activeLimit} 个运行名额已占用。`
          : undefined
      }
    >
      {presentation.cancellable && stop && (
        <Button variant="outline" className={styles.action} onClick={stop}>
          取消等待
        </Button>
      )}
      {retryAction && (
        <Button
          className={styles.action}
          disabled={!settled || logout?.pending}
          onClick={retry ?? (() => window.location.assign(entryPath))}
          startIcon={
            retryAction.icon && <EntryActionIcon name={retryAction.icon} />
          }
        >
          {retryAction.label}
        </Button>
      )}
      {logout && (
        <Button
          variant="outline"
          className={styles.action}
          disabled={logout.pending}
          onClick={() => void logout.run()}
        >
          {logout.pending ? '正在退出…' : '退出登录'}
        </Button>
      )}
      {logout?.failed && <p role="alert">退出登录失败，请重试。</p>}
      {status === 'unknown' && (
        <Button
          variant="outline"
          className={styles.action}
          onClick={() => window.location.reload()}
        >
          刷新页面
        </Button>
      )}
      {link && settled && (
        <Button
          className={styles.action}
          render={<a href={link.href} />}
          nativeButton={false}
          role="link"
          startIcon={
            link.icon !== 'arrow' ? (
              <EntryActionIcon name={link.icon} />
            ) : undefined
          }
          endIcon={
            link.icon === 'arrow' ? <EntryActionIcon name="arrow" /> : undefined
          }
        >
          {link.label}
        </Button>
      )}
    </StatusSurface>
  );
}

const noEmployees = {
  scene: 'no-employees',
  title: '还没有 AI 员工',
  description: '创建一位 AI 员工，就可以开始对话',
} as const;

export function EmptyEmployeeEntry({
  createButton,
  onCreate,
}: {
  createButton: Ref<HTMLButtonElement>;
  onCreate(): void;
}) {
  return (
    <StatusSurface status="no-employees" presentation={noEmployees}>
      <Button
        ref={createButton}
        className={styles.action}
        startIcon={<EntryActionIcon name="plus" />}
        onClick={onCreate}
      >
        创建 AI 员工
      </Button>
    </StatusSurface>
  );
}

export function EmployeeAccountUnavailable({
  status,
}: {
  status: 'selection-unavailable' | 'denied';
}) {
  return <EntryStatus status={status} settled />;
}
