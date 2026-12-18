'use client';

import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react';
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
import { saveEmployeeDetailsOpener } from '../employee-details-modal';
import {
  employeeArchiveScope,
  useEmployeeArchive,
} from '../use-employee-archive';
import {
  useSessionArchive,
  type SessionChangeReceipt,
} from '../use-session-archive';

const noop = () => {};
const detailsCacheOwners = new WeakMap<WorkbenchQueryScope, string>();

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
  directoryPages?: { hasMore(): boolean; loadMore(): undefined };
  headers: Record<string, string>;
  lifetime?: AbortSignal;
  onAuthenticationRequired?: () => void;
  acceptSessionChangeReply?: ((reply: Response) => Response) | undefined;
  archiveActiveSession?: (
    id: string,
    stopActivity: boolean,
  ) => Promise<Response> | undefined;
  captureSessionChange?: (id: string) => SessionChangeReceipt;
  onEmployeeChanged(instance: EmployeeInstance): void;
  onSessionChanged(
    session: Session,
    change?: { title: string },
  ): void | Promise<void>;
}

function useArchiveAccount(management?: EmployeeSidebarManagement) {
  const headers = management?.headers ?? noHeaders;
  const accountId = headers['x-allrice-account-id'];
  const accountPort = useRef(management);
  accountPort.current = management;
  const isCurrentAccount = useCallback(
    // The workbench getter reflects carrier renewal even after this dialog
    // unmounts or before the directory publishes its next React snapshot.
    () => accountPort.current?.headers['x-allrice-account-id'] === accountId,
    [accountId],
  );
  return { headers, isCurrentAccount };
}

function AccountEmployeeDetails({
  query,
  scope,
  children,
}: {
  query: WorkbenchQueryScope;
  scope: string;
  children: ReactNode;
}) {
  const [ready, setReady] = useState<{
    query: WorkbenchQueryScope;
    scope: string;
  }>();
  useLayoutEffect(() => {
    if (query.signal.aborted) return;
    if (detailsCacheOwners.get(query) === scope) {
      setReady({ query, scope });
      return;
    }
    // The underlying employee query can outlive a carrier renewal. Evict
    // its details key before the dialog initializes from the cache.
    let active = true;
    void query.evict('employee-details').then(() => {
      if (!active || query.signal.aborted) return;
      detailsCacheOwners.set(query, scope);
      setReady({ query, scope });
    }, noop);
    return () => {
      active = false;
    };
  }, [query, scope]);
  if (ready?.query !== query || ready.scope !== scope) return null;
  return (
    <WorkbenchQueryProvider scope={query}>{children}</WorkbenchQueryProvider>
  );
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
  const { headers, isCurrentAccount } = useArchiveAccount(management);
  return (
    <EmployeeArchiveDialog
      workspace={workspace}
      headers={headers}
      isCurrentAccount={isCurrentAccount}
      onEmployeeChanged={management.onEmployeeChanged}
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
  const [inspection, setInspection] = useState<{
    scope: string;
    instanceId: string;
    returnFocus?: HTMLButtonElement;
    confirmation?: EmployeeDetailsProfile;
  }>();
  const { headers, isCurrentAccount } = useArchiveAccount(management);
  const scope = employeeArchiveScope(workspace, headers);
  const details = inspection?.scope === scope ? inspection : undefined;
  const confirmation = details?.confirmation;
  useLayoutEffect(() => {
    setInspection((old) => (old?.scope === scope ? old : undefined));
  }, [scope]);
  const dismissDetails = () => {
    saveEmployeeDetailsOpener(details?.returnFocus);
    setInspection(undefined);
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
    isCurrentAccount,
    entry: '4.0',
    lifetime: management?.lifetime,
    onAuthenticationRequired: management?.onAuthenticationRequired,
    acceptSessionChangeReply: management?.acceptSessionChangeReply,
    archiveActiveSession: management?.archiveActiveSession,
    onUpdated: management?.onSessionChanged ?? noop,
    captureSessionChange: management?.captureSessionChange,
    onActivities: noop,
    onShowArchived: () => setShowArchive(true),
  });
  const employeeArchive = useEmployeeArchive({
    workspace: confirmation ? workspace : null,
    headers,
    isCurrentAccount,
    historyEnabled: false,
    lifetime: management?.lifetime,
    acceptSessionChangeReply: management?.acceptSessionChangeReply,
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
        onArchive={(target) =>
          setInspection((old) =>
            old === details ? { ...details, confirmation: target } : old,
          )
        }
        renderPlugins={
          renderPlugins && ((id) => renderPlugins(id, dismissDetails))
        }
        onClose={closeDetails}
      />
    ) : null;
  return {
    archive: management.directoryPages
      ? { ...archive, ...management.directoryPages }
      : archive,
    showArchive,
    dialogOpen: showArchive || !!details || archive.dialogOpen,
    inspectedEmployeeId: details?.instanceId,
    openArchive: () => setShowArchive(true),
    openDetails: (instanceId: string, returnFocus?: HTMLButtonElement) => {
      if (isCurrentAccount()) setInspection({ scope, instanceId, returnFocus });
    },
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
            <AccountEmployeeDetails query={detailsScope} scope={scope}>
              {detailsDialog}
            </AccountEmployeeDetails>
          ) : (
            detailsDialog
          ))}
        {details && confirmation && (
          <EmployeeArchiveConfirmation
            archive={employeeArchive}
            target={confirmation}
            onCancel={() =>
              setInspection((old) =>
                old === details ? { ...details, confirmation: undefined } : old,
              )
            }
            onArchived={() =>
              setInspection((old) => (old === details ? undefined : old))
            }
          />
        )}
      </>
    ),
  };
}

const noHeaders: Record<string, string> = {};
