import { StatusNotice } from '../../../apps/web/app/chatflow/workbench-panel-alert';
import {
  createElement,
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ComponentType,
} from 'react';
import { createPortal, flushSync } from 'react-dom';
import {
  createWorkbenchQueryDocument,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import type { Context } from '@deepseek-ai/cordis';
import {
  Button,
  IconChevronLeftOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type {
  MainPanelId,
  SidebarOwnerProps,
} from '@deepseek-ai/dsh-client-ui-layout/client';
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import type { SettingsLauncherOwnerProps } from '@deepseek-ai/dsh-client-ui-settings/client';
import type { EmployeeWorkbenchQueryHub } from './employee-account-workbench';
import type { SidebarNativeSessionId } from './employee-sidebar-status';
import type { EmployeeArchiveTab } from './employee-archive-settings-port';
import { registerEmployeeSlotView } from './employee-slot-lifetime';
import {
  useEmployeeSidebarManagement,
  type EmployeeSidebarManagement,
} from '../../../apps/web/app/chatflow/4.0/employee-sidebar-management';
import { EmployeeCreateDialog } from '../../../apps/web/app/chatflow/employee-create-dialog';
import {
  EmployeeMarket,
  employeeMarketCatalogRead,
} from '../../../apps/web/app/chatflow/employee-market';
import {
  employeeChoiceId,
  employeeChoices,
} from '../../../apps/web/app/chatflow/employee-instances';
import { ChatSidebarFrame } from '../../../apps/web/app/chatflow/chat-sidebar-frame';
import { EmployeeSidebarView } from '../../../apps/web/app/chatflow/employee-sidebar-view';
import {
  SidebarSettingsButton,
  SidebarSettingsTrigger,
} from '../../../apps/web/app/chatflow/sidebar-settings-trigger';
import '@allrice/ui/tokens.css';
import '../../../apps/web/app/styles/sidebar-palette.css';
import mobileCss from './employee-mobile-shell.module.css';
import { subscribeIndustryPackChanges } from './employee-science-pack-http';

const employeeMarketPanel = 'allrice.employee-market' as MainPanelId;

const compactQuery = '(max-width: 767.98px)';
export const employeeNewSessionPendingPanel =
  'allrice-account-new-session-pending' as MainPanelId;
export const employeeHistoryLoadingPanel =
  'allrice-session-history-pending' as MainPanelId;
const compactSnapshot = () => window.matchMedia(compactQuery).matches;
const subscribeCompact = (listener: () => void) => {
  const media = window.matchMedia(compactQuery);
  media.addEventListener('change', listener);
  return () => media.removeEventListener('change', listener);
};

function MobileMenuGlyph() {
  return (
    <span style={{ color: 'var(--dsw-alias-label-secondary)' }}>
      <IconChevronLeftOutlineRegular className={mobileCss.menuIcon} size={15} />
    </span>
  );
}

export function MobileSidebarButton({ onOpen }: { onOpen(): void }) {
  return (
    <Button
      size="sm"
      variant="ghost"
      type="button"
      className={mobileCss.menuButton}
      aria-label="展开侧边栏"
      onClick={onOpen}
    >
      <MobileMenuGlyph />
    </Button>
  );
}

type Tree = ComponentProps<typeof EmployeeSidebarView>;
type SidebarSlots = 'sidebar.settings' | 'sidebar.session.row.leading';
type Frame = ComponentProps<typeof ChatSidebarFrame>;
type PersonalCreation = Omit<
  Extract<ComponentProps<typeof EmployeeCreateDialog>, { personal: true }>,
  'personal' | 'onClose'
>;

/** Business projection and operations supplied by the authenticated AllRice owner. */
export interface EmployeeSidebarSnapshot {
  tree: Omit<
    Tree,
    | 'collapsed'
    | 'onVisibleSessionsChange'
    | 'archive'
    | 'onSelectSession'
    | 'onNewSession'
  > &
    Required<Pick<Tree, 'onEmployeeNavigate'>> & {
      onNewSession(id: string, keepMobileSidebarOpen?: () => boolean): void;
      onSelectSession(
        id: string,
        keepMobileSidebarOpen?: () => boolean,
      ): void | Promise<boolean>;
    };
  nativeSessionIds?: ReadonlyMap<string, SidebarNativeSessionId>;
  activeNativeEmployee?: { sessionId: string; employeeInstanceId: string };
  archive?: NonNullable<Frame['archive']>;
  employeeArchiveOpen?: boolean;
  settingsOpen: boolean;
  /** Existing owner failure. Absence means no navigation error is being shown. */
  error?: string;
}

export interface EmployeeSidebarPort {
  signal?: AbortSignal;
  onMobileDirectoryVisibilityChange?: (visible: boolean) => void;
  getSnapshot: () => EmployeeSidebarSnapshot | null;
  subscribe: (listener: () => void) => () => void;
  createEmployee: (() => void) | PersonalCreation;
  openArchive?: () => void;
  openSettingsArchive?: (tab: EmployeeArchiveTab) => void;
  inspectEmployee?(target: {
    workspaceId: string;
    employeeInstanceId: string;
  }): () => void;
  openAutomations?: () => void;
  cancelAutomationsNavigation?: () => void;
  vocationalSkillsPanel?: Parameters<Context['layout']['selectPanel']>[0];
  prefetchVocationalSkills?: () => void;
  EmployeePlugins?: ComponentType<{
    workspaceId: string;
    employeeInstanceId: string;
    onOpened: () => void;
    openManagement: () => void;
  }>;
  management?: EmployeeSidebarManagement;
  employeeMarket?: boolean;
  prefetchEmployeeMarket?: () => void;
  /** MET-279 supplies the employee settings surface; never an admin route. */
  openEmployeeSettings: () => void;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    allriceEmployeeSidebar: EmployeeSidebarPort;
  }
}

/** The owner must supply live commands. No product fixture/default port exists. */
export const EmployeeSidebar = memo(function EmployeeSidebar({
  ctx,
  collapsed,
  renderSlot,
}: SidebarOwnerProps & PropsRenderSlots<SidebarSlots> & { ctx: Context }) {
  const port = ctx.allriceEmployeeSidebar;
  const snapshot = useSyncExternalStore(port.subscribe, port.getSnapshot);
  const activePanelId = useSyncExternalStore(
    ctx.layout.panelInfo.subscribe,
    () => ctx.layout.panelInfo.getSnapshot().activePanelId,
  );
  const hasSchedules = () =>
    ctx.slots
      .entries('main')
      .some(({ options }) => options.key === 'schedules');
  // Standalone profiles still expose the native panel only when installed.
  const standaloneSchedules = useSyncExternalStore(
    (listener) =>
      port.openAutomations ? () => {} : ctx.slots.subscribe('main', listener),
    () => !port.openAutomations && hasSchedules(),
  );
  const compact = useSyncExternalStore(
    subscribeCompact,
    compactSnapshot,
    () => false,
  );
  const [creating, setCreating] = useState(false);
  const sidebarCollapsed = useRef(collapsed);
  const sidebarRevision = useRef(0);
  const cancelAutomationsNavigation = port.cancelAutomationsNavigation;
  useLayoutEffect(() => {
    if (sidebarCollapsed.current !== collapsed) {
      sidebarRevision.current++;
      if (compact && collapsed) cancelAutomationsNavigation?.();
    }
    sidebarCollapsed.current = collapsed;
  }, [cancelAutomationsNavigation, collapsed, compact]);
  // Close the native panel even when the owner keeps the current session.
  const closePanel = () => {
    if (ctx.layout.panelInfo.getSnapshot().activePanelId !== null)
      ctx.layout.selectPanel(null);
  };
  const closeMobile = () => {
    if (compactSnapshot() && !sidebarCollapsed.current)
      ctx.layout.selectPanel(ctx.layout.panelInfo.getSnapshot().activePanelId);
  };
  const keepMobileSidebarOpen = () => {
    const revision = sidebarRevision.current;
    return () =>
      compactSnapshot() &&
      sidebarRevision.current !== revision &&
      !sidebarCollapsed.current;
  };
  // RC.4 closes the drawer when its Layout Controller selects a panel.
  const openManagement = port.vocationalSkillsPanel
    ? () => ctx.layout.selectPanel(port.vocationalSkillsPanel!)
    : undefined;
  const EmployeePlugins = port.EmployeePlugins;
  const workspace = snapshot?.tree.workspace;
  const workbenchQueries = ctx.get?.('allriceWorkbenchQueries');
  const management = useEmployeeSidebarManagement(
    workspace ?? null,
    port.management,
    workspace && EmployeePlugins && openManagement
      ? (employeeInstanceId, close) => (
          <EmployeePlugins
            workspaceId={workspace.workspaceId}
            employeeInstanceId={employeeInstanceId}
            onOpened={() => {
              close();
              closeMobile();
            }}
            openManagement={() => {
              close();
              openManagement();
            }}
          />
        )
      : undefined,
    workspace && workbenchQueries
      ? (employeeInstanceId) => {
          const target = {
            workspaceId: workspace.workspaceId,
            employeeInstanceId,
            moduleId: 'employee',
          };
          if (workbenchQueries.document.isDenied(target))
            return { scope: undefined, denied: true };
          try {
            return {
              scope: workbenchQueries.openEmployeeScope(
                workspace.workspaceId,
                employeeInstanceId,
                'employee',
              ),
              denied: false,
            };
          } catch {
            return {
              scope: undefined,
              denied: workbenchQueries.document.isDenied(target),
            };
          }
        }
      : undefined,
    port.openSettingsArchive,
  );
  const inspectedEmployeeId = management?.inspectedEmployeeId;
  const workspaceId = workspace?.workspaceId;
  useLayoutEffect(() => {
    if (workspaceId && inspectedEmployeeId)
      return port.inspectEmployee?.({
        workspaceId,
        employeeInstanceId: inspectedEmployeeId,
      });
  }, [port.inspectEmployee, workspaceId, inspectedEmployeeId]);
  const panelMenuTriggerRef = useRef<HTMLButtonElement>(null);
  const openedFromPanelMenu = useRef(false);
  const mobileHidden = compact && collapsed;
  const mobilePage = compact && !collapsed;
  const showingDirectory = mobilePage && snapshot !== null;
  const onMobileDirectoryVisibilityChange =
    port.onMobileDirectoryVisibilityChange;
  useLayoutEffect(() => {
    if (!showingDirectory || !onMobileDirectoryVisibilityChange) return;
    onMobileDirectoryVisibilityChange(true);
    return () => onMobileDirectoryVisibilityChange(false);
  }, [onMobileDirectoryVisibilityChange, showingDirectory]);
  useEffect(() => {
    if (!mobilePage && openedFromPanelMenu.current) {
      openedFromPanelMenu.current = false;
      if (mobileHidden && activePanelId !== null)
        panelMenuTriggerRef.current?.focus();
    }
  }, [mobilePage, mobileHidden, activePanelId]);
  if (!snapshot) return null;
  const archive = management?.archive ?? snapshot.archive;
  const creation = port.createEmployee;
  const openArchive = management?.openArchive ?? port.openArchive;
  const openDetails = management?.openDetails ?? snapshot.tree.onDetails;
  return (
    <>
      <ChatSidebarFrame
        archive={archive}
        archiveInSettings={Boolean(port.openSettingsArchive)}
        employeeArchiveOpen={
          management?.showArchive ?? snapshot.employeeArchiveOpen
        }
        collapsed={collapsed}
        overlay={mobilePage}
        mobileHidden={mobileHidden}
        mobilePage={mobilePage}
        style={{ height: '100%' }}
        onCollapsedChange={() => {
          if (mobilePage) cancelAutomationsNavigation?.();
          ctx.layout.toggleSidebar();
        }}
        onCreateEmployee={
          workspace?.writable !== false
            ? () => {
                cancelAutomationsNavigation?.();
                if (typeof creation === 'function') return creation();
                if (collapsed) ctx.layout.toggleSidebar();
                setCreating(true);
              }
            : undefined
        }
        onOpenArchive={
          openArchive
            ? () => {
                cancelAutomationsNavigation?.();
                openArchive();
              }
            : undefined
        }
        onOpenAutomations={
          port.openAutomations ??
          (standaloneSchedules
            ? () => {
                if (hasSchedules())
                  ctx.layout.selectPanel(
                    'schedules' as Parameters<typeof ctx.layout.selectPanel>[0],
                  );
              }
            : undefined)
        }
        automationsActive={activePanelId === 'schedules'}
        onOpenEmployeeMarket={
          port.employeeMarket && port.management
            ? () => {
                cancelAutomationsNavigation?.();
                ctx.layout.selectPanel(employeeMarketPanel);
              }
            : undefined
        }
        employeeMarketActive={activePanelId === employeeMarketPanel}
        onPrefetchEmployeeMarket={port.prefetchEmployeeMarket}
        onOpenVocationalSkills={openManagement}
        onPrefetchVocationalSkills={port.prefetchVocationalSkills}
        vocationalSkillsActive={activePanelId === port.vocationalSkillsPanel}
        employeeTree={
          mobileHidden ? null : (
            <>
              {snapshot.error && (
                <StatusNotice tone="danger">{snapshot.error}</StatusNotice>
              )}
              {(management?.actionError || management?.order?.notice) && (
                <StatusNotice tone="danger">
                  {management.actionError || management.order?.notice}
                </StatusNotice>
              )}
              {management?.archive.error && (
                <StatusNotice tone="danger">
                  {management.archive.error}
                </StatusNotice>
              )}
              <EmployeeSidebarView
                {...snapshot.tree}
                archive={archive}
                directoryPages={management?.directoryPages}
                collapsed={collapsed}
                renderSessionLeading={(id) => {
                  const sessionId = snapshot.nativeSessionIds?.get(id);
                  if (sessionId)
                    return renderSlot('sidebar.session.row.leading', {
                      sessionId,
                    });
                }}
                showSelection={
                  activePanelId === null ||
                  activePanelId === employeeHistoryLoadingPanel ||
                  !!snapshot.tree.pendingEmployeeAssignmentId
                }
                onDetails={
                  openDetails
                    ? (id, returnFocus) => {
                        cancelAutomationsNavigation?.();
                        openDetails(id, returnFocus);
                      }
                    : undefined
                }
                onRename={
                  management &&
                  ((id, opener) => {
                    cancelAutomationsNavigation?.();
                    management.openRename(id, opener);
                  })
                }
                onArchiveEmployee={
                  management &&
                  ((id, opener) => {
                    cancelAutomationsNavigation?.();
                    void management.openArchiveConfirmation(id, opener);
                  })
                }
                order={management?.order}
                onNewSession={(id) => {
                  if (!mobilePage && !snapshot.tree.pendingEmployeeAssignmentId)
                    closePanel();
                  archive?.setFilter('default');
                  snapshot.tree.onNewSession(
                    id,
                    mobilePage ? keepMobileSidebarOpen() : undefined,
                  );
                }}
                onSelectSession={(id) => {
                  const selection = snapshot.tree.onSelectSession(
                    id,
                    keepMobileSidebarOpen(),
                  );
                  if (selection) return selection;
                  if (ctx.layout.panelInfo.getSnapshot().activePanelId !== null)
                    closePanel();
                  else closeMobile();
                }}
                onEmployeeNavigate={(id) => {
                  closePanel();
                  snapshot.tree.onEmployeeNavigate(id);
                }}
              />
            </>
          )
        }
        settings={renderSlot(
          'sidebar.settings',
          { wide: !collapsed },
          {
            fallback: port.signal && (
              <SettingsSlotFallback
                collapsed={collapsed}
                signal={port.signal}
              />
            ),
          },
        )}
      />
      {compact &&
        activePanelId !== null &&
        activePanelId !== employeeMarketPanel &&
        activePanelId !== employeeNewSessionPendingPanel &&
        activePanelId !== port.vocationalSkillsPanel &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className={mobileCss.panelMenuBar}
            hidden={!mobileHidden}
            inert={!mobileHidden || undefined}
            aria-hidden={!mobileHidden || undefined}
          >
            <Button
              ref={panelMenuTriggerRef}
              size="sm"
              variant="ghost"
              type="button"
              className={mobileCss.menuButton}
              aria-label="展开侧边栏"
              onClick={() => {
                openedFromPanelMenu.current = true;
                ctx.layout.toggleSidebar();
              }}
            >
              <MobileMenuGlyph />
            </Button>
          </div>,
          document.body,
        )}
      {management?.overlays}
      {creating && typeof creation !== 'function' && (
        <EmployeeCreationDialog
          creation={creation}
          onClose={() => setCreating(false)}
          onCreated={closePanel}
        />
      )}
    </>
  );
});

