import { useEffect } from 'react';
import type { bindEmployeeSidebar } from '../../src/employee-sidebar';
import type { bindEmployeeSettings } from '../../src/employee-settings-port';
import { createFixture } from './employee-panels/client';

declare global {
  interface Window {
    __embedGate?: {
      toggleLeft(): void;
      toggleRight(): void;
      overlay(): void;
      overlayMounts: number;
      overlayUnmounts: number;
      settingsEntries(): number;
      accountCalls: number;
      theme(mode: 'light' | 'dark'): void;
    };
  }
}

export function createEmbedGate(require: (name: string) => unknown) {
  const base = createFixture(require);
  const product = require('@allrice/dsh-web-composition') as {
    bindEmployeeSettings: typeof bindEmployeeSettings;
    bindEmployeeSidebar: typeof bindEmployeeSidebar;
  };
  return {
    ...base,
    apply(ctx: Parameters<typeof base.apply>[0]) {
      base.apply(ctx);

      const probe = {
        toggleLeft: () => ctx.layout.toggleSidebar(),
        toggleRight: () => ctx.sidebarRight.toggleExpanded(),
        overlay: () => {},
        overlayMounts: 0,
        overlayUnmounts: 0,
        settingsEntries: () => ctx.slots.entries('sidebar.settings').length,
        accountCalls: 0,
        theme: (mode: 'light' | 'dark') => ctx.theme.setTheme(mode),
      };

      const workspace = {
        organizationId: 'synthetic-org',
        workspaceId: 'synthetic-workspace',
        viewerId: 'synthetic-person',
        employees: [],
        employeeProfiles: [],
        sessions: [],
        sessionModels: [],
        canAdminister: false,
      };
      const sidebar = {
        settingsOpen: false,
        tree: {
          workspace,
          sessions: [],
          activeId: null,
          onSelectSession() {},
          onNewSession() {},
          onEmployeeNavigate() {},
          onDetails() {},
        },
      };
      product.bindEmployeeSidebar(ctx, {
        getSnapshot: () => sidebar,
        subscribe: () => () => {},
        createEmployee() {},
        openEmployeeSettings() {},
      });

      function Overlay() {
        useEffect(() => {
          probe.overlayMounts++;
          return () => {
            probe.overlayUnmounts++;
          };
        }, []);
        return <output data-embed-overlay="">Overlay lifecycle witness</output>;
      }

      ctx.slots.inject('shell.overlay', () => {
        let dropOverlay: (() => void) | undefined;
        probe.overlay = () => {
          if (dropOverlay) {
            dropOverlay();
            dropOverlay = undefined;
          } else {
            dropOverlay = ctx.slots.register(
              { name: 'shell.overlay', id: 'embed-probe-lifecycle' },
              Overlay,
            );
          }
        };
        return () => dropOverlay?.();
      });

      // Exercise the installed AllRice account section through a fixture owner.
      // No account settings are fetched and no mutation or login can occur here.
      const snapshot = {
        scopeKey: 'isolated-embed-probe',
        preferences: {
          values: { streamingOutput: true },
          pending: false,
          error: null,
        },
      };
      product.bindEmployeeSettings(ctx, {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
        renderSection: () => <p>隔离探针</p>,
        reloadPreferences() {},
        setStreamingOutput() {},
        bindNativeLauncher: () => () => {},
        openAccountSettings() {
          probe.accountCalls++;
        },
      });
      ctx.effect(() => {
        window.__embedGate = probe;
        return () => {
          delete window.__embedGate;
        };
      });
    },
  };
}
