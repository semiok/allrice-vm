'use client';

import { useRef, useState } from 'react';
import {
  StatusNotice,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  IconButton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@allrice/ui/workbench';
import {
  IconArchiveOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconCloseOutlineRegular,
  IconFlatListOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type {
  EmployeeDetailsProfile,
  EmployeeInstance,
} from '@allrice/contracts';
import type { Session, SessionActivity, Workspace } from './chatflow-types';
import type { EmployeeArchiveTab } from '../../../../packages/dsh-web-composition/src/employee-archive-settings-port';
import { EmployeeSidebarView } from './employee-sidebar-view';
import { EmployeeSidebar } from './employee-sidebar';
import { EmployeeAvatar } from './employee-avatar';
import {
  employeeChoiceId,
  employeeChoiceProfile,
  employeeChoices,
  sessionEmployeeKey,
} from './employee-instances';
import { useEmployeeArchive } from './use-employee-archive';
import { useSessionArchive } from './use-session-archive';
import { WorkbenchListLoading } from './workbench-list-loading';
import {
  useEmployeeDialogKeyboard,
  useEmployeeDialogLayer,
} from './employee-dialog-keyboard';
import css from './employee-archive.module.css';

type Archive = ReturnType<typeof useEmployeeArchive>;
const menuNavigationKeys = new Set(['ArrowUp', 'ArrowDown', 'Home', 'End']);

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
  const cancel = useRef<HTMLButtonElement>(null);
  const { ignoreEscape } = useEmployeeDialogKeyboard();
  const busy = Boolean(mutation?.busy);
  const close = () => {
    if (!busy) onCancel();
  };
  const popup = useEmployeeDialogLayer(close);
  const submit = async () => {
    if (await archive.archive(currentTarget)) onArchived();
  };
  return (
    <Dialog
      open
      disablePointerDismissal={busy}
      onOpenChange={(open, event) => {
        if (open) return;
        if (busy || ignoreEscape(event.reason, event.event)) event.cancel();
        else close();
      }}
    >
      <DialogContent
        ref={popup}
        aria-modal="true"
        size="confirm"
        initialFocus={cancel}
      >
        <DialogHeader
          close={
            <IconButton aria-label="关闭" disabled={busy} onClick={close}>
              <IconCloseOutlineRegular size={16} />
            </IconButton>
          }
        >
          <DialogTitle>归档“{currentTarget.name}”？</DialogTitle>
          <DialogDescription className={css.description}>
            它的对话还能看，但不能继续。随时可以恢复。
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <MutationFeedback archive={archive} instanceId={target.instanceId} />
        </DialogBody>
        <DialogFooter>
          <Button
            ref={cancel}
            variant="outline"
            disabled={busy}
            onClick={close}
          >
            取消
          </Button>
          <Button
            loading={busy}
            disabled={currentTarget.canArchive !== true}
            onClick={() => void submit()}
          >
            {busy
              ? '归档中'
              : mutation?.error || mutation?.uncertain
                ? '重试'
                : '归档'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function archivedEmployeePresentation(
  workspace: Workspace,
  archive: Archive,
  instance: EmployeeInstance,
) {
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
  const identity = archive.identities?.get(instance.id);
  const name =
    identity?.name ??
    profile?.name ??
    (instance.kind === 'custom' ? instance.profile.name : undefined) ??
    workspace.sessions.find(
      (session) => sessionEmployeeKey(session) === instance.id,
    )?.employeeName ??
    'AI 员工';
  const appearance =
    profile?.appearance ??
    (instance.kind === 'custom' ? instance.profile.appearance : undefined);
  return {
    name,
    accentColor: identity?.accentColor ?? appearance?.accentColor,
  };
}

const archiveDateFormat = new Intl.DateTimeFormat('zh-CN', {
  month: 'long',
  day: 'numeric',
});

function ArchiveDate({ value }: { value?: string | null }) {
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return <time dateTime={value}>{archiveDateFormat.format(date)}</time>;
}

export function EmployeeArchiveSettings({
  workspace,
  headers,
  lifetime,
  initialTab = 'conversations',
  isCurrentAccount,
  onAuthenticationRequired,
  acceptSessionChangeReply,
  onEmployeeChanged,
  onSessionUpdated,
  captureSessionChange,
}: {
  workspace: Workspace;
  headers: Record<string, string>;
  lifetime?: AbortSignal;
  initialTab?: EmployeeArchiveTab;
  isCurrentAccount(): boolean;
  onAuthenticationRequired?: () => void;
  acceptSessionChangeReply?: (reply: Response) => Response;
  onEmployeeChanged(instance: EmployeeInstance): void;
  onSessionUpdated(session: Session): void | Promise<void>;
  captureSessionChange?: Parameters<
    typeof useSessionArchive
  >[0]['captureSessionChange'];
}) {
  const [tab, setTab] = useState<EmployeeArchiveTab>(initialTab);
  const [employee, setEmployee] = useState<{ id: string; name: string }>();
  const [restoring, setRestoring] = useState<ReadonlySet<string>>(new Set());
  const archive = useEmployeeArchive({
    workspace,
    headers,
    lifetime,
    historyEnabled: tab === 'employees',
    isCurrentAccount,
    onAuthenticationRequired,
    acceptSessionChangeReply,
    onChanged: onEmployeeChanged,
  });
  const sessions = useSessionArchive({
    workspace,
    headers,
    lifetime,
    isCurrentAccount,
    entry: '4.0',
    onAuthenticationRequired,
    acceptSessionChangeReply,
    captureSessionChange,
    onUpdated: onSessionUpdated,
    onActivities: () => {},
    enabled: tab === 'conversations',
    initialFilter: 'only',
    includeArchivedEmployeeHistory: true,
    employeeInstanceId: employee?.id,
  });
  const changeTab = (next: EmployeeArchiveTab) => {
    setEmployee(undefined);
    sessions.setFilter('only');
    setTab(next);
  };
  const rows = employee
    ? sessions.sessions.filter((row) => sessionEmployeeKey(row) === employee.id)
    : sessions.sessions.filter((row) => row.archivedAt !== null);
  const writable = workspace.writable === true;

  async function restoreSession(id: string) {
    if (restoring.has(id)) return;
    setRestoring((current) => new Set(current).add(id));
    try {
      await sessions.restore(id);
    } finally {
      setRestoring((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  }

  return (
    <section className={css.settingsArchive} aria-label="归档">
      <Tabs value={tab} onValueChange={changeTab}>
        <TabsList className={css.settingsArchiveTabs} aria-label="归档内容">
          <TabsTrigger value="conversations">已归档会话</TabsTrigger>
          <TabsTrigger value="employees">已归档员工</TabsTrigger>
        </TabsList>
        <TabsContent value="conversations">
          {employee && (
            <div className={css.settingsArchiveFilter}>
              <Button
                variant="ghost"
                size="md"
                startIcon={<IconChevronLeftOutlineRegular size={14} />}
                onClick={() => changeTab('employees')}
              >
                返回员工列表
              </Button>
              <span>{employee.name}的对话</span>
              <Button
                variant="ghost"
                size="md"
                onClick={() => changeTab('conversations')}
              >
                显示全部
              </Button>
            </div>
          )}
          {(sessions.error || sessions.loadError) && (
            <div className={css.settingsArchiveNotice}>
              <StatusNotice tone="danger">
                {sessions.error || sessions.loadError}
              </StatusNotice>
              {!sessions.denied && sessions.loadError && (
                <Button
                  variant="outline"
                  size="md"
                  onClick={sessions.reload}
                  disabled={sessions.loading}
                >
                  重试
                </Button>
              )}
            </div>
          )}
          {sessions.loading && !rows.length ? (
            <div aria-busy="true">
              <WorkbenchListLoading label="正在读取归档会话" />
            </div>
          ) : rows.length ? (
            <ul className={css.settingsArchiveRows} aria-label="归档会话列表">
              {rows.map((row) => (
                <li className={css.settingsArchiveRow} key={row.id}>
                  <div className={css.settingsArchiveIdentity}>
                    <span className={css.settingsArchiveIcon}>
                      <IconFlatListOutlineRegular size={16} />
                    </span>
                    <div>
                      <p>{row.title}</p>
                      <div className={css.settingsArchiveMeta}>
                        {row.employeeName}
                        {row.employeeName && row.archivedAt && ' · '}
                        <ArchiveDate value={row.archivedAt} />
                      </div>
                    </div>
                  </div>
                  {row.archivedAt && writable && (
                    <Button
                      variant="outline"
                      size="md"
                      aria-label={`恢复 ${row.title}`}
                      loading={restoring.has(row.id)}
                      onClick={() => void restoreSession(row.id)}
                    >
                      {restoring.has(row.id) ? '恢复中…' : '恢复'}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            !sessions.error &&
            !sessions.loadError && (
              <ArchiveSettingsEmpty
                label={employee ? '暂无会话' : '暂无已归档会话'}
              />
            )
          )}
          {sessions.hasMoreRows && (
            <Button
              variant="outline"
              size="md"
              onClick={sessions.loadMoreRows}
              disabled={sessions.loading}
            >
              加载更多会话
            </Button>
          )}
        </TabsContent>
        <TabsContent value="employees">
          {archive.loading ? (
            <div aria-busy="true">
              <WorkbenchListLoading label="正在读取归档员工" />
            </div>
          ) : archive.error ? (
            <div className={css.settingsArchiveNotice}>
              <StatusNotice tone="danger">{archive.error}</StatusNotice>
              <Button variant="outline" size="md" onClick={archive.reload}>
                重试
              </Button>
            </div>
          ) : archive.restorableInstances.length ? (
            <ul className={css.settingsArchiveRows} aria-label="归档员工列表">
              {archive.restorableInstances.map((instance) => {
                const { name, accentColor } = archivedEmployeePresentation(
                  workspace,
                  archive,
                  instance,
                );
                const busy = Boolean(archive.mutation?.busy);
                const restoringEmployee =
                  busy && archive.mutation?.instanceId === instance.id;
                return (
                  <li className={css.settingsArchiveRow} key={instance.id}>
                    <div className={css.settingsArchiveIdentity}>
                      <EmployeeAvatar
                        name={name}
                        accentColor={accentColor}
                        size={32}
                      />
                      <div>
                        <p>{name}</p>
                        <div className={css.settingsArchiveMeta}>
                          <ArchiveDate value={instance.archivedAt} />
                        </div>
                      </div>
                    </div>
                    <div className={css.settingsArchiveActions}>
                      <Button
                        variant="ghost"
                        size="md"
                        onClick={() => {
                          setEmployee({ id: instance.id, name });
                          sessions.setFilter('show');
                          setTab('conversations');
                        }}
                      >
                        查看对话
                      </Button>
                      {writable && (
                        <Button
                          variant="outline"
                          size="md"
                          aria-label={`恢复 ${name}`}
                          disabled={busy}
                          loading={restoringEmployee}
                          onClick={() => void archive.restore(instance)}
                        >
                          {restoringEmployee ? '恢复中…' : '恢复'}
                        </Button>
                      )}
                    </div>
                    {!restoringEmployee && (
                      <MutationFeedback
                        archive={archive}
                        instanceId={instance.id}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <ArchiveSettingsEmpty label="暂无已归档员工" />
          )}
        </TabsContent>
      </Tabs>
    </section>
  );
}

function ArchiveSettingsEmpty({ label }: { label: string }) {
  return (
    <div className={css.empty}>
      <IconArchiveOutlineRegular size={24} />
      <StatusNotice>{label}</StatusNotice>
    </div>
  );
}

export function EmployeeArchiveDialog({
  onEmployeeChanged,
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
  isCurrentAccount,
  onAuthenticationRequired,
  acceptSessionChangeReply,
}: {
  onEmployeeChanged: (instance: EmployeeInstance) => void | Promise<void>;
  headers: Record<string, string>;
  onSessionUpdated: (session: Session) => void | Promise<void>;
  onSessionActivities: (sessions: SessionActivity[], scope: string) => void;
  workspace: Workspace;
  activeId: string | null;
  onSelectSession: (id: string) => void;
  onPrepareSession: (id: string) => void;
  onClose: () => void;
  entry?: '4.0';
  lifetime?: AbortSignal;
  isCurrentAccount?: () => boolean;
  onAuthenticationRequired?: () => void;
  acceptSessionChangeReply?: ((reply: Response) => Response) | undefined;
}) {
  const listRoot = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const { ignoreEscape } = useEmployeeDialogKeyboard();
  const [tab, setTab] = useState<'employees' | 'conversations'>('employees');
  const [employeeId, setEmployeeId] = useState<string>();
  const archive = useEmployeeArchive({
    workspace,
    headers,
    isCurrentAccount,
    historyEnabled: tab === 'employees',
    onChanged: onEmployeeChanged,
    onAuthenticationRequired,
    lifetime,
    acceptSessionChangeReply,
  });
  const sessionArchive = useSessionArchive({
    listRoot,
    workspace,
    headers,
    isCurrentAccount,
    onUpdated: onSessionUpdated,
    onActivities: onSessionActivities,
    enabled: tab === 'conversations',
    employeeInstanceId: employeeId,
    initialFilter: 'only',
    includeArchivedEmployeeHistory: true,
    entry,
    lifetime,
    onAuthenticationRequired,
    acceptSessionChangeReply,
  });
  const Sidebar = entry ? EmployeeSidebarView : EmployeeSidebar;
  const archived = archive.restorableInstances;
  const busy = Boolean(archive.mutation?.busy);
  const close = () => {
    if (!busy && !sessionArchive.dialogOpen) onClose();
  };
  const popup = useEmployeeDialogLayer(close, !sessionArchive.dialogOpen);
  const showTab = (next: typeof tab) => {
    setTab(next);
    setEmployeeId(undefined);
    sessionArchive.setFilter('only');
  };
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
      <div ref={layer} className={css.layer} />
      <Dialog
        open
        modal={!sessionArchive.dialogOpen}
        disablePointerDismissal={busy || sessionArchive.dialogOpen}
        onOpenChange={(open, event) => {
          if (open) return;
          // The native row menu portals to the document and may leave focus on
          // its trigger. Let that menu consume Escape before closing the list.
          if (ignoreEscape(event.reason, event.event)) {
            event.cancel();
            event.allowPropagation();
            return;
          }
          if (busy || sessionArchive.dialogOpen) event.cancel();
          else close();
        }}
      >
        <DialogContent
          ref={popup}
          aria-modal={sessionArchive.dialogOpen ? undefined : true}
          container={layer}
          inert={sessionArchive.dialogOpen || undefined}
          onKeyDown={(event) => {
            const target = event.target;
            if (
              menuNavigationKeys.has(event.key) &&
              target instanceof Element &&
              (target.closest('[role="menu"]') ||
                (target.closest('[data-row-key^="session:"]') &&
                  target.ownerDocument.querySelector('[role="menu"]')))
            ) {
              // DSH handles these keys at document level for its portaled row menu.
              event.preventBaseUIHandler();
            }
          }}
        >
          <DialogHeader className={css.header}>
            <DialogTitle>已归档</DialogTitle>
            <IconButton aria-label="关闭归档" disabled={busy} onClick={close}>
              <IconCloseOutlineRegular size={16} />
            </IconButton>
          </DialogHeader>
          <DialogBody className={css.body} ref={listRoot}>
            <Tabs value={tab} onValueChange={showTab}>
              <TabsList
                activateOnFocus
                aria-label="归档内容"
                className={css.tabs}
              >
                <TabsTrigger value="conversations">对话</TabsTrigger>
                <TabsTrigger value="employees">员工</TabsTrigger>
              </TabsList>
              <TabsContent value="employees">
                {archive.loading ? (
                  <WorkbenchListLoading label="正在读取归档员工" />
                ) : archive.error ? (
                  <>
                    <p className={css.error} role="alert">
                      {archive.error}
                    </p>
                    <div className={css.actions}>
                      <Button onClick={archive.reload}>重试</Button>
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
                          const { name, accentColor } =
                            archivedEmployeePresentation(
                              workspace,
                              archive,
                              instance,
                            );
                          return (
                            <article className={css.employee} key={instance.id}>
                              <EmployeeAvatar
                                name={name}
                                accentColor={accentColor}
                                size={28}
                              />
                              <h3 className={css.identity}>{name}</h3>
                              <div className={css.employeeActions}>
                                <Button
                                  variant="outline"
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
                        <StatusNotice>当前没有可恢复的已归档员工</StatusNotice>
                      </div>
                    )}
                    {archived.length > 0 && (
                      <p className={css.retention}>
                        归档后保留记忆、技能和工作场景。
                      </p>
                    )}
                    <MutationFeedback archive={archive} />
                  </>
                )}
              </TabsContent>
              <TabsContent value="conversations">
                {sessionArchive.error || sessionArchive.loadError ? (
                  <div className={css.error}>
                    <StatusNotice tone="danger">
                      {sessionArchive.error || sessionArchive.loadError}
                    </StatusNotice>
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
                {sessionArchive.denied ? null : sessionArchive.loading &&
                  !sessions.length ? (
                  <WorkbenchListLoading label="正在读取归档会话" />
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
                    <StatusNotice>暂无已归档会话</StatusNotice>
                  </div>
                )}
              </TabsContent>
            </Tabs>
          </DialogBody>
        </DialogContent>
      </Dialog>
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
