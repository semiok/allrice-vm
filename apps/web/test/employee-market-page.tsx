import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createWorkbenchQueryDocument } from '@allrice/ui/workbench';
import { createRoot } from 'react-dom/client';
import {
  EmployeeMarket,
  employeeMarketCatalogRead,
} from '../app/chatflow/employee-market';
import { ChatSidebarFrame } from '../app/chatflow/chat-sidebar-frame';
import { EmployeeCreateDialog } from '../app/chatflow/employee-create-dialog';
import { SidebarSettingsButton } from '../app/chatflow/sidebar-settings-trigger';
import { EmployeeSidebarView } from '../app/chatflow/employee-sidebar-view';
import { useEmployeeSidebarManagement } from '../app/chatflow/4.0/employee-sidebar-management';
import type { Workspace } from '../app/chatflow/chatflow-types';
import { applyTheme } from '../lib/theme/theme';
import '../app/dsh-upstream/design-platform.css';
import '../app/dsh-upstream/base.css';
import '../app/dsh-upstream/scrollbar.css';
import '@allrice/ui/tokens.css';
import '../app/styles/base.css';
import '@allrice/ui/styles.css';
import '../app/styles/sidebar-palette.css';

const parameters = new URLSearchParams(location.search);
applyTheme(parameters.get('theme') === 'dark' ? 'dark' : 'light');

function Page() {
  const [workspace, setWorkspace] = useState<
    (Workspace & { loginSessionId: string }) | null
  >(null);
  const [version, setVersion] = useState(0);
  const [market, setMarket] = useState(parameters.get('market') !== 'closed');
  const [creating, setCreating] = useState(false);
  const [sidebar, setSidebar] = useState(innerWidth > 767);
  const [collapsed, setCollapsed] = useState(false);
  const refresh = useCallback(() => setVersion((value) => value + 1), []);
  useEffect(() => {
    const refreshDirectory = () => setVersion((value) => value + 1);
    window.addEventListener('fixture-directory-changed', refreshDirectory);
    return () =>
      window.removeEventListener('fixture-directory-changed', refreshDirectory);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void fetch('/fixture-directory', { signal: controller.signal })
      .then((response) => response.json())
      .then((workspace) => {
        if (!controller.signal.aborted) setWorkspace(workspace);
      })
      .catch((error) => {
        if (!controller.signal.aborted) throw error;
      });
    return () => controller.abort();
  }, [version]);
  const { organizationId, workspaceId, viewerId, loginSessionId } =
    workspace ?? {};
  const access = useMemo(() => {
    if (!organizationId || !workspaceId || !viewerId || !loginSessionId) return;
    const lifetime = new AbortController();
    const queries = createWorkbenchQueryDocument(
      {
        documentGeneration: loginSessionId,
        organizationId,
        personId: viewerId,
      },
      lifetime.signal,
    );
    return {
      lifetime,
      query: queries.openWorkspaceScope(
        { workspaceId, moduleId: 'employee-market' },
        lifetime.signal,
      ),
    };
  }, [organizationId, workspaceId, viewerId, loginSessionId]);
  useEffect(() => () => access?.lifetime.abort(), [access]);
  const owner = useMemo(
    () => ({
      scopeId: loginSessionId ?? '',
      headers: {
        'x-allrice-expected-session-id': loginSessionId ?? '',
      },
      lifetime: access?.lifetime.signal,
      onDirectoryChanged: refresh,
      onEmployeeChanged: refresh,
      onSessionChanged() {},
    }),
    [access, loginSessionId, refresh],
  );
  const roster = JSON.stringify([
    workspace?.materialsScienceEnabled,
    workspace?.employees.map(({ instanceId }) => instanceId).sort(),
  ]);
  const previousRoster = useRef({ access, roster });
  useEffect(() => {
    const previous = previousRoster.current;
    previousRoster.current = { access, roster };
    if (access && previous.access === access && previous.roster !== roster)
      void access.query.revalidateResource('catalog').catch(() => {});
  }, [access, roster]);
  const prefetch = useCallback(() => {
    if (workspaceId)
      void access?.query
        .prefetch(employeeMarketCatalogRead(workspaceId, owner))
        .catch(() => {});
  }, [access, workspaceId, owner]);
  const management = useEmployeeSidebarManagement(workspace, owner);
  if (!workspace?.viewerId) return <p>读取工作区</p>;
  const createEmployee =
    workspace.writable !== false ? () => setCreating(true) : undefined;
  return (
    <main className="fixture" data-sidebar={sidebar} data-collapsed={collapsed}>
      {sidebar && (
        <aside aria-label="工作台侧栏">
          <ChatSidebarFrame
            style={{ height: '100%' }}
            archive={management?.archive}
            employeeArchiveOpen={management?.showArchive}
            onOpenArchive={management?.openArchive}
            collapsed={collapsed}
            overlay={innerWidth < 768}
            mobilePage={innerWidth < 768}
            employeeMarketActive={market}
            onCollapsedChange={(next) => {
              if (innerWidth < 768) setSidebar(false);
              else setCollapsed(next);
            }}
            onCreateEmployee={createEmployee}
            onPrefetchEmployeeMarket={prefetch}
            onOpenEmployeeMarket={() => {
              setMarket(true);
              if (innerWidth < 768) setSidebar(false);
            }}
            settings={
              <SidebarSettingsButton collapsed={collapsed} onOpen={() => {}} />
            }
            employeeTree={
              <>
                {management?.order?.notice && (
                  <p role="status">{management.order.notice}</p>
                )}
                {management?.actionError && (
                  <p role="alert">{management.actionError}</p>
                )}
                <EmployeeSidebarView
                  workspace={workspace}
                  sessions={workspace.sessions}
                  collapsed={collapsed}
                  activeId={null}
                  onSelectSession={() => {}}
                  onDetails={management?.openDetails}
                  onRename={management?.openRename}
                  onArchiveEmployee={management?.openArchiveConfirmation}
                  order={management?.order}
                />
              </>
            }
          />
        </aside>
      )}
      {market && access ? (
        <EmployeeMarket
          workspaceId={workspace.workspaceId}
          organizationId={workspace.organizationId}
          viewerId={workspace.viewerId}
          materialsScienceEnabled={workspace.materialsScienceEnabled}
          writable={workspace.writable}
          management={owner}
          catalogQuery={access.query}
          onCreateEmployee={createEmployee}
          onBack={() => setMarket(false)}
        />
      ) : (
        <button type="button" onClick={() => setSidebar(!sidebar)}>
          切换侧栏
        </button>
      )}
      {management?.overlays}
      {creating && (
        <EmployeeCreateDialog
          personal
          workspace={{
            organizationId: workspace.organizationId,
            workspaceId: workspace.workspaceId,
            viewerId: workspace.viewerId,
          }}
          headers={owner.headers}
          onClose={() => setCreating(false)}
          onCreated={() => {
            refresh();
            setCreating(false);
          }}
        />
      )}
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<Page />);