/** Registers only after the real owner port and native layout are available. */
export function apply(ctx: Context) {
  ctx.inject(['allriceEmployeeSidebar', 'layout'], (scope) => {
    scope.slots.inject('conversation.header.leading', () =>
      scope.slots.register(
        { name: 'conversation.header.leading', priority: -100 },
        function MobileSidebarMenuTrigger() {
          const compact = useSyncExternalStore(
            subscribeCompact,
            compactSnapshot,
            () => false,
          );
          if (!compact) return null;
          return (
            <MobileSidebarButton onOpen={() => scope.layout.toggleSidebar()} />
          );
        },
      ),
    );
    scope.slots.inject('sidebar', () =>
      registerEmployeeSlotView<
        SidebarOwnerProps & PropsRenderSlots<SidebarSlots>
      >(
        scope,
        (View) =>
          scope.slots.register(
            {
              name: 'sidebar',
              priority: -100,
              children: {
                'sidebar.settings': { kind: 'single', scope: 'root' },
                'sidebar.session.row.leading': { kind: 'list', scope: 'root' },
              },
            },
            View,
          ),
        (props) => <EmployeeSidebar {...props} ctx={scope} />,
        { createElement, useSyncExternalStore },
        flushSync,
      ),
    );
  });
}

function EmployeeCreationDialog({
  creation,
  onClose,
  onCreated,
}: {
  creation: PersonalCreation;
  onClose(): void;
  onCreated?(): void;
}) {
  const [created, setCreated] = useState(false);
  useEffect(() => {
    if (!created) return;
    const root = document.documentElement;
    const close = () => {
      if (window === window.parent || root.inert) onClose();
    };
    const observer = new MutationObserver(close);
    observer.observe(root, { attributes: true, attributeFilter: ['inert'] });
    close();
    return () => observer.disconnect();
  }, [created, onClose]);
  return (
    <EmployeeCreateDialog
      {...creation}
      personal
      onClose={onClose}
      onCreated={(instance) => {
        onCreated?.();
        creation.onCreated(instance);
        setCreated(true);
      }}
    />
  );
}

