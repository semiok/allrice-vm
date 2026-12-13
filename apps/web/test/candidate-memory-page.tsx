import { useState } from 'react';
// Isolated hosts only. Memory reads and writes use the real HTTP routes.
import { createRoot } from 'react-dom/client';
import { EmployeeMemoryView } from '../app/runtime-console/employee-memory-view';
import { EmployeeDetailsModal } from '../app/chatflow/employee-details-modal';
import { EmployeeMemoryEntry } from '../app/chatflow/employee-memory-entry';
import '../app/dsh-upstream/design-platform.css';
import '../app/dsh-upstream/base.css';
import '../app/dsh-upstream/scrollbar.css';
import '@allrice/ui/tokens.css';
import '../app/styles/base.css';
import '@allrice/ui/styles.css';

type Fixture = {
  ownerId: string;
  loginSessionId: string;
  organizationId: string;
  workspaceId: string;
  otherWorkspaceId: string;
  otherInstanceId: string;
  assignmentId: string;
};
function App({ fixture }: { fixture: Fixture }) {
  const [workspaceId, setWorkspace] = useState(fixture.workspaceId);
  const instanceId =
    workspaceId === fixture.workspaceId
      ? (new URLSearchParams(location.search).get('instance') ??
        fixture.assignmentId)
      : fixture.otherInstanceId;
  const query = new URLSearchParams(location.search);
  const headers = {
    'x-allrice-organization-id': fixture.organizationId,
    'x-allrice-workspace-id': workspaceId,
  };
  if (query.get('host') === 'admin')
    return (
      <main style={{ maxWidth: 900, margin: '0 auto', padding: 16 }}>
        <EmployeeMemoryView
          organizationId={fixture.organizationId}
          ownerId={fixture.ownerId}
          instanceId={fixture.assignmentId}
        />
      </main>
    );
  return (
    <main
      style={{
        width: '100%',
        maxWidth: query.has('instance') ? 440 : 900,
        height: query.has('instance') ? '100dvh' : undefined,
        margin: '0 auto',
      }}
    >
      {!query.has('instance') && (
        <button
          type="button"
          onClick={() => setWorkspace(fixture.otherWorkspaceId)}
        >
          切换测试工作区
        </button>
      )}
      <EmployeeDetailsModal
        ariaLabel="员工详情"
        title="AI 员工详情"
        onClose={() => {}}
        closeDisabled={false}
        focusEditor={false}
        size="default"
      >
        <EmployeeMemoryEntry
          scopeId={workspaceId}
          workspaceId={workspaceId}
          instanceId={instanceId}
          name="Rice"
          headers={{
            ...headers,
            'x-allrice-expected-session-id': fixture.loginSessionId,
          }}
        />
      </EmployeeDetailsModal>
    </main>
  );
}
void fetch('/fixture')
  .then((response) => response.json())
  .then((fixture) => {
    createRoot(document.getElementById('root')!).render(
      <App fixture={fixture} />,
    );
  });
