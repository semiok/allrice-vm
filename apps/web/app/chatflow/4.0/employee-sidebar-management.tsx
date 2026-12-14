'use client';

import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import {
  Button,
  IconButton,
  WorkbenchQueryProvider,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import {
  IconArchiveOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives';
import css from '../employee-create.module.css';
import {
  EmployeeDetailsSchema,
  type EmployeeDetailsProfile,
  type EmployeeInstance,
} from '@allrice/contracts';
import type { Session, Workspace } from '../chatflow-types';
import {
  EmployeeArchiveConfirmation,
  EmployeeArchiveDialog,
} from '../employee-archive';
import { EmployeeDetailsDialog } from '../employee-details-dialog';
import { saveEmployeeDetailsOpener } from '../employee-details-modal';
import { useEmployeeArchive } from '../use-employee-archive';
import { useSessionArchive } from '../use-session-archive';
import { readJson } from '../chatflow-utils';
import { EmployeeRenameDialog } from './employee-rename-dialog';
import { useEmployeeSidebarOrder } from './use-employee-sidebar-order';

const noop = () => {};

export function EmployeeFirstStartActions({
  createButton,
  onCreate,
  onArchive,
}: {
  createButton: Ref<HTMLButtonElement>;
  onCreate: () => void;
  onArchive: () => void;
}) {
  return (
    <div className={css.setupActions}>
      <Button ref={createButton} onClick={onCreate}>
        创建员工
      </Button>
      <Tooltip label="查看归档">
        <IconButton aria-label="查看归档" onClick={onArchive}>
          <IconArchiveOutlineRegular size={16} />
        </IconButton>
      </Tooltip>
    </div>
  );
}

export interface EmployeeSidebarManagement {
  scopeId: string;
  directoryPages?: { hasMore(): boolean; loadMore(): void };
  headers: Record<string, string>;
  lifetime?: AbortSignal;
  onAuthenticationRequired?: () => void;
  acceptSessionChangeReply?: ((reply: Response) => Response) | undefined;
  archiveActiveSession?: (
    id: string,
    stopActivity: boolean,
  ) => Promise<Response> | undefined;
  onEmployeeChanged(instance: EmployeeInstance): void;
  onDirectoryChanged?(): void;
  onSessionChanged(session: Session): void;
}

export function OpenEmployeeArchive({
  workspace,
  management,
  onClose,
}: {
  workspace: Workspace;
  management: EmployeeSidebarManagement;
  onClose(): void;
}) {
  const archive = useEmployeeArchive({
    workspace,
    headers: management.headers,
    onChanged: management.onEmployeeChanged,
    onAuthenticationRequired: management.onAuthenticationRequired,
  });
  return (
    <EmployeeArchiveDialog
      archive={archive}
      workspace={workspace}
      headers={management.headers}
      entry="4.0"
      lifetime={management.lifetime}
      onAuthenticationRequired={management.onAuthenticationRequired}
      acceptSessionChangeReply={management.acceptSessionChangeReply}
      activeId={null}
      onSessionUpdated={management.onSessionChanged}
      onSessionActivities={noop}
      onSelectSession={noop}
      onPrepareSession={noop}
      onClose={onClose}
    />
  );
}

export function useEmployeeSidebarManagement(
  workspace: Workspace | null,
  management?: EmployeeSidebarManagement,
  renderPlugins?: (employeeInstanceId: string, close: () => void) => ReactNode,
  resolveEmployeeScope?: (
    employeeInstanceId: string,
  ) =>
    | WorkbenchQueryScope
    | { scope?: WorkbenchQueryScope; denied?: boolean }
    | undefined,
) {
  const [showArchive, setShowArchive] = useState(false);
  const [details, setDetails] = useState<{
    instanceId: string;
    returnFocus?: HTMLButtonElement;
  }>();
  const [confirmation, setConfirmation] = useState<EmployeeDetailsProfile>();
  const [rename, setRename] = useState<{
    id: string;
    opener: HTMLButtonElement;
  }>();
  const archiveOpener = useRef<HTMLButtonElement>(null);
  const archiveRead = useRef<AbortController>(null);
  const [actionError, setActionError] = useState('');
  const order = useEmployeeSidebarOrder(workspace, management);
  useEffect(() => () => archiveRead.current?.abort(), [management?.scopeId]);
  function restoreFocus(button: HTMLButtonElement | null | undefined) {
    requestAnimationFrame(() => {
      if (button?.isConnected && !management?.lifetime?.aborted)
        button.focus({ preventScroll: true });
    });
  }
  const headers = management?.headers ?? noHeaders;
  const dismissDetails = () => {
    saveEmployeeDetailsOpener(details?.returnFocus);
    setDetails(undefined);
  };
  const closeDetails = () => {
    dismissDetails();
    const button = details?.returnFocus;
    if (!button) return;
    requestAnimationFrame(() => {
      if (
        !management?.lifetime?.aborted &&
        button.isConnected &&
        button.getClientRects().length &&
        !document.activeElement?.closest('[aria-modal="true"]')
      )
        button.focus({ preventScroll: true });
    });
  };
  const archive = useSessionArchive({
    workspace: management ? workspace : null,
    headers,
    entry: '4.0',
    lifetime: management?.lifetime,
    onAuthenticationRequired: management?.onAuthenticationRequired,
    acceptSessionChangeReply: management?.acceptSessionChangeReply,
    archiveActiveSession: management?.archiveActiveSession,
    onUpdated: management?.onSessionChanged ?? noop,
    onActivities: noop,
    onShowArchived: () => setShowArchive(true),
  });
  const employeeArchive = useEmployeeArchive({
    workspace: confirmation ? workspace : null,
    headers,
    onChanged: management?.onEmployeeChanged ?? noop,
    onAuthenticationRequired: management?.onAuthenticationRequired,
  });
  if (!workspace || !management) return;
  const resolvedScope =
    details && !confirmation
      ? resolveEmployeeScope?.(details.instanceId)
      : undefined;
  const detailsScope: WorkbenchQueryScope | undefined =
    resolvedScope && 'fetch' in resolvedScope
      ? resolvedScope
      : resolvedScope?.scope;
  const detailsScopeDenied = Boolean(
    resolvedScope && !('fetch' in resolvedScope) && resolvedScope.denied,
  );
  const detailsDialog =
    details && !confirmation ? (
      <EmployeeDetailsDialog
        open
        personaOnly
        scopeDenied={detailsScopeDenied}
        scopeId={management.scopeId}
        workspaceId={workspace.workspaceId}
        instanceId={details.instanceId}
        headers={headers}
        onAuthenticationRequired={management.onAuthenticationRequired}
        onProfileUpdated={management.onEmployeeChanged}
        onArchive={setConfirmation}
        renderPlugins={
          renderPlugins && ((id) => renderPlugins(id, dismissDetails))
        }
        onClose={closeDetails}
      />
    ) : null;
  return {
    archive,
    directoryPages: management.directoryPages,
    showArchive,
    order,
    actionError,
    openRename(id: string, opener: HTMLButtonElement) {
      setRename({ id, opener });
    },
    async openArchiveConfirmation(id: string, opener: HTMLButtonElement) {
      setActionError('');
      archiveRead.current?.abort();
      const controller = new AbortController();
      archiveRead.current = controller;
      const signal = management.lifetime
        ? AbortSignal.any([controller.signal, management.lifetime])
        : controller.signal;
      try {
        const query = new URLSearchParams({
          workspaceId: workspace.workspaceId,
        });
        const response = await fetch(
          '/api/v1/employee-instances/' +
            encodeURIComponent(id) +
            '/content?' +
            query,
          { headers, cache: 'no-store', signal },
        );
        const { profile } = EmployeeDetailsSchema.parse(
          await readJson(response, {
            read: true,
            onAuthenticationRequired: management.onAuthenticationRequired,
          }),
        );
        if (signal.aborted) return;
        if (profile.instanceId !== id || !profile.canArchive)
          throw Error('当前员工无法归档。');
        archiveOpener.current = opener;
        setConfirmation(profile);
      } catch (cause) {
        if (!signal.aborted)
          setActionError(
            cause instanceof Error ? cause.message : '暂时无法读取员工。',
          );
      }
    },
    dialogOpen:
      showArchive ||
      !!details ||
      !!confirmation ||
      !!rename ||
      archive.dialogOpen,
    openArchive: () => setShowArchive(true),
    openDetails: (instanceId: string, returnFocus?: HTMLButtonElement) =>
      setDetails({ instanceId, returnFocus }),
    overlays: (
      <>
        {archive.overlays}
        {showArchive && (
          <OpenEmployeeArchive
            workspace={workspace}
            management={management}
            onClose={() => setShowArchive(false)}
          />
        )}
        {detailsDialog &&
          (detailsScope ? (
            <WorkbenchQueryProvider scope={detailsScope}>
              {detailsDialog}
            </WorkbenchQueryProvider>
          ) : (
            detailsDialog
          ))}
        {rename && (
          <EmployeeRenameDialog
            key={rename.id}
            instanceId={rename.id}
            workspace={workspace}
            management={management}
            onClose={() => {
              setRename(undefined);
              restoreFocus(rename.opener);
            }}
          />
        )}
        {confirmation && (
          <EmployeeArchiveConfirmation
            archive={employeeArchive}
            target={confirmation}
            onCancel={() => {
              setConfirmation(undefined);
              restoreFocus(archiveOpener.current);
              archiveOpener.current = null;
            }}
            onArchived={() => {
              setConfirmation(undefined);
              archiveOpener.current = null;
              setDetails(undefined);
            }}
          />
        )}
      </>
    ),
  };
}

const noHeaders = {};
