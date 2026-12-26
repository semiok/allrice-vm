import type { ReactElement } from 'react';
import type { Workspace } from '../../../apps/web/app/chatflow/chatflow-types';
import type { EmployeeSidebarManagement } from '../../../apps/web/app/chatflow/4.0/employee-sidebar-management';
import type { Context } from '@deepseek-ai/cordis';
import type { SettingsLauncherOwnerProps } from '@deepseek-ai/dsh-client-ui-settings/client';

export type EmployeeSettingsSection = 'computer' | 'work' | 'apps';
export type NotificationPreference = 'taskCompleted' | 'needsConfirmation';

/** Host-only identity lifetime. The authenticated owner supplies its remount key. */
export interface EmployeeSettingsScope {
  readonly key: string;
  readonly signal: AbortSignal;
}

/** Values and request status belong to the existing authenticated reader. */
export interface EmployeePreferenceView<Key extends string> {
  readonly values: Readonly<Record<Key, boolean>> | null;
  readonly pending: boolean;
  readonly error: string | null;
}

export interface EmployeeSettingsSnapshot {
  readonly scopeKey: string;
  readonly preferences: EmployeePreferenceView<'streamingOutput'>;
  readonly notifications?: EmployeePreferenceView<NotificationPreference>;
}

/** Only the native settings shell owns its open state and open action. */
export interface NativeEmployeeSettingsLauncher {
  readonly scopeKey: string;
  readonly settingsOpen: boolean;
  readonly openSettings: () => void;
}

/** Personal preferences only. This port does not send notifications. */
export interface EmployeeNotificationPreferencesPort {
  reload: (scope: EmployeeSettingsScope) => void;
  set: (
    scope: EmployeeSettingsScope,
    preference: NotificationPreference,
    enabled: boolean,
  ) => void;
}

/**
 * Supplied by the trusted AllRice owner, never by an employee/guest payload.
 * Async actions publish pending/error/authoritative values through the snapshot.
 * Callbacks must use the supplied signal and their current server-side identity.
 */
export interface EmployeeSettingsPort {
  getSnapshot: () => EmployeeSettingsSnapshot | null;
  subscribe: (listener: () => void) => () => void;
  renderSection: (
    section: EmployeeSettingsSection,
    scope: EmployeeSettingsScope,
  ) => ReactElement;
  /** Opens the existing account, password, logout, quota and storage surface. */
  openAccountSettings: (scope: EmployeeSettingsScope) => void;
  reloadPreferences: (scope: EmployeeSettingsScope) => void;
  setStreamingOutput: (scope: EmployeeSettingsScope, enabled: boolean) => void;
  /** Disposer must release only this binding, including when it is superseded. */
  bindNativeLauncher: (launcher: NativeEmployeeSettingsLauncher) => () => void;
  notificationPreferences?: EmployeeNotificationPreferencesPort;
}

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

/** Production account and native launcher for one authenticated document. */
export interface EmployeeWorkbenchSettingsPort {
  readonly signal: AbortSignal;
  readonly loginSessionId: string;
  isCurrentRoot(id: string): boolean;
  subscribe(listener: () => void): () => void;
  outer?: {
    scopeId: string;
    resourceScopeId(): string;
  };
}

export interface EmployeeSettingsOptions {
  workbench?: boolean;
  /** M1 defaults to hidden. Enabling requires a real named preference port. */
  notifications?: boolean;
  /** Optional owner UI; actions become active only for the committed binding. */
  renderLauncher?: (props: SettingsLauncherOwnerProps) => ReactElement | null;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    allriceEmployeeSettings: EmployeeSettingsPort;
    allriceEmployeeArchiveSettings: EmployeeArchiveSettingsPort;
    allriceEmployeeWorkbenchSettings: EmployeeWorkbenchSettingsPort;
  }
}

/** Bind only from the authenticated owner plugin's Cordis lifetime. */
export function bindEmployeeSettings(
  ctx: Context,
  port: EmployeeSettingsPort | EmployeeWorkbenchSettingsPort,
) {
  if ('loginSessionId' in port)
    ctx.provide('allriceEmployeeWorkbenchSettings', port);
  else ctx.provide('allriceEmployeeSettings', port);
}
