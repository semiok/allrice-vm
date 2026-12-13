// The 4.0 sidebar management entry with synthetic employee selection and HTTP.
import { createRoot } from 'react-dom/client';
import { useEmployeeSidebarManagement } from '../app/chatflow/4.0/employee-sidebar-management';
import type { Workspace } from '../app/chatflow/chatflow-types';
import { setAppearance } from '../lib/theme/appearance';
import '../app/dsh-upstream/design-platform.css';
import '../app/dsh-upstream/base.css';
import '../app/dsh-upstream/scrollbar.css';
import '@allrice/ui/tokens.css';
import '../app/styles/base.css';
import '@allrice/ui/styles.css';

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const viewerId = id(5);
const workspace: Workspace = {
  organizationId: id(3),
  workspaceId: id(4),
  viewerId,
  employees: [],
  sessions: [],
  employeeProfiles: [],
  sessionModels: [],
  canAdminister: false,
};
const management = {
  scopeId: viewerId,
  headers: {
    'x-allrice-workspace-id': workspace.workspaceId,
    'x-allrice-organization-id': workspace.organizationId,
    'x-allrice-expected-viewer-id': viewerId,
  },
  onEmployeeChanged() {},
  onSessionChanged() {},
};
setAppearance(
  new URLSearchParams(location.search).get('theme') === 'dark'
    ? 'dark'
    : 'light',
);

function Page() {
  const sidebar = useEmployeeSidebarManagement(workspace, management);
  return (
    <main>
      <button
        type="button"
        onClick={(event) => sidebar?.openDetails(id(7), event.currentTarget)}
      >
        查看Rice详情
      </button>
      <button
        type="button"
        onClick={(event) => sidebar?.openDetails(id(17), event.currentTarget)}
      >
        查看流程哥详情
      </button>
      {sidebar?.overlays}
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<Page />);
