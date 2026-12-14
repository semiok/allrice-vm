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

it('keeps a collapsed employee working while a child turn is active', () => {
  const employees = ['前台员工', '后台员工'].map((name) => ({
    id: name,
    employeeId: name,
    isDefault: name === '前台员工',
    currentVersion: { id: 'version', manifest: { name } },
    versions: [],
  }));
  const sessions: Session[] = employees.map(({ id }, index) => ({
    id: `thread-${index}`,
    employeeAssignmentId: id,
    employeeVersionId: 'version',
    title: `会话 ${index}`,
    visibility: 'private',
    archivedAt: null,
    updatedAt: '2026-12-14T00:00:00.000Z',
    runningSubagentCount: index,
  }));
  const html = renderToStaticMarkup(
    <EmployeeSidebarView
      workspace={{
        organizationId: 'org',
        workspaceId: 'workspace',
        viewerId: 'viewer',
        canAdminister: false,
        employeeProfiles: [],
        sessionModels: [],
        employees,
        sessions,
      }}
      sessions={sessions}
      activeId="thread-0"
      collapsed={false}
      onSelectSession={() => {}}
    />,
  );
  expect(html).toContain('aria-label="后台员工"');
  expect(html).not.toContain('data-row-key="session:thread-1"');
  expect(html).toContain('data-working="true"');
  expect(html).toContain('>工作中 · </span>1 个工作</span>');
});