/** Called by the authenticated owner plugin in its own Cordis lifetime. */
export function bindEmployeeSidebar(
  ctx: Context,
  port: EmployeeSidebarPort,
  hub?: EmployeeWorkbenchQueryHub,
) {
  const { management, createEmployee } = port;
  if (!management || !port.employeeMarket) {
    ctx.provide('allriceEmployeeSidebar', port);
    return;
  }
  const currentWorkspace = () => port.getSnapshot()?.tree.workspace;
  let standaloneCatalog:
    | {
        key: string;
        controller: AbortController;
        query: WorkbenchQueryScope;
      }
    | undefined;
  function catalogQuery(workspaceId: string) {
    if (
      management?.lifetime?.aborted ||
      hub?.document.isDenied({ workspaceId })
    )
      return;
    if (hub) {
      try {
        return hub.openWorkspaceScope(workspaceId, 'employee-market');
      } catch {
        return undefined;
      }
    }
    const workspace = currentWorkspace();
    if (workspace?.workspaceId !== workspaceId || !workspace.viewerId) return;
    // Standalone authenticated owners can expose Market without a workbench hub.
    const key = JSON.stringify([
      management?.scopeId,
      management?.headers['x-allrice-expected-session-id'],
      workspace.organizationId,
      workspace.viewerId,
      workspaceId,
    ]);
    if (standaloneCatalog?.key === key) return standaloneCatalog.query;
    standaloneCatalog?.controller.abort();
    const controller = new AbortController();
    const signal = management?.lifetime
      ? AbortSignal.any([controller.signal, management.lifetime])
      : controller.signal;
    const document = createWorkbenchQueryDocument(
      {
        documentGeneration: crypto.randomUUID(),
        organizationId: workspace.organizationId,
        personId: workspace.viewerId,
      },
      signal,
    );
    const query = document.openWorkspaceScope(
      { workspaceId, moduleId: 'employee-market' },
      signal,
    );
    standaloneCatalog = { key, controller, query };
    return query;
  }
  const prefetchEmployeeMarket = () => {
    const workspaceId = currentWorkspace()?.workspaceId;
    if (workspaceId)
      void catalogQuery(workspaceId)
        ?.prefetch(employeeMarketCatalogRead(workspaceId, management))
        .catch(() => {});
  };
  ctx.provide('allriceEmployeeSidebar', { ...port, prefetchEmployeeMarket });
  ctx.effect(() => {
    const rosterKey = (workspace: ReturnType<typeof currentWorkspace>) =>
      workspace &&
      JSON.stringify([
        workspace.workspaceId,
        workspace.writable,
        workspace.materialsScienceEnabled,
        employeeChoices(workspace).map(employeeChoiceId).sort(),
      ]);
    let observedWorkspace = currentWorkspace();
    let observedScope = management.scopeId;
    let fingerprint = rosterKey(observedWorkspace);
    const refresh = () => {
      const workspaceId = currentWorkspace()?.workspaceId;
      if (workspaceId)
        void catalogQuery(workspaceId)
          ?.revalidateResource('catalog', { refetchType: 'active' })
          .catch(() => {});
    };
    const offDirectory = port.subscribe(() => {
      const workspace = currentWorkspace();
      const scopeId = management.scopeId;
      const renewed = scopeId !== observedScope;
      if (workspace === observedWorkspace && !renewed) return;
      const previousWorkspace = observedWorkspace;
      observedWorkspace = workspace;
      observedScope = scopeId;
      if (
        renewed ||
        previousWorkspace?.workspaceId !== workspace?.workspaceId
      ) {
        standaloneCatalog?.controller.abort();
        standaloneCatalog = undefined;
      }
      if (renewed && previousWorkspace)
        catalogQuery(previousWorkspace.workspaceId)?.evictResource('catalog', {
          excludeParams: [scopeId],
        });
      if (
        renewed &&
        workspace &&
        workspace.workspaceId !== previousWorkspace?.workspaceId
      )
        catalogQuery(workspace.workspaceId)?.evictResource('catalog', {
          excludeParams: [scopeId],
        });
      const next = rosterKey(workspace);
      if (fingerprint && next && fingerprint !== next) refresh();
      fingerprint = next;
    });
    const offIndustry = subscribeIndustryPackChanges(
      refresh,
      management.lifetime,
    );
    window.addEventListener('focus', refresh);
    return () => {
      offDirectory();
      offIndustry();
      standaloneCatalog?.controller.abort();
      window.removeEventListener('focus', refresh);
    };
  });
  ctx.slots.inject('main', () =>
    ctx.slots.register(
      { name: 'main', key: employeeMarketPanel },
      function EmployeeMarketPanel() {
        const snapshot = useSyncExternalStore(port.subscribe, port.getSnapshot);
        const [creating, setCreating] = useState(false);
        const workspace = snapshot?.tree.workspace;
        if (!workspace?.viewerId || management.lifetime?.aborted) return null;
        const query = catalogQuery(workspace.workspaceId);
        if (!query) return null;
        return (
          <>
            <EmployeeMarket
              key={management.scopeId + '/' + workspace.workspaceId}
              workspaceId={workspace.workspaceId}
              organizationId={workspace.organizationId}
              viewerId={workspace.viewerId}
              catalogQuery={query}
              materialsScienceEnabled={workspace.materialsScienceEnabled}
              writable={workspace.writable}
              management={management}
              onCreateEmployee={() => {
                if (typeof createEmployee === 'function') createEmployee();
                else setCreating(true);
              }}
              onBack={() => ctx.layout.selectPanel(null)}
            />
            {creating && typeof createEmployee !== 'function' && (
              <EmployeeCreationDialog
                creation={createEmployee}
                onClose={() => setCreating(false)}
                onCreated={() => ctx.layout.selectPanel(null)}
              />
            )}
          </>
        );
      },
    ),
  );
}

/** Keep the seat painted while native access is being re-established. */
function SettingsSlotFallback({
  collapsed,
  signal,
}: {
  collapsed: boolean;
  signal: AbortSignal;
}) {
  const live = useSyncExternalStore(
    (listener) => {
      signal.addEventListener('abort', listener, { once: true });
      return () => signal.removeEventListener('abort', listener);
    },
    () => !signal.aborted,
  );
  return live ? (
    <SidebarSettingsTrigger collapsed={collapsed} expanded={false} fallback />
  ) : null;
}

/** Native SettingsRoot supplies the row and the authoritative open/state. */
export function AllRiceSettingsLauncher({
  wide,
  settingsOpen,
  openSettings,
}: SettingsLauncherOwnerProps) {
  const button = (
    <SidebarSettingsButton
      collapsed={!wide}
      expanded={settingsOpen}
      onOpen={openSettings}
    />
  );
  return wide ? (
    <div className={mobileCss.nativeSettingsLauncher}>{button}</div>
  ) : (
    button
  );
}

export { ChatSidebarFrame, EmployeeSidebarView, SidebarSettingsTrigger };
export { EmployeeClientNavigation } from './employee-client.mjs';
