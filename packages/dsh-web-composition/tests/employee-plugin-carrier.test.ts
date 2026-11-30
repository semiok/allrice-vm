import type { Context } from '@deepseek-ai/cordis';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type { ReactElement } from 'react';
import { expect, it, vi } from 'vitest';
import {
  bindEmployeePluginCarrier,
  type EmployeePluginCarrier,
  type EmployeePluginPanel,
} from '../src/employee-plugin-carrier';
import type {
  EmployeePluginGrant,
  EmployeePluginScope,
} from '../src/employee-plugin-carrier-authority';
import type { PluginNativeSessionId } from '../src/employee-plugin-carrier-selection';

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

function fixture() {
  const moduleId = 'plugin-a';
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
  const panelInfo = observable({ activePanelId: null as MainPanelId | null });
  const slots = new Map<
    MainPanelId,
    () => ReactElement<{ children: ReactElement<EmployeePluginPanel> }> | null
  >();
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
      register(
        { key }: { key: MainPanelId },
        render: typeof slots extends Map<MainPanelId, infer Render>
          ? Render
          : never,
      ) {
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
  bindEmployeePluginCarrier(ctx, {
    signal: lifetime.signal,
    resolveScope: (id) => (id === session ? owner.getSnapshot() : null),
    subscribe: owner.subscribe,
  });
  const authorize = vi.fn(async () => true);
  const unregister = carrier.register({
    moduleId,
    Panel: () => null,
    access: {
      getGrant: access.getSnapshot,
      subscribe: access.subscribe,
      revalidate: authorize,
    },
  });
  const current = () => panelInfo.getSnapshot().activePanelId;
  const panel = () => slots.get(current()!)!()!.props.children.props;
  return {
    moduleId,
    owner,
    scope,
    lifetime,
    access,
    grant,
    authorize,
    unregister,
    retainedBy,
    current,
    panel,
    carrier,
    selectPanel,
  };
}

it.each([
  'organizationId',
  'personId',
  'workspaceId',
  'employeeInstanceId',
  'threadId',
] as const)(
  'invalidates the panel and its write intent when %s changes',
  async (field) => {
    const f = fixture();
    await f.carrier.open(f.moduleId);
    const panel = f.panel();
    const submit = vi.fn(async () => 'committed');
    await expect(panel.write(submit)).resolves.toBe('committed');
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ scope: f.scope, grant: f.grant }),
    );
    f.owner.set({ ...f.scope, [field]: 'different' });
    expect(f.current()).toBeNull();
    expect(panel.signal.aborted).toBe(true);
    await expect(panel.write(submit)).rejects.toThrow('unavailable');
    expect(submit).toHaveBeenCalledTimes(1);
  },
);

it('refuses a delayed open after the original grant is replaced', async () => {
  const f = fixture();
  const checked = Promise.withResolvers<boolean>();
  f.authorize.mockReturnValueOnce(checked.promise);
  const opening = f.carrier.open(f.moduleId);
  f.access.set({ ...f.grant, revision: f.grant.revision + 1 });
  checked.resolve(true);
  await expect(opening).rejects.toThrow('unavailable');
  expect(f.current()).toBeNull();
});

it('refuses an in-flight write before dispatch when its module is revoked', async () => {
  const f = fixture();
  await f.carrier.open(f.moduleId);
  const panel = f.panel();
  const submit = vi.fn(async () => 'committed');
  const checked = Promise.withResolvers<boolean>();
  f.authorize.mockReturnValueOnce(checked.promise);
  const writing = panel.write(submit);
  f.access.set(null);
  expect(f.current()).toBeNull();
  checked.resolve(true);
  await expect(writing).rejects.toThrow('unavailable');
  expect(submit).not.toHaveBeenCalled();
  await expect(f.carrier.open(f.moduleId)).rejects.toThrow('unavailable');
});

it('uses a retained native selection while the chat is unmounted and exits on its release', async () => {
  const f = fixture();
  await f.carrier.open(f.moduleId);
  const panel = f.panel();
  await f.carrier.open(f.moduleId);
  expect(f.panel()).toEqual(panel);
  expect(panel.signal.aborted).toBe(false);
  f.retainedBy.set({ retainedBy: { mainView: 0 } });
  expect(panel.signal.aborted).toBe(true);
  expect(f.current()).toBeNull();
});

it('ignores an unauthorized layout selection and leaves an unrelated panel open on disposal', async () => {
  const f = fixture();
  f.selectPanel('allrice.employee-plugin.plugin-a' as MainPanelId);
  expect(f.current()).toBeNull();
  await f.carrier.open(f.moduleId);
  const unrelated = 'schedules' as MainPanelId;
  f.selectPanel(unrelated);
  f.unregister();
  f.lifetime.abort();
  expect(f.current()).toBe(unrelated);
});
