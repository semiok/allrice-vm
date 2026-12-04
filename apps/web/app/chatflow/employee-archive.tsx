'use client';

import { useEffect, useId, useRef, useState } from 'react';
import {
  Button,
  IconArchiveOutlineRegular,
  IconCloseOutlineRegular,
  Modal,
  SegmentedControl,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type {
  EmployeeDetailsProfile,
  EmployeeInstance,
} from '@allrice/contracts';
import type { Session, SessionActivity, Workspace } from './chatflow-types';
import { EmployeeSidebarView } from './employee-sidebar-view';
import { EmployeeSidebar } from './employee-sidebar';
import { employeeAccentStyle } from './employee-navigation';
import {
  employeeChoiceId,
  employeeChoiceProfile,
  employeeChoices,
  sessionEmployeeKey,
} from './employee-instances';
import type { useEmployeeArchive } from './use-employee-archive';
import { useSessionArchive } from './use-session-archive';
import css from './employee-archive.module.css';

type Archive = ReturnType<typeof useEmployeeArchive>;

function MutationFeedback({
  archive,
  instanceId,
}: {
  archive: Archive;
  instanceId?: string;
}) {
  const mutation = archive.mutation;
  if (!mutation || (instanceId && mutation.instanceId !== instanceId))
    return null;
  if (mutation.busy)
    return (
      <p className={css.loading} role="status" aria-busy="true">
        {mutation.operation === 'archive' ? '正在归档…' : '正在恢复…'}
      </p>
    );
  // The unconfirmed-result sentence remains a design gate. An unknown write
  // is retryable with its original requestId, never labelled failed/succeeded.
  return mutation.error ? (
    <p className={css.error} role="alert">
      {mutation.error}
    </p>
  ) : null;
}

export function EmployeeArchiveConfirmation({
  archive,
  target,
  onCancel,
  onArchived,
}: {
  archive: Archive;
  target: EmployeeDetailsProfile;
  onCancel: () => void;
  onArchived: () => void;
}) {
  const mutation =
    archive.mutation?.instanceId === target.instanceId
      ? archive.mutation
      : undefined;
  const currentTarget = mutation?.target ?? target;
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const busy = Boolean(mutation?.busy);
  const close = () => {
    if (!busy) onCancel();
  };
  const submit = async () => {
    if (await archive.archive(currentTarget)) onArchived();
  };
  return (
    <Modal
      open={mounted}
      headless
      title={`归档“${currentTarget.name}”？`}
      onClose={close}
      className={`${css.panel} ${css.confirmation}`}
    >
      <header className={css.header}>
        <h2>归档“{currentTarget.name}”？</h2>
      </header>
      <div className={css.body}>
        <p className={css.description}>
          它的对话还能看，但不能继续。随时可以恢复。
        </p>
        <MutationFeedback archive={archive} instanceId={target.instanceId} />
      </div>
      <footer className={css.footer}>
        <Button
          variant="outline"
          disabled={busy}
          onClick={close}
          data-modal-autofocus
        >
          取消
        </Button>
        <Button
          variant="primary"
          disabled={busy || currentTarget.canArchive !== true}
          onClick={() => void submit()}
        >
          {busy
            ? '归档中'
            : mutation?.error || mutation?.uncertain
              ? '重试'
              : '归档'}
        </Button>
      </footer>
    </Modal>
  );
}

export function EmployeeArchiveDialog({
  archive,
  headers,
  onSessionUpdated,
  onSessionActivities,
  workspace,
  activeId,
  onSelectSession,
  onPrepareSession,
  onClose,
  entry,
  lifetime,
  onAuthenticationRequired,
}: {
  archive: Archive;
  headers: Record<string, string>;
  onSessionUpdated: (session: Session) => void;
  onSessionActivities: (sessions: SessionActivity[], scope: string) => void;
  workspace: Workspace;
  activeId: string | null;
  onSelectSession: (id: string) => void;
  onPrepareSession: (id: string) => void;
  onClose: () => void;
  entry?: '4.0';
  lifetime?: AbortSignal;
  onAuthenticationRequired?: () => void;
}) {
  const listRoot = useRef<HTMLDivElement>(null);
  const sessionArchive = useSessionArchive({
    listRoot,
    workspace,
    headers,
    onUpdated: onSessionUpdated,
    onActivities: onSessionActivities,
    selectedSession: workspace.sessions.find(
      (session) => session.id === activeId,
    ),
    initialFilter: 'only',
    includeArchivedEmployeeHistory: true,
    entry,
    lifetime,
    onAuthenticationRequired,
  });
  const Sidebar = entry ? EmployeeSidebarView : EmployeeSidebar;
  const [tab, setTab] = useState<'employees' | 'conversations'>('employees');
  const [employeeId, setEmployeeId] = useState<string>();
  const tabsId = useId();
  const archived = archive.restorableInstances;
  const busy = Boolean(archive.mutation?.busy);
  const close = () => {
    if (!busy) onClose();
  };
  const showTab = (next: typeof tab) => {
    setTab(next);
    setEmployeeId(undefined);
    sessionArchive.setFilter('only');
  };
  useEffect(() => {
    if (
      employeeId &&
      !sessionArchive.loading &&
      !sessionArchive.employeePages?.[employeeId]
    )
      sessionArchive.loadPreview(employeeId);
  }, [employeeId, sessionArchive]);
  const sessions: Session[] = employeeId
    ? sessionArchive.sessions.filter(
        (session) => sessionEmployeeKey(session) === employeeId,
      )
    : sessionArchive.sessions;
  const archiveOnly = sessionArchive.filter === 'only';
  const conversationGroups = new Set(
    [...sessions, ...(sessionArchive.employeeGroups ?? [])].map(
      sessionEmployeeKey,
    ),
  );
  const excludedEmployeeInstanceIds = archiveOnly
    ? new Set(
        employeeChoices(workspace)
          .map(employeeChoiceId)
          .filter((id) => !conversationGroups.has(id)),
      )
    : undefined;
  return (
    <>
      <Modal
        open
        headless
        title="已归档"
        onClose={close}
        className={`${css.panel} ${css.rootPanel}`}
      >
        <header className={css.header}>
          <h2>已归档</h2>
          <Button
            variant="ghost"
            size="sm"
            className={css.close}
            type="button"
            aria-label="关闭归档"
            disabled={busy}
            onClick={close}
          >
            <IconCloseOutlineRegular size={14} />
          </Button>
        </header>
        <div className={css.body} ref={listRoot}>
          <SegmentedControl
            id={tabsId}
            value={tab}
            options={[
              { value: 'conversations', label: '对话' },
              { value: 'employees', label: '员工' },
            ]}
            onChange={showTab}
            label="归档内容"
            className={css.tabs}
          />
          <div
            role="tabpanel"
            id={`${tabsId}-${tab === 'employees' ? 'conversations' : 'employees'}-panel`}
            hidden
          />
          <div
            role="tabpanel"
            id={`${tabsId}-${tab}-panel`}
            aria-labelledby={`${tabsId}-${tab}`}
          >
            {tab === 'employees' ? (
              archive.loading ? (
                <p className={css.loading} role="status" aria-busy="true">
                  正在读取…
                </p>
              ) : archive.error ? (
                <>
                  <p className={css.error} role="alert">
                    {archive.error}
                  </p>
                  <div className={css.actions}>
                    <Button variant="primary" onClick={archive.reload}>
                      重试
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  {archived.length ? (
                    <div className={css.employees}>
                      {archived.map((instance) => {
                        // History contains raw overrides. Reuse the normal
                        // assignment/profile projection with this real instance,
                        // including the general/custom override rules.
                        const profile = employeeChoiceProfile(
                          {
                            ...workspace,
                            employees: workspace.employees.map((employee) =>
                              employee.id === instance.assignmentId
                                ? { ...employee, instances: [instance] }
                                : employee,
                            ),
                          },
                          instance.id,
                        );
                        const name =
                          profile?.name ??
                          (instance.kind === 'custom'
                            ? instance.profile.name
                            : undefined) ??
                          workspace.sessions.find(
                            (session) =>
                              sessionEmployeeKey(session) === instance.id,
                          )?.employeeName ??
                          'AI 员工';
                        const appearance =
                          profile?.appearance ??
                          (instance.kind === 'custom'
                            ? instance.profile.appearance
                            : undefined);
                        return (
                          <article className={css.employee} key={instance.id}>
                            <span
                              className={css.avatar}
                              aria-hidden="true"
                              style={employeeAccentStyle(
                                name,
                                appearance?.accentColor,
                              )}
                            >
                              {Array.from(name)[0] || '员'}
                            </span>
                            <h3 className={css.identity}>{name}</h3>
                            <div className={css.employeeActions}>
                              <Button
                                variant="ghost"
                                size="sm"
                                disabled={busy}
                                onClick={() => {
                                  setEmployeeId(instance.id);
                                  setTab('conversations');
                                  sessionArchive.setFilter('show');
                                }}
                              >
                                查看对话
                              </Button>
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={busy}
                                onClick={() => void archive.restore(instance)}
                              >
                                恢复员工
                              </Button>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  ) : (
                    <div className={css.empty}>
                      <IconArchiveOutlineRegular size={28} />
                      <p>当前没有可恢复的已归档员工</p>
                    </div>
                  )}
                  {archived.length > 0 && (
                    <p className={css.retention}>
                      归档后保留记忆、技能和工作场景。
                    </p>
                  )}
                  <MutationFeedback archive={archive} />
                </>
              )
            ) : (
              <>
                {sessionArchive.error || sessionArchive.loadError ? (
                  <div className={css.error} role="alert">
                    <p>{sessionArchive.error || sessionArchive.loadError}</p>
                    <Button
                      variant="outline"
                      onClick={sessionArchive.reload}
                      disabled={sessionArchive.loading}
                      aria-label="重新加载会话列表"
                    >
                      {sessionArchive.loading ? '更新中' : '重试'}
                    </Button>
                  </div>
                ) : null}
                {sessionArchive.loading && !sessions.length ? (
                  <p className={css.loading} role="status">
                    正在读取…
                  </p>
                ) : conversationGroups.size || employeeId ? (
                  <div
                    className={css.conversations}
                    data-archived-only={archiveOnly || undefined}
                  >
                    <Sidebar
                      workspace={workspace}
                      sessions={sessions}
                      archive={
                        archiveOnly
                          ? { ...sessionArchive, filter: 'show' }
                          : sessionArchive
                      }
                      activeId={activeId}
                      collapsed={false}
                      onlyEmployeeInstanceId={employeeId}
                      excludedEmployeeInstanceIds={excludedEmployeeInstanceIds}
                      onSelectSession={onSelectSession}
                      onPrepareSession={onPrepareSession}
                    />
                  </div>
                ) : sessionArchive.error || sessionArchive.loadError ? null : (
                  <div className={css.empty}>
                    <IconArchiveOutlineRegular size={28} />
                    <p>暂无已归档会话</p>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </Modal>
      {sessionArchive.overlays}
    </>
  );
}

export function EmployeeArchiveReadOnly({
  archive,
  instance,
}: {
  archive: Archive;
  instance: EmployeeInstance;
}) {
  return (
    <div className={css.readOnly} role="status">
      <span>AI 员工已归档，可以查看历史；恢复后才能继续工作。</span>
      {archive.restorableInstances.some(({ id }) => id === instance.id) && (
        <Button
          variant="outline"
          disabled={Boolean(archive.mutation?.busy)}
          onClick={() => void archive.restore(instance)}
        >
          恢复员工
        </Button>
      )}
      <MutationFeedback archive={archive} instanceId={instance.id} />
    </div>
  );
}
