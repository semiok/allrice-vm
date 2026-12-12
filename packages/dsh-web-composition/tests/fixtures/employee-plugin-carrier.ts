import type { Context } from '@deepseek-ai/cordis';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type { ReactElement } from 'react';
import { vi } from 'vitest';
import {
  bindEmployeePluginCarrier,
  type EmployeePluginCarrier,
  type EmployeePluginCarrierOwner,
  type EmployeePluginPanel,
  type EmployeePluginRegistration,
} from '../../src/employee-plugin-carrier';
import type {
  EmployeePluginGrant,
  EmployeePluginScope,
} from '../../src/employee-plugin-carrier-authority';
import type { PluginNativeSessionId } from '../../src/employee-plugin-carrier-selection';
type RenderPanel = () => ReactElement<{
  children: ReactElement<EmployeePluginPanel>;
}> | null;

function observable<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    notify() {
      for (const listener of [...listeners]) listener();
    },
    set(next: T) {
      value = next;
      this.notify();
    },
  };
}

export function pluginCarrierFixture(
  moduleId = 'plugin-a',
  bootstrapBrandMedia?: EmployeePluginCarrierOwner['bootstrapBrandMedia'],
  brandMediaReadAuthority?: EmployeePluginCarrierOwner['brandMediaReadAuthority'],
  queries?: {
    open: EmployeePluginCarrierOwner['openQueries'];
    prefetch: EmployeePluginRegistration['prefetch'];
  },
) {
  const session = 'native-session' as PluginNativeSessionId;
  const scope: EmployeePluginScope = {
    organizationId: 'org-a',
    personId: 'person-a',
    workspaceId: 'work-a',
    employeeInstanceId: 'instance-a',
    threadId: 'thread-a',
  };
  const grant: EmployeePluginGrant = {
    release: {
      moduleId,
      contractVersion: 1,
      contentVersion: '1.0.0',
      digest: 'sha256:' + 'a'.repeat(64),
    },
    revision: 1,
  };
  const owner = observable<EmployeePluginScope | null>(scope);
  const access = observable<EmployeePluginGrant | null>(grant);
  const mounted = observable<PluginNativeSessionId | undefined>(session);
  const retainedBy = observable({ retainedBy: { mainView: 1 } });
  const lifetime = new AbortController();
  const resource = new AbortController();
  const panelInfo = observable({ activePanelId: null as MainPanelId | null });
  const slots = new Map<MainPanelId, RenderPanel>();
  let navigation = new AbortController();
  const selectPanel = (activePanelId: MainPanelId | null) => {
    navigation.abort();
    panelInfo.set({ activePanelId });
    mounted.set(activePanelId ? undefined : session);
  };
  let carrier!: EmployeePluginCarrier;
  const native = {
    sidebarRight: { mounted },
    sessions: { retainInfo: () => retainedBy },
    layout: {
      panelInfo,
      selectPanel,
      beginNavigation() {
        navigation.abort();
        navigation = new AbortController();
        return navigation.signal;
      },
    },
    slots: {
      inject: (_slot: 'main', callback: () => () => void) => callback(),
      register({ key }: { key: MainPanelId }, render: RenderPanel) {
        slots.set(key, render);
        return () => slots.delete(key);
      },
    },
    effect: (callback: () => void) => callback(),
    provide(_service: string, value: EmployeePluginCarrier) {
      carrier = value;
    },
  };
  const ctx = {
    plugin: ({ apply }: { apply(ctx: Context): void }) =>
      apply(native as unknown as Context),
  } as unknown as Context;
  const authorize = vi.fn<EmployeePluginCarrierOwner['readGrant']>(async () =>
    access.getSnapshot(),
  );
  const observe = vi.fn<
    NonNullable<EmployeePluginRegistration['observeGrant']>
  >(async () => {});
  bindEmployeePluginCarrier(ctx, {
    signal: lifetime.signal,
    resolveScope(id) {
      const current = owner.getSnapshot();
      return id === session && current
        ? { scope: current, signal: resource.signal }
        : null;
    },
    readGrant: authorize,
    openQueries: queries?.open,
    bootstrapBrandMedia,
    brandMediaReadAuthority,
    subscribe: owner.subscribe,
  });
  const register = () => carrier.register(definition);
  const definition = {
    moduleId,
    Panel: () => null,
    observeGrant: observe,
    prefetch: queries?.prefetch,
    subscribeRevoked: access.subscribe,
  };
  const unregister = register();
  const current = () => panelInfo.getSnapshot().activePanelId;
  const panel = () => slots.get(current()!)?.()?.props.children.props;
  return {
    moduleId,
    owner,
    scope,
    lifetime,
    resource,
    access,
    grant,
    authorize,
    observe,
    register,
    unregister,
    retainedBy,
    current,
    panel: () => panel()!,
    ready: () => !!panel(),
    carrier,
    selectPanel,
    subscribeLayout: panelInfo.subscribe,
    beginNavigation: native.layout.beginNavigation,
  };
}
