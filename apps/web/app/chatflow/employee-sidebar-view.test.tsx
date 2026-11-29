import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { Session, Workspace } from './chatflow-types';
import { EmployeeSidebarView } from './employee-sidebar-view';

it.each([true, false])(
  'preserves the active session preview with selection styling set to %s',
  (showSelection) => {
    const sessions: Session[] = Array.from({ length: 8 }, (_, index) => ({
      id: `thread-${index}`,
      title: `会话 ${index}`,
      employeeAssignmentId: 'employee',
      employeeVersionId: 'version',
      updatedAt: new Date(
        Date.UTC(2026, 10, 28, 0, 0, 8 - index),
      ).toISOString(),
      visibility: 'private',
      archivedAt: null,
    }));
    const workspace: Workspace = {
      organizationId: 'org',
      workspaceId: 'workspace',
      viewerId: 'viewer',
      canAdminister: false,
      employeeProfiles: [],
      sessionModels: [],
      employees: [
        {
          id: 'employee',
          employeeId: 'employee',
          isDefault: true,
          currentVersion: { id: 'version', manifest: { name: '员工' } },
          versions: [],
        },
      ],
      sessions,
    };
    const html = renderToStaticMarkup(
      <EmployeeSidebarView
        workspace={workspace}
        sessions={sessions}
        activeId="thread-7"
        showSelection={showSelection}
        collapsed={false}
        onSelectSession={() => {}}
      />,
    );
    const activeRow = html.match(/data-row-key="session:thread-7"[^>]+/)?.[0];
    expect(activeRow).toContain(`aria-selected="${showSelection}"`);
    expect(html.includes('data-active="true"')).toBe(showSelection);
  },
);
