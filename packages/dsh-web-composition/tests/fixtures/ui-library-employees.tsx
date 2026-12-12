import { useState, version } from 'react';
import { Button } from '@allrice/ui/workbench';
import type { Context } from '@deepseek-ai/cordis';
import { closeTopModal } from '@deepseek-ai/dsh-client-ui-primitives';
import type { EmployeeDetailsProfile } from '@allrice/contracts';
import { EmployeeArchiveConfirmation } from '../../../../apps/web/app/chatflow/employee-archive';
import type { Workspace } from '../../../../apps/web/app/chatflow/chatflow-types';
import { EmployeeCreateDialog } from '../../../../apps/web/app/chatflow/employee-create-dialog';
import { EmployeeDetailsDialog } from '../../../../apps/web/app/chatflow/employee-details-dialog';
import { EmployeeProfileResetDialog } from '../../../../apps/web/app/chatflow/employee-profile-reset-dialog';
import { SessionRenameDialog } from '../../../../apps/web/app/chatflow/session-rename-dialog';
import { OpenEmployeeArchive } from '../../../../apps/web/app/chatflow/4.0/employee-sidebar-management';
import { useEmployeeArchive } from '../../../../apps/web/app/chatflow/use-employee-archive';
import { bindEmployeeDetailPlugins } from '../../src/employee-detail-plugins';
import type { EmployeeAccountActiveRoot } from '../../src/employee-account-workbench';
import '@allrice/ui/tokens.css';

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const principal = { organizationId: id(3), personId: id(5), vmId: id(90) };
const workspace: Workspace = {
  organizationId: principal.organizationId,
  workspaceId: id(4),
  viewerId: principal.personId,
  employees: [],
  employeeProfiles: [],
  sessions: [],
  sessionModels: [],
  canAdminister: false,
};
const headers = {
  'x-allrice-expected-session-id': id(81),
  'x-allrice-expected-viewer-id': principal.personId,
  'x-allrice-workspace-id': workspace.workspaceId,
  'x-allrice-organization-id': principal.organizationId,
};

const noSubscription = () => () => {};
export const inject = ['slots', 'layout', 'theme', 'conversation'];
const key = 'allrice-employee-management-test';

export function apply(ctx: Context) {
  ctx.effect(() => {
    const lifetime = new AbortController();
    const root = {
      signal: lifetime.signal,
      root: {
        signal: lifetime.signal,
        target: {
          ...principal,
          workspaceId: workspace.workspaceId,
          employeeInstanceId: id(7),
          nativeSessionId: id(101),
        },
      },
    } as EmployeeAccountActiveRoot;
    const listeners = new Set<() => void>();
    let team = {
      root,
      installed: true,
      granted: true,
      retryable: false,
      enabled: false,
      busy: false,
    };
    const Plugins = bindEmployeeDetailPlugins(
      ctx,
      principal,
      id(11),
      { getSnapshot: () => root, subscribe: noSubscription },
      async () => ({ root }),
      lifetime.signal,
      {
        getSnapshot: () => team,
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        retry() {},
        async verify() {
          return team.enabled;
        },
        async setEnabled(_root, enabled) {
          team = { ...team, enabled };
          for (const listener of listeners) listener();
          return true;
        },
      },
    );
    function Gallery() {
      const [open, setOpen] = useState<
        'create' | 'details' | 'archive' | 'rename' | 'reset'
      >();
      const [confirmation, setConfirmation] =
        useState<EmployeeDetailsProfile>();
      const [receipt, setReceipt] = useState('');
      const close = () => setOpen(undefined);
      const archive = useEmployeeArchive({
        workspace: confirmation ? workspace : null,
        headers,
        onChanged: (instance) => setReceipt(instance.id),
      });
      return (
        <>
          <Button onClick={() => setOpen('create')}>创建员工</Button>
          <Button variant="outline" onClick={() => setOpen('details')}>
            员工详情
          </Button>
          <Button variant="outline" onClick={() => setOpen('archive')}>
            已归档
          </Button>
          <Button variant="outline" onClick={() => setOpen('rename')}>
            重命名会话
          </Button>
          <Button variant="outline" onClick={() => setOpen('reset')}>
            重置人设
          </Button>
          <output aria-label="写入回执">{receipt}</output>
          {open === 'create' && (
            <EmployeeCreateDialog
              personal
              workspace={workspace}
              headers={headers}
              onClose={close}
              onCreated={(instance) => {
                setReceipt(instance.id);
                close();
              }}
            />
          )}
          {open === 'details' && !confirmation && (
            <EmployeeDetailsDialog
              open
              personaOnly
              scopeId={principal.personId}
              instanceId={id(7)}
              workspaceId={workspace.workspaceId}
              headers={headers}
              onArchive={setConfirmation}
              onClose={close}
              renderPlugins={(employeeInstanceId) => (
                <Plugins
                  workspaceId={workspace.workspaceId}
                  employeeInstanceId={employeeInstanceId}
                  onOpened={close}
                  openManagement={close}
                />
              )}
            />
          )}
          {confirmation && (
            <EmployeeArchiveConfirmation
              archive={archive}
              target={confirmation}
              onCancel={() => setConfirmation(undefined)}
              onArchived={() => {
                setConfirmation(undefined);
                close();
              }}
            />
          )}
          {open === 'archive' && (
            <OpenEmployeeArchive
              workspace={workspace}
              management={{
                scopeId: principal.personId,
                headers,
                onEmployeeChanged: (instance) => setReceipt(instance.id),
                onSessionChanged() {},
              }}
              onClose={close}
            />
          )}
          {open === 'rename' && (
            <SessionRenameDialog
              title="旧会话名称"
              busy={false}
              error=""
              onClose={close}
              onSubmit={async (name) => {
                setReceipt(name);
                close();
              }}
            />
          )}
          {open === 'reset' && (
            <EmployeeProfileResetDialog
              phase="confirm"
              onCancel={close}
              onReturn={close}
              onConfirm={close}
            />
          )}
        </>
      );
    }
    const remove = ctx.slots.inject('main', () =>
      ctx.slots.register({ name: 'main', key }, () => <Gallery />),
    );
    Object.assign(window, {
      __u3EmployeeManagement: {
        open: () => ctx.layout.selectPanel(key),
        theme: (mode: 'light' | 'dark') => ctx.theme.setTheme(mode),
        closeTopModal: () => closeTopModal(document),
        reactVersion: version,
      },
    });
    return () => {
      lifetime.abort();
      remove();
      Reflect.deleteProperty(window, '__u3EmployeeManagement');
    };
  });
}
