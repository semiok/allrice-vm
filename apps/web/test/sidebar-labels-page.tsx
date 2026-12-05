import { createRoot } from 'react-dom/client';
import type {
  Employee,
  Session,
  Workspace,
  WorkspaceFile,
} from '../app/chatflow/chatflow-types';
import { DeliverableVersionHistoryDialog } from '../app/chatflow/deliverable-version-history-dialog';
import { EmployeeCreateDialog } from '../app/chatflow/employee-create-dialog';
import { EmployeeSidebar } from '../app/chatflow/employee-sidebar';
import { SessionReferencePicker } from '../app/chatflow/session-reference-picker';
import { WorkbenchEntries } from '../app/chatflow/workbench-modules';
import { applyTheme } from '../lib/theme/theme';

/** Static props and a synthetic fetch only: no server, database, device or model. */
const noop = () => {};
const params = new URLSearchParams(location.search);
// The runtime's own switch; the test serves the root layout's stylesheets.
applyTheme(params.get('theme') === 'dark' ? 'dark' : 'light');
// Empty answers for what the dialogs read when they open.
window.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(
    input instanceof Request ? input.url : String(input),
    location.href,
  );
  if (url.pathname === '/api/v1/sessions')
    return Response.json({ sessions: [], nextCursor: null });
  return Response.json({ error: 'not served here' }, { status: 404 });
}) as typeof fetch;

const employee = (id: string, name: string, isDefault: boolean): Employee => ({
  id,
  employeeId: id,
  isDefault,
  currentVersion: {
    id: `${id}-v1`,
    manifest: { name, description: `${name}负责整理资料并交付文件。` },
  },
  versions: [],
});
const minutesAgo = (n: number) =>
  new Date(Date.now() - n * 60_000).toISOString();
const session = (id: string, title: string, minutes: number): Session => ({
  id,
  title,
  employeeAssignmentId: 'rice',
  employeeVersionId: 'rice-v1',
  visibility: 'private',
  updatedAt: minutesAgo(minutes),
  archivedAt: null,
});
const sessions = [
  { ...session('weekly', '整理本周销售周报', 40), pinnedAt: minutesAgo(30) },
  session('budget', '核对十月预算', 26),
  session('notes', '会议纪要', 12),
];
if (params.has('long-title')) {
  sessions[0]!.title =
    '整理本周销售周报与重点客户跟进计划：核对各区域营收、预算和待办事项，并生成下周行动建议';
  sessions[1]!.title =
    'QuarterlyRevenueAndCustomerFollowUpReport_2026_11_AllRegions_FinalReview_NoSpaces';
}
const workspace: Workspace = {
  viewerId: 'viewer',
  organizationId: 'org',
  workspaceId: 'work',
  employees: [
    employee('rice', 'Rice', true),
    employee('writer', '文案助理', false),
  ],
  employeeProfiles: [],
  sessions,
  sessionModels: [],
  canAdminister: false,
};
// The second employee is open with no work yet, so its empty hint shows.
localStorage.setItem(
  'allrice.employee-tree.v1:org:work:viewer',
  JSON.stringify({ writer: true }),
);
const file = {
  id: 'file',
  fileName: '周报.docx',
} as WorkspaceFile;
const dialog = params.get('dialog');

createRoot(document.getElementById('root')!).render(
  <main style={{ minHeight: '100vh', background: 'var(--dsw-alias-bg-base)' }}>
    <header
      style={{ display: 'flex', justifyContent: 'flex-end', padding: 12 }}
    >
      <WorkbenchEntries
        counts={{ files: 1, materials: 0, experience: 0, workflow: 0 }}
        workflow={false}
        experience={false}
        open={false}
        onOpen={noop}
        onToggle={noop}
      />
    </header>
    {/* The sidebar paints --allrice-sidebar-bg through DSH's sidebar fill. */}
    <aside
      style={{
        width: 'min(280px, 100%)',
        background: 'var(--allrice-sidebar-bg)',
      }}
    >
      <EmployeeSidebar
        workspace={workspace}
        sessions={sessions}
        activeId={params.get('active') ?? 'budget'}
        collapsed={false}
        onSelectSession={noop}
        onPrepareSession={noop}
        onNewSession={noop}
        onDetails={noop}
      />
    </aside>
    {dialog === 'create' && (
      <EmployeeCreateDialog
        workspace={workspace}
        headers={{}}
        onClose={noop}
        onCreated={noop}
      />
    )}
    {dialog === 'reference' && (
      <SessionReferencePicker
        workspaceId="work"
        activeId="budget"
        headers={{}}
        selected={[]}
        onChange={noop}
        onClose={noop}
      />
    )}
    {dialog === 'versions' && (
      <DeliverableVersionHistoryDialog
        file={file}
        loading={false}
        versions={[]}
        onClose={noop}
      />
    )}
  </main>,
);
