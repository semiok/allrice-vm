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
  IconCloseOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type {
  EmployeeDetailsProfile,
  EmployeeInstance,
} from '@allrice/contracts';
import type { Session, SessionActivity, Workspace } from './chatflow-types';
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
                              <EmployeeAvatar
                                name={name}
                                accentColor={
                                  identity?.accentColor ??
                                  appearance?.accentColor
                                }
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
