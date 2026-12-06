import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ComponentType,
} from 'react';
import { flushSync } from 'react-dom';
import type { Context } from '@deepseek-ai/cordis';
import type { SidebarOwnerProps } from '@deepseek-ai/dsh-client-ui-layout/client';
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import type { SettingsLauncherOwnerProps } from '@deepseek-ai/dsh-client-ui-settings/client';
import type { SidebarNativeSessionId } from './employee-sidebar-status';
import {
  useEmployeeSidebarManagement,
  type EmployeeSidebarManagement,
} from '../../../apps/web/app/chatflow/4.0/employee-sidebar-management';
import { EmployeeCreateDialog } from '../../../apps/web/app/chatflow/employee-create-dialog';
import { ChatSidebarFrame } from '../../../apps/web/app/chatflow/chat-sidebar-frame';
import { EmployeeSidebarView } from '../../../apps/web/app/chatflow/employee-sidebar-view';
import {
  SidebarSettingsButton,
  SidebarSettingsTrigger,
} from '../../../apps/web/app/chatflow/sidebar-settings-trigger';
import '@allrice/ui/tokens.css';
import '../../../apps/web/app/styles/sidebar-palette.css';

const compactQuery = '(max-width: 760px)';
const compactSnapshot = () => window.matchMedia(compactQuery).matches;
const subscribeCompact = (listener: () => void) => {
  const media = window.matchMedia(compactQuery);
  media.addEventListener('change', listener);
  return () => media.removeEventListener('change', listener);
};

type Tree = ComponentProps<typeof EmployeeSidebarView>;
type SidebarSlots = 'sidebar.settings' | 'sidebar.session.row.leading';
type Frame = ComponentProps<typeof ChatSidebarFrame>;
type PersonalCreation = Omit<
  Extract<ComponentProps<typeof EmployeeCreateDialog>, { personal: true }>,
  'personal' | 'onClose'
>;

/** Business projection and operations supplied by the authenticated AllRice owner. */
export interface EmployeeSidebarSnapshot {
  tree: Omit<Tree, 'collapsed' | 'onVisibleSessionsChange' | 'archive'> &
    Required<Pick<Tree, 'onNewSession' | 'onEmployeeNavigate'>>;
  nativeSessionIds?: ReadonlyMap<string, SidebarNativeSessionId>;
  archive?: NonNullable<Frame['archive']>;
  employeeArchiveOpen?: boolean;
  settingsOpen: boolean;
  /** Existing owner failure. Absence means no navigation error is being shown. */
  error?: string;
}

export interface EmployeeSidebarPort {
  getSnapshot: () => EmployeeSidebarSnapshot | null;
  subscribe: (listener: () => void) => () => void;
  createEmployee: (() => void) | PersonalCreation;
  openArchive?: () => void;
  vocationalSkillsPanel?: Parameters<Context['layout']['selectPanel']>[0];
  EmployeePlugins?: ComponentType<{
    workspaceId: string;
    employeeInstanceId: string;
    onOpened: () => void;
    openManagement: () => void;
  }>;
  management?: EmployeeSidebarManagement;
  /** MET-279 supplies the employee settings surface; never an admin route. */
  openEmployeeSettings: () => void;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    allriceEmployeeSidebar: EmployeeSidebarPort;
  }
}

