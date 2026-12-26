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
  Toast,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives';
import css from '../employee-create.module.css';
import {
  EmployeeDetailsSchema,
  type EmployeeDetailsProfile,
  type EmployeeInstance,
} from '@allrice/contracts';
import type { Session, Workspace } from '../chatflow-types';
import type { EmployeeArchiveTab } from '../../../../../packages/dsh-web-composition/src/employee-archive-settings-port';
import {
  EmployeeArchiveConfirmation,
  EmployeeArchiveDialog,
  EmployeeArchiveSettings,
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
import { readJson } from '../chatflow-utils';
import { EmployeeRenameDialog } from './employee-rename-dialog';
import { useEmployeeSidebarOrder } from './use-employee-sidebar-order';

const noop = () => {};
const detailsCacheOwners = new WeakMap<WorkbenchQueryScope, string>();

type EmployeeShortcut = {
  instanceId: string;
  versionId: string;
  query?: WorkbenchQueryScope;
  signal?: AbortSignal;
};

function isCurrentShortcut(
  workspace: Workspace | null,
  shortcut?: EmployeeShortcut,
) {
  return (
    !shortcut ||
    (!shortcut.signal?.aborted &&
      workspace?.writable === true &&
      workspace.employees.some(
        ({ instanceId, currentVersion }) =>
          instanceId === shortcut.instanceId &&
          currentVersion.id === shortcut.versionId,
      ))
  );
}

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
  captureSessionChange?: (id: string) => SessionChangeReceipt;
  onEmployeeChanged(instance: EmployeeInstance): void;
  onDirectoryChanged?(): void;
  marketReceiptStorage?: Pick<
    Storage,
    'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'
  >;
  onSessionChanged(
    session: Session,
    change?: { title: string },
  ): void | Promise<void>;
}

