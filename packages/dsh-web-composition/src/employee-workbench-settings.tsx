import type { Context } from '@deepseek-ai/cordis';
import { StatusNotice, Button } from '@allrice/ui/workbench';
import type { SettingsLauncherOwnerProps } from '@deepseek-ai/dsh-client-ui-settings/client';
import { useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { AccountPasswordSettings } from '../../../apps/web/app/chatflow/account-password-settings';
import { SidebarSettingsButton } from '../../../apps/web/app/chatflow/sidebar-settings-trigger';
import { OpenEmployeeArchiveSettings } from '../../../apps/web/app/chatflow/4.0/employee-sidebar-management';
import { archiveSettingsSection } from './employee-archive-settings-port';
import {
  pageWorkbenchCommand,
  pageWorkbenchState,
  readPageMessage,
  sendPageMessage,
} from '../../../apps/web/lib/d-entry/page-messages';
import { beginEmployeePageWrite } from '../../../apps/web/lib/d-entry/page-write-safety';
import { clearLoginDraftHandoffs } from '../../../apps/web/lib/d-entry/account-draft-handoff';
import { broadcastAuthEpoch } from '../../../apps/web/lib/d-entry/auth-authority-broadcast';
import { finishAccountDraftCleanup } from './employee-draft-cleanup';
import styles from './employee-settings.module.css';

async function goToLogin(signal: AbortSignal) {
  const response = await fetch('/api/v1/auth/session', {
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
  });
  if (!signal.aborted && response.status === 401)
    window.top?.location.replace('/');
  else if (!signal.aborted && !response.ok) throw Error('Login check failed');
}

function AccountActions({
  loginSessionId,
  signal,
}: {
  loginSessionId: string;
  signal: AbortSignal;
}) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  async function logout() {
    if (pending || signal.aborted) return;
    setPending(true);
    setFailed(false);
    let settle: ReturnType<typeof beginEmployeePageWrite>;
    let confirmed = false;
    try {
      settle = beginEmployeePageWrite(document);
      const workbench = window.__ALLRICE_ACCOUNT_WORKBENCH__;
      const owner =
        workbench?.loginSessionId === loginSessionId && workbench.confirmLogout
          ? workbench
          : undefined;
      const response = await fetch('/api/v1/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'x-allrice-expected-session-id': loginSessionId },
        signal: owner?.signal ?? signal,
      });
      if (
        (response.status === 204 || response.status === 401) &&
        owner?.confirmLogout?.(loginSessionId, response.status === 204)
      ) {
        confirmed = true;
        return;
      }
      if (signal.aborted) return;
      if (!response.ok && response.status !== 401) {
        throw Error('Logout failed');
      }
      if (response.status === 204)
        broadcastAuthEpoch('logout', undefined, loginSessionId);
      await finishAccountDraftCleanup(() =>
        clearLoginDraftHandoffs(loginSessionId),
      );
      await goToLogin(signal);
      confirmed = true;
    } catch {
      if (signal.aborted) return;
      setFailed(true);
      setPending(false);
    } finally {
      settle?.(confirmed);
    }
  }
  return (
    <section aria-label="账号管理">
      <AccountPasswordSettings
        nativeSettings
        scope={{
          sessionId: loginSessionId,
          signal,
          async onChanged() {
            if (
              window.__ALLRICE_ACCOUNT_WORKBENCH__?.confirmLogout?.(
                loginSessionId,
                true,
              )
            )
              return;
            broadcastAuthEpoch('logout', undefined, loginSessionId);
            await finishAccountDraftCleanup(() =>
              clearLoginDraftHandoffs(loginSessionId),
            );
            if (!signal.aborted) window.top?.location.replace('/');
          },
        }}
      />
      <div className={styles.logoutRow}>
        <Button
          variant="outline"
          disabled={pending}
          onClick={() => void logout()}
        >
          {pending ? '正在退出…' : '退出登录'}
        </Button>
        {failed && (
          <StatusNotice tone="danger">退出登录失败，请重试。</StatusNotice>
        )}
      </div>
    </section>
  );
}

