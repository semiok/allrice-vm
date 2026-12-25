import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { EmployeeMarket } from '../app/chatflow/employee-market';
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
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [scopeId, setScopeId] = useState(() => crypto.randomUUID());
  const [version, setVersion] = useState(0);
  const [market, setMarket] = useState(true);
  const [sidebar, setSidebar] = useState(innerWidth > 767);
  const refresh = () => setVersion((value) => value + 1);
  useEffect(() => {
    const refreshDirectory = () => setVersion((value) => value + 1);
    const switchSession = () => setScopeId(crypto.randomUUID());
    window.addEventListener('fixture-directory-changed', refreshDirectory);
    window.addEventListener('fixture-order-session-changed', switchSession);
    return () => {
      window.removeEventListener('fixture-directory-changed', refreshDirectory);
      window.removeEventListener(
        'fixture-order-session-changed',
        switchSession,
      );
    };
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
  const owner = {
    scopeId,
    headers: {},
    onDirectoryChanged: refresh,
    onEmployeeChanged: refresh,
    onSessionChanged() {},
  };
  const management = useEmployeeSidebarManagement(workspace, owner);
  if (!workspace?.viewerId) return <p>读取工作区</p>;
  return (
    <main className="fixture" data-sidebar={sidebar}>
      {sidebar && (
        <aside aria-label="工作台侧栏">
          <button
            type="button"
            onClick={() => {
              setMarket(true);
              if (innerWidth < 768) setSidebar(false);
            }}
          >
            员工市场
          </button>
          <button type="button" onClick={management?.openArchive}>
            查看归档
          </button>
          <p>我的员工</p>
          {management?.order?.notice && (
            <p role="status">{management.order.notice}</p>
          )}
          {management?.actionError && (
            <p role="alert">{management.actionError}</p>
          )}
          <EmployeeSidebarView
            workspace={workspace}
            sessions={workspace.sessions}
            collapsed={false}
            activeId={null}
            onSelectSession={() => {}}
            onDetails={management?.openDetails}
            onRename={management?.openRename}
            onArchiveEmployee={management?.openArchiveConfirmation}
            order={management?.order}
          />
        </aside>
      )}
      {market ? (
        <EmployeeMarket
          workspaceId={workspace.workspaceId}
          organizationId={workspace.organizationId}
          viewerId={workspace.viewerId}
          materialsScienceEnabled={workspace.materialsScienceEnabled}
          writable={workspace.writable}
          management={owner}
          rosterFingerprint={workspace.employees
            .map(({ instanceId }) => instanceId)
            .sort()
            .join(',')}
          onBack={() => setMarket(false)}
        />
      ) : (
        <button type="button" onClick={() => setSidebar(!sidebar)}>
          切换侧栏
        </button>
      )}
      {management?.overlays}
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<Page />);