function useArchiveAccount(management?: EmployeeSidebarManagement) {
  const headers = management?.headers ?? noHeaders;
  const accountId = headers['x-allrice-account-id'];
  const scopeId = management?.scopeId;
  const accountPort = useRef(management);
  accountPort.current = management;
  const isCurrentAccount = useCallback(
    // The workbench getter reflects carrier renewal even after this dialog
    // unmounts or before the directory publishes its next React snapshot.
    () =>
      accountPort.current?.headers['x-allrice-account-id'] === accountId &&
      accountPort.current?.scopeId === scopeId &&
      !accountPort.current?.lifetime?.aborted,
    [accountId, scopeId],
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

export function OpenEmployeeArchiveSettings({
  workspace,
  management,
  lifetime,
  initialTab,
}: {
  workspace: Workspace;
  management: EmployeeSidebarManagement;
  lifetime: AbortSignal;
  initialTab?: EmployeeArchiveTab;
}) {
  const { headers, isCurrentAccount } = useArchiveAccount(management);
  return (
    <EmployeeArchiveSettings
      workspace={workspace}
      headers={headers}
      lifetime={lifetime}
      initialTab={initialTab}
      isCurrentAccount={isCurrentAccount}
      onEmployeeChanged={management.onEmployeeChanged}
      onSessionUpdated={management.onSessionChanged}
      captureSessionChange={management.captureSessionChange}
      onAuthenticationRequired={management.onAuthenticationRequired}
      acceptSessionChangeReply={management.acceptSessionChangeReply}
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
  openSettingsArchive?: (tab: EmployeeArchiveTab) => void,
) {
  const [showArchive, setShowArchive] = useState(false);
  const [archivedEmployeeScope, setArchivedEmployeeScope] = useState<string>();
  const [inspection, setInspection] = useState<{
    scope: string;
    instanceId: string;
    returnFocus?: HTMLButtonElement;
    confirmation?: EmployeeDetailsProfile;
    shortcut?: EmployeeShortcut;
  }>();
  const { headers, isCurrentAccount } = useArchiveAccount(management);
  const scope = employeeArchiveScope(workspace, headers);
  const currentWorkspace = useRef(workspace);
  currentWorkspace.current = workspace;
  const details =
    inspection?.scope === scope &&
    isCurrentShortcut(workspace, inspection.shortcut)
      ? inspection
      : undefined;
  const confirmation = details?.confirmation;
  const [renameRequest, setRename] = useState<{
    scope: string;
    shortcut: EmployeeShortcut;
    opener: HTMLButtonElement;
  }>();
  const rename =
    renameRequest?.scope === scope &&
    isCurrentShortcut(workspace, renameRequest.shortcut)
      ? renameRequest
      : undefined;
  const archiveRead = useRef<AbortController>(null);
  const [actionError, setActionError] = useState<{
    scope: string;
    message: string;
  }>();
  const order = useEmployeeSidebarOrder(workspace, management);
  useLayoutEffect(
    () => () => archiveRead.current?.abort(),
    [scope, workspace?.writable],
  );
  useLayoutEffect(() => {
    setActionError((old) => (old?.scope === scope ? old : undefined));
  }, [scope]);
  useLayoutEffect(() => {
    if (inspection && !details) setInspection(undefined);
    if (renameRequest && !rename) setRename(undefined);
    const signal = details?.shortcut?.signal ?? rename?.shortcut.signal;
    const revoke = () => {
      setInspection((old) => (old === details ? undefined : old));
      setRename((old) => (old === rename ? undefined : old));
    };
    if (signal?.aborted) revoke();
    else signal?.addEventListener('abort', revoke, { once: true });
    return () => signal?.removeEventListener('abort', revoke);
  }, [details, inspection, rename, renameRequest]);
  const dismissDetails = () => {
    saveEmployeeDetailsOpener(details?.returnFocus);
    setInspection(undefined);
  };
  const restoreFocus = (button?: HTMLButtonElement) => {
    if (!button) return;
    requestAnimationFrame(() => {
      if (
        !management?.lifetime?.aborted &&
        isCurrentAccount() &&
        button.isConnected &&
        button.getClientRects().length &&
        !document.activeElement?.closest('[aria-modal="true"]')
      )
        button.focus({ preventScroll: true });
    });
  };
  const closeDetails = () => {
    dismissDetails();
    restoreFocus(details?.returnFocus);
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
    onShowArchived: () => {
      if (openSettingsArchive) openSettingsArchive('conversations');
      else setShowArchive(true);
    },
  });
  const employeeArchive = useEmployeeArchive({
    workspace: confirmation ? workspace : null,
    headers,
    isCurrentAccount,
    historyEnabled: false,
    lifetime: details?.shortcut?.signal ?? management?.lifetime,
    acceptSessionChangeReply: management?.acceptSessionChangeReply,
    onChanged: management?.onEmployeeChanged ?? noop,
    onAuthenticationRequired: management?.onAuthenticationRequired,
  });
  if (!workspace || !management) return;
  function openShortcut(instanceId: string): EmployeeShortcut | undefined {
    const employee = workspace?.employees.find(
      (row) => row.instanceId === instanceId,
    );
    if (workspace?.writable !== true || !employee || !isCurrentAccount())
      return;
    const resolved = resolveEmployeeScope?.(instanceId);
    const query = resolved && ('fetch' in resolved ? resolved : resolved.scope);
    if ((resolveEmployeeScope && !query) || query?.signal.aborted) return;
    const lifetime = management?.lifetime;
    const signal =
      query && lifetime
        ? AbortSignal.any([query.signal, lifetime])
        : (query?.signal ?? lifetime);
    if (signal?.aborted) return;
    return { instanceId, versionId: employee.currentVersion.id, query, signal };
  }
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
    archive,
    directoryPages: management.directoryPages,
    showArchive,
    order,
    actionError: actionError?.scope === scope ? actionError.message : undefined,
    openRename(id: string, opener: HTMLButtonElement) {
      const shortcut = openShortcut(id);
      if (!shortcut) return;
      archiveRead.current?.abort();
      setRename({ scope, shortcut, opener });
    },
    async openArchiveConfirmation(id: string, opener: HTMLButtonElement) {
      const shortcut = openShortcut(id);
      if (!shortcut) return;
      setActionError(undefined);
      archiveRead.current?.abort();
      const controller = new AbortController();
      archiveRead.current = controller;
      const signal = shortcut.signal
        ? AbortSignal.any([controller.signal, shortcut.signal])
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
        if (
          [401, 403, 404].includes(response.status) &&
          shortcut.query &&
          !shortcut.query.signal.aborted
        )
          void shortcut.query.evict('employee-details').catch(noop);
        const { profile } = EmployeeDetailsSchema.parse(
          await readJson(response, {
            read: true,
            onAuthenticationRequired: management.onAuthenticationRequired,
          }),
        );
        if (
          signal.aborted ||
          !isCurrentAccount() ||
          !isCurrentShortcut(currentWorkspace.current, shortcut)
        )
          return;
        if (profile.instanceId !== id || !profile.canArchive)
          throw Error('当前员工无法归档。');
        setInspection({
          scope,
          instanceId: id,
          returnFocus: opener,
          confirmation: profile,
          shortcut,
        });
      } catch (cause) {
        if (
          !signal.aborted &&
          isCurrentAccount() &&
          isCurrentShortcut(currentWorkspace.current, shortcut)
        )
          setActionError({
            scope,
            message:
              cause instanceof Error ? cause.message : '暂时无法读取员工。',
          });
      }
    },
    dialogOpen: showArchive || !!details || !!rename || archive.dialogOpen,
    inspectedEmployeeId: details?.instanceId,
    openArchive: () => setShowArchive(true),
    openDetails: (instanceId: string, returnFocus?: HTMLButtonElement) => {
      if (!isCurrentAccount()) return;
      archiveRead.current?.abort();
      setInspection({ scope, instanceId, returnFocus });
    },
    overlays: (
      <>
        {archive.overlays}
        {openSettingsArchive && archivedEmployeeScope === scope && (
          <Toast
            text="员工已归档"
            tone="success"
            actions={[
              {
                label: '查看归档',
                onClick: () => {
                  setArchivedEmployeeScope(undefined);
                  openSettingsArchive('employees');
                },
              },
            ]}
            onDone={() => setArchivedEmployeeScope(undefined)}
          />
        )}
        {!openSettingsArchive && showArchive && (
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
        {rename && (
          <EmployeeRenameDialog
            key={rename.shortcut.instanceId}
            instanceId={rename.shortcut.instanceId}
            expectedVersionId={rename.shortcut.versionId}
            lifetime={rename.shortcut.signal}
            query={rename.shortcut.query}
            workspace={workspace}
            management={management}
            onClose={() => {
              setRename(undefined);
              restoreFocus(rename.opener);
            }}
          />
        )}
        {details && confirmation && (
          <EmployeeArchiveConfirmation
            archive={employeeArchive}
            target={confirmation}
            onCancel={() => {
              setInspection((old) =>
                old !== details
                  ? old
                  : details.shortcut
                    ? undefined
                    : { ...details, confirmation: undefined },
              );
              if (details.shortcut) restoreFocus(details.returnFocus);
            }}
            onArchived={() => {
              setInspection((old) => (old === details ? undefined : old));
              if (openSettingsArchive && isCurrentAccount())
                setArchivedEmployeeScope(scope);
              if (details.shortcut) restoreFocus(details.returnFocus);
            }}
          />
        )}
      </>
    ),
  };
}

const noHeaders: Record<string, string> = {};