/** The owner must supply live commands. No product fixture/default port exists. */
export function EmployeeSidebar({
  ctx,
  collapsed,
  renderSlot,
}: SidebarOwnerProps & PropsRenderSlots<SidebarSlots> & { ctx: Context }) {
  const port = ctx.allriceEmployeeSidebar;
  const snapshot = useSyncExternalStore(port.subscribe, port.getSnapshot);
  const panel = useSyncExternalStore(
    ctx.layout.panelInfo.subscribe,
    ctx.layout.panelInfo.getSnapshot,
  );
  const compact = useSyncExternalStore(
    subscribeCompact,
    compactSnapshot,
    () => false,
  );
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState(false);
  const sidebarCollapsed = useRef(collapsed);
  const sidebarRevision = useRef(0);
  useLayoutEffect(() => {
    sidebarCollapsed.current = collapsed;
    sidebarRevision.current++;
  }, [collapsed, compact]);
  useEffect(() => {
    if (!created) return;
    const root = document.documentElement;
    const close = () => {
      if (window === window.parent || root.inert) {
        setCreating(false);
        setCreated(false);
      }
    };
    const observer = new MutationObserver(close);
    observer.observe(root, { attributes: true, attributeFilter: ['inert'] });
    close();
    return () => observer.disconnect();
  }, [created]);
  // Close the native panel even when the owner keeps the current session.
  const closePanel = () => {
    if (ctx.layout.panelInfo.getSnapshot().activePanelId !== null)
      ctx.layout.selectPanel(null);
  };
  const closeMobile = () => {
    if (compactSnapshot() && !sidebarCollapsed.current)
      ctx.layout.toggleSidebar();
  };
  const openManagement = port.vocationalSkillsPanel
    ? () => {
        ctx.layout.selectPanel(port.vocationalSkillsPanel!);
        closeMobile();
      }
    : undefined;
  const EmployeePlugins = port.EmployeePlugins;
  const workspace = snapshot?.tree.workspace;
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
  );
  if (!snapshot) return null;
  const archive = management?.archive ?? snapshot.archive;
  const creation = port.createEmployee;
  return (
    <>
      <ChatSidebarFrame
        archive={archive}
        employeeArchiveOpen={
          management?.showArchive ?? snapshot.employeeArchiveOpen
        }
        collapsed={collapsed}
        overlay={compact && !collapsed}
        style={{ height: '100%' }}
        onCollapsedChange={() => ctx.layout.toggleSidebar()}
        onCreateEmployee={
          typeof creation === 'function'
            ? creation
            : () => {
                if (collapsed) ctx.layout.toggleSidebar();
                setCreating(true);
              }
        }
        onOpenArchive={management?.openArchive ?? port.openArchive}
        onOpenAutomations={() => {
          ctx.layout.selectPanel(
            'schedules' as Parameters<typeof ctx.layout.selectPanel>[0],
          );
          closeMobile();
        }}
        automationsActive={panel.activePanelId === 'schedules'}
        onOpenVocationalSkills={openManagement}
        vocationalSkillsActive={
          panel.activePanelId === port.vocationalSkillsPanel
        }
        employeeTree={
          <>
            {snapshot.error && <p role="alert">{snapshot.error}</p>}
            {management?.archive.error && (
              <p role="alert">{management.archive.error}</p>
            )}
            <EmployeeSidebarView
              {...snapshot.tree}
              archive={archive}
              collapsed={collapsed}
              renderSessionLeading={(id) => {
                const sessionId = snapshot.nativeSessionIds?.get(id);
                if (sessionId)
                  return renderSlot('sidebar.session.row.leading', {
                    sessionId,
                  });
              }}
              showSelection={panel.activePanelId === null}
              onDetails={management?.openDetails ?? snapshot.tree.onDetails}
              onNewSession={(id) => {
                closePanel();
                archive?.setFilter('default');
                snapshot.tree.onNewSession(id);
                closeMobile();
              }}
              onSelectSession={(id) => {
                const revision = sidebarRevision.current;
                const selection = snapshot.tree.onSelectSession(id);
                if (!selection) {
                  closePanel();
                  closeMobile();
                  return;
                }
                return selection.then((opened) => {
                  if (opened && sidebarRevision.current === revision)
                    closeMobile();
                  return opened;
                });
              }}
              onEmployeeNavigate={(id) => {
                closePanel();
                snapshot.tree.onEmployeeNavigate(id);
              }}
            />
          </>
        }
        settings={renderSlot('sidebar.settings', { wide: !collapsed })}
      />
      {management?.overlays}
      {creating && typeof creation !== 'function' && (
        <EmployeeCreateDialog
          {...creation}
          personal
          onClose={() => setCreating(false)}
          onCreated={(instance) => {
            closePanel();
            creation.onCreated(instance);
            setCreated(true);
          }}
        />
      )}
    </>
  );
}

/** Registers only after the real owner port and native layout are available. */
export function apply(ctx: Context) {
  ctx.inject(['allriceEmployeeSidebar', 'layout'], (scope) => {
    scope.slots.inject('sidebar', () => {
      const lifetime = new AbortController();
      const current = () => !lifetime.signal.aborted;
      const subscribe = (changed: () => void) => {
        lifetime.signal.addEventListener('abort', changed, { once: true });
        return () => lifetime.signal.removeEventListener('abort', changed);
      };
      function RegisteredSidebar(
        props: SidebarOwnerProps & PropsRenderSlots<SidebarSlots>,
      ) {
        const mounted = useSyncExternalStore(subscribe, current);
        return mounted ? <EmployeeSidebar {...props} ctx={scope} /> : null;
      }
      const remove = scope.slots.register(
        {
          name: 'sidebar',
          priority: -100,
          children: {
            'sidebar.settings': { kind: 'single', scope: 'root' },
            'sidebar.session.row.leading': { kind: 'list', scope: 'root' },
          },
        },
        RegisteredSidebar,
      );
      return () => {
        // The native SettingsRoot and its modal must leave React before the
        // renderer revokes the parent registration and its renderSlot closures.
        flushSync(() => lifetime.abort());
        remove();
      };
    });
  });
}

/** Called by the authenticated owner plugin in its own Cordis lifetime. */
export function bindEmployeeSidebar(ctx: Context, port: EmployeeSidebarPort) {
  ctx.provide('allriceEmployeeSidebar', port);
}

/** Native SettingsRoot supplies the row and the authoritative open/state. */
export function AllRiceSettingsLauncher({
  wide,
  settingsOpen,
  openSettings,
}: SettingsLauncherOwnerProps) {
  return (
    <SidebarSettingsButton
      collapsed={!wide}
      expanded={settingsOpen}
      onOpen={openSettings}
    />
  );
}

export { ChatSidebarFrame, EmployeeSidebarView, SidebarSettingsTrigger };
export { EmployeeClientNavigation } from './employee-client.mjs';