/** SettingsRoot owns the dialog, navigation and the native account glyph. */
export function applyEmployeeWorkbenchSettings(ctx: Context) {
  ctx.inject(
    ['allriceEmployeeWorkbenchSettings', 'sidebarRight', 'layout'],
    (scope) => {
      const port = scope.allriceEmployeeWorkbenchSettings;
      const archive = scope.get('allriceEmployeeArchiveSettings');
      const lifetime = new AbortController();
      const signal = AbortSignal.any([port.signal, lifetime.signal]);
      const right = scope.sidebarRight;
      const outer = port.outer;
      const globalPanel = Symbol('global settings scope');
      const current = () => {
        if (signal.aborted) return null;
        const mounted = right.mounted.getSnapshot();
        if (mounted && port.isCurrentRoot(mounted)) return mounted;
        return !outer ||
          scope.layout.panelInfo.getSnapshot().activePanelId !== null
          ? globalPanel
          : null;
      };
      const subscribe = (listener: () => void) => {
        const disposeRight = right.mounted.subscribe(listener);
        const disposeLayout = scope.layout.panelInfo.subscribe(listener);
        const disposeOwner = port.subscribe(listener);
        signal.addEventListener('abort', listener, { once: true });
        return () => {
          disposeRight();
          disposeLayout();
          disposeOwner();
          signal.removeEventListener('abort', listener);
        };
      };
      scope.effect(() => () => lifetime.abort());
      // The native launcher, dialog stack, shortcuts and preference store
      // remain together. Scope the workbench presentation to this profile.
      scope.effect(() => {
        const body = document.body;
        const appearance = styles.workbenchAppearance!;
        body.classList.add(appearance);
        return () => body.classList.remove(appearance);
      });

      function Launcher({
        wide,
        settingsOpen,
        openSettings,
      }: SettingsLauncherOwnerProps) {
        const binding = useSyncExternalStore(subscribe, current);
        useLayoutEffect(() => {
          if (!archive || outer || binding === null || signal.aborted) return;
          return archive.navigation.bind((sectionId) => {
            if (current() === binding) openSettings(sectionId);
          });
        }, [binding, openSettings]);
        useLayoutEffect(() => {
          if (!outer || binding === null) return;
          const receive = (event: MessageEvent) => {
            const message = readPageMessage(event, parent, outer.scopeId);
            if (
              message?.type === pageWorkbenchCommand &&
              message.action === 'settings' &&
              message.resourceScopeId === outer.resourceScopeId() &&
              !document.documentElement.inert &&
              current() === binding
            )
              openSettings();
          };
          window.addEventListener('message', receive, { signal });
          return () => window.removeEventListener('message', receive);
        }, [binding, openSettings]);
        useLayoutEffect(() => {
          if (!outer || signal.aborted) return;
          sendPageMessage(parent, {
            type: pageWorkbenchState,
            scopeId: outer.scopeId,
            resourceScopeId: outer.resourceScopeId(),
            settingsOpen,
          });
        }, [binding, settingsOpen]);
        if (outer || binding === null) return null;
        return (
          <SidebarSettingsButton
            collapsed={!wide}
            expanded={settingsOpen}
            onOpen={() => {
              if (current() !== null) openSettings();
            }}
          />
        );
      }

      function AccountSection() {
        const binding = useSyncExternalStore(subscribe, current);
        const [operation, setOperation] = useState<{
          binding: NonNullable<ReturnType<typeof current>>;
          signal: AbortSignal;
        }>();
        useLayoutEffect(() => {
          if (binding === null || binding !== current()) return;
          const section = new AbortController();
          const off = subscribe(() => {
            if (current() !== binding) section.abort();
          });
          setOperation({
            binding,
            signal: AbortSignal.any([signal, section.signal]),
          });
          return () => {
            off();
            section.abort();
          };
        }, [binding]);

        if (
          !operation ||
          operation.binding !== binding ||
          operation.signal.aborted
        )
          return null;
        return (
          <AccountActions
            key={typeof binding === 'string' ? binding : 'global'}
            loginSessionId={port.loginSessionId}
            signal={operation.signal}
          />
        );
      }

      if (archive) {
        const {
          navigation,
          getWorkspace,
          management,
          subscribe: subscribeDirectory,
        } = archive;
        function ArchiveSection() {
          const workspace = useSyncExternalStore(
            subscribeDirectory,
            getWorkspace,
          );
          const live = useSyncExternalStore(
            (notify) => {
              signal.addEventListener('abort', notify, { once: true });
              return () => signal.removeEventListener('abort', notify);
            },
            () => !signal.aborted,
          );
          const opening = navigation.getRequest();
          const [initialTab] = useState(() => opening?.tab);
          useLayoutEffect(() => navigation.consume(opening), [opening]);
          if (!workspace?.viewerId || !live || management.lifetime?.aborted)
            return null;
          return (
            <OpenEmployeeArchiveSettings
              key={`${workspace.workspaceId}/${management.scopeId}`}
              workspace={workspace}
              management={management}
              lifetime={signal}
              initialTab={initialTab}
            />
          );
        }

        scope.slots.inject('settings.section', () =>
          scope.slots.register(
            {
              name: 'settings.section',
              id: archiveSettingsSection,
              order: 20,
              label: '归档',
            },
            ArchiveSection,
          ),
        );
      }

      scope.slots.inject('settings.launcher', () =>
        scope.slots.register(
          { name: 'settings.launcher', priority: -100 },
          Launcher,
        ),
      );
      scope.slots.inject('settings.section', () =>
        scope.slots.register(
          {
            name: 'settings.section',
            id: 'account',
            order: 10,
            label: '账号管理',
          },
          AccountSection,
        ),
      );
    },
  );
}
