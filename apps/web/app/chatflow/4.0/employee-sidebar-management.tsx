'use client';

import { useState, type ReactNode } from 'react';
import type {
  EmployeeDetailsProfile,
  EmployeeInstance,
} from '@allrice/contracts';
import type { Session, Workspace } from '../chatflow-types';
import {
  EmployeeArchiveConfirmation,
  EmployeeArchiveDialog,
} from '../employee-archive';
import { EmployeeDetailsDialog } from '../employee-details-dialog';
import { useEmployeeArchive } from '../use-employee-archive';
import { useSessionArchive } from '../use-session-archive';

const noop = () => {};

export interface EmployeeSidebarManagement {
  scopeId: string;
  headers: Record<string, string>;
  lifetime?: AbortSignal;
  onAuthenticationRequired?: () => void;
  archiveActiveSession?: (
    id: string,
    stopActivity: boolean,
  ) => Promise<Response> | undefined;
  onEmployeeChanged(instance: EmployeeInstance): void;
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
) {
  const [showArchive, setShowArchive] = useState(false);
  const [details, setDetails] = useState<{
    instanceId: string;
    returnFocus?: HTMLButtonElement;
  }>();
  const [confirmation, setConfirmation] = useState<EmployeeDetailsProfile>();
  const headers = management?.headers ?? noHeaders;
  const dismissDetails = () => setDetails(undefined);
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
  return {
    archive,
    showArchive,
    dialogOpen:
      showArchive || !!details || !!confirmation || archive.dialogOpen,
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
        {details && !confirmation && (
          <EmployeeDetailsDialog
            open
            personaOnly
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
        )}
        {confirmation && (
          <EmployeeArchiveConfirmation
            archive={employeeArchive}
            target={confirmation}
            onCancel={() => setConfirmation(undefined)}
            onArchived={() => {
              setConfirmation(undefined);
              setDetails(undefined);
            }}
          />
        )}
      </>
    ),
  };
}

const noHeaders = {};
