import type { SettingsLauncherOwnerProps } from '@deepseek-ai/dsh-client-ui-settings/client';
import type { Workspace } from '../../../apps/web/app/chatflow/chatflow-types';
import type { EmployeeSidebarManagement } from '../../../apps/web/app/chatflow/4.0/employee-sidebar-management';

export type EmployeeArchiveTab = 'conversations' | 'employees';
export const archiveSettingsSection = 'allrice-archive';

/** The native launcher owns the modal. Keep an archive deep link in its login. */
export function createEmployeeArchiveSettingsNavigation(signal: AbortSignal) {
  let launcher: SettingsLauncherOwnerProps['openSettings'] | undefined;
  let request: { tab: EmployeeArchiveTab } | undefined;
  return {
    open(tab: EmployeeArchiveTab) {
      if (signal.aborted || !launcher) return;
      request = { tab };
      launcher(archiveSettingsSection);
    },
    bind(open: SettingsLauncherOwnerProps['openSettings']) {
      launcher = open;
      return () => {
        if (launcher === open) launcher = undefined;
      };
    },
    getRequest: () => (signal.aborted ? undefined : request),
    consume(opening: typeof request) {
      if (request === opening) request = undefined;
    },
  };
}

export type EmployeeArchiveSettingsNavigation = ReturnType<
  typeof createEmployeeArchiveSettingsNavigation
>;

export interface EmployeeArchiveSettingsPort {
  navigation: EmployeeArchiveSettingsNavigation;
  management: EmployeeSidebarManagement;
  getWorkspace(): Workspace | undefined;
  subscribe(listener: () => void): () => void;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    allriceEmployeeArchiveSettings: EmployeeArchiveSettingsPort;
  }
}
