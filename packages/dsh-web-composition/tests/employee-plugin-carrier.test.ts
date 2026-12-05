import { brandMediaRelease } from '@allrice/contracts';
import type { Context } from '@deepseek-ai/cordis';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type { ReactElement } from 'react';
import { expect, it, vi } from 'vitest';
import {
  bindEmployeePluginCarrier,
  type EmployeePluginCarrier,
  type EmployeePluginCarrierOwner,
  type EmployeePluginPanel,
  type EmployeePluginRegistration,
} from '../src/employee-plugin-carrier';
import type {
  EmployeePluginGrant,
  EmployeePluginScope,
} from '../src/employee-plugin-carrier-authority';
import type { PluginNativeSessionId } from '../src/employee-plugin-carrier-selection';
import { EmployeePluginUnavailableError } from '../src/employee-plugin-carrier-authority';
import { readEmployeePluginGrant } from '../src/employee-plugin-carrier-http';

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

function fixture(
  moduleId = 'plugin-a',
  bootstrapBrandMedia?: EmployeePluginCarrierOwner['bootstrapBrandMedia'],
  brandMediaReadAuthority?: EmployeePluginCarrierOwner['brandMediaReadAuthority'],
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
    bootstrapBrandMedia,
    brandMediaReadAuthority,
    subscribe: owner.subscribe,
  });
  const register = () => carrier.register(definition);
  const definition = {
    moduleId,
    Panel: () => null,
    observeGrant: observe,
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
  const checked = Promise.withResolvers<EmployeePluginGrant>();
  f.authorize.mockReturnValueOnce(checked.promise);
  const opening = f.carrier.open(f.moduleId);
  await Promise.resolve();
  f.access.set({ ...f.grant, revision: f.grant.revision + 1 });
  checked.resolve(f.grant);
  await expect(opening).rejects.toThrow('unavailable');
  expect(f.current()).toBeNull();
});

it('keeps the originating surface until grant and live observation are ready', async () => {
  const f = fixture();
  const source = 'schedules' as MainPanelId;
  f.selectPanel(source);
  const caller = new AbortController();
  f.subscribeLayout(() => {
    if (f.current() !== source) caller.abort();
  });
  const permission = Promise.withResolvers<EmployeePluginGrant>();
  const ready = Promise.withResolvers<void>();
  f.authorize.mockReturnValueOnce(permission.promise);
  f.observe.mockReturnValueOnce(ready.promise);
  const opened = f.carrier.open(f.moduleId, undefined, caller.signal);
  expect(f.current()).toBe(source);
  expect(f.ready()).toBe(false);
  permission.resolve(f.grant);
  await vi.waitFor(() => expect(f.observe).toHaveBeenCalledOnce());
  expect(f.current()).toBe(source);
  expect(caller.signal.aborted).toBe(false);
  expect(f.ready()).toBe(false);
  ready.resolve();
  await opened;
  expect(f.ready()).toBe(true);
  expect(caller.signal.aborted).toBe(true);
  expect(f.panel().signal.aborted).toBe(false);
});

it('does not resume an employee details click from the previous mux after preflight', async () => {
  let peer = new AbortController();
  const bootstrap = vi.fn(async () => {
    throw Error('Stale opening must not bootstrap');
  });
  const f = fixture(brandMediaRelease.moduleId, bootstrap, () => peer.signal);
  const opening = f.carrier.beginBrandMediaOpening(
    new AbortController().signal,
  );
  peer.abort();
  peer = new AbortController();
  expect(opening.signal.aborted).toBe(true);
  await expect(
    f.carrier.open(f.moduleId, undefined, undefined, { opening }),
  ).rejects.toBeInstanceOf(EmployeePluginUnavailableError);
  expect(bootstrap).not.toHaveBeenCalled();
  expect(f.authorize).not.toHaveBeenCalled();
});

it('cancels grant observation when the seed loses its peer before SSE readiness', async () => {
  const peer = new AbortController();
  const f = fixture(
    brandMediaRelease.moduleId,
    async ({ scope }, calendar) => ({
      root: {
        ...scope,
        vmId: 'vm-a',
        nativeSessionId: 'native-session',
        nativeWorkspaceId: 'native-workspace',
      },
      calendar,
      signal: peer.signal,
      read: async () => {
        throw Error('Cancelled seed must never be read');
      },
    }),
  );
  const ready = Promise.withResolvers<void>();
  f.observe.mockImplementationOnce((_target, waiting) => {
    waiting.addEventListener('abort', () => ready.reject(waiting.reason), {
      once: true,
    });
    return ready.promise;
  });
  const opened = f.carrier.open(f.moduleId);
  const rejected = expect(opened).rejects.toBeDefined();
  await vi.waitFor(() => expect(f.observe).toHaveBeenCalledOnce());
  expect(f.observe.mock.calls[0]?.[1].aborted).toBe(false);
  peer.abort();
  expect(f.observe.mock.calls[0]?.[1].aborted).toBe(true);
  await rejected;
  expect(f.ready()).toBe(false);
});

it('preserves the existing native panel when a new module grant is denied', async () => {
  const f = fixture();
  const source = 'schedules' as MainPanelId;
  f.selectPanel(source);
  const changed = vi.fn();
  f.subscribeLayout(changed);
  f.authorize.mockResolvedValueOnce(null);
  await expect(f.carrier.open(f.moduleId)).rejects.toThrow('unavailable');
  expect(changed).not.toHaveBeenCalled();
  expect(f.current()).toBe(source);
});

it('withdraws the shell synchronously and ignores a late authorization', async () => {
  const f = fixture();
  const caller = new AbortController();
  const ready = Promise.withResolvers<void>();
  f.observe.mockReturnValueOnce(ready.promise);
  const opened = f.carrier.open(f.moduleId, undefined, caller.signal);
  const failed = expect(opened).rejects.toThrow('unavailable');
  await vi.waitFor(() => expect(f.observe).toHaveBeenCalledOnce());
  expect(f.current()).toBeNull();
  expect(f.ready()).toBe(false);
  caller.abort();
  expect(f.current()).toBeNull();
  ready.resolve();
  await failed;
  expect(f.current()).toBeNull();
});

it('cancels pending authorization when the requesting dock tab closes', async () => {
  const f = fixture();
  const dock = new AbortController();
  const checked = Promise.withResolvers<EmployeePluginGrant>();
  f.authorize.mockReturnValueOnce(checked.promise);
  const opening = f.carrier.open(f.moduleId, undefined, dock.signal);
  const authorization = f.authorize.mock.calls[0]?.[2];
  dock.abort();
  checked.resolve(f.grant);
  await expect(opening).rejects.toThrow('unavailable');
  expect(authorization?.aborted).toBe(true);
  expect(f.current()).toBeNull();
});

it('refuses an in-flight write before dispatch when its module is revoked', async () => {
  const f = fixture();
  await f.carrier.open(f.moduleId);
  const panel = f.panel();
  const submit = vi.fn(async () => 'committed');
  const checked = Promise.withResolvers<EmployeePluginGrant>();
  f.authorize.mockReturnValueOnce(checked.promise);
  const writing = panel.write(submit);
  f.access.set(null);
  expect(f.current()).toBeNull();
  checked.resolve(f.grant);
  await expect(writing).rejects.toThrow('unavailable');
  expect(submit).not.toHaveBeenCalled();
  await expect(f.carrier.open(f.moduleId)).rejects.toThrow('unavailable');
});

it('cancels a dispatched write before the next native thread is visible', async () => {
  const f = fixture();
  await f.carrier.open(f.moduleId);
  const panel = f.panel();
  const started = Promise.withResolvers<void>();
  const submitted = Promise.withResolvers<string>();
  const writing = panel.write(() => {
    started.resolve();
    return submitted.promise;
  });
  await started.promise;
  f.resource.abort();
  expect(f.current()).toBeNull();
  expect(panel.signal.aborted).toBe(true);
  submitted.resolve('late receipt');
  await expect(writing).rejects.toThrow('unavailable');
  await expect(f.carrier.open(f.moduleId)).rejects.toThrow('unavailable');
});

it('exits on an authoritative open denial or write denial before receiving any notification', async () => {
  const f = fixture();
  await f.carrier.open(f.moduleId);
  const original = f.panel();
  f.authorize.mockResolvedValueOnce(null);
  await expect(f.carrier.open(f.moduleId)).rejects.toThrow('unavailable');
  expect(original.signal.aborted).toBe(true);
  expect(f.current()).toBeNull();
  await f.carrier.open(f.moduleId);
  const panel = f.panel();
  await expect(
    panel.write(async () => {
      throw new Error('temporary failure');
    }),
  ).rejects.toThrow('temporary failure');
  expect(panel.signal.aborted).toBe(false);
  await expect(
    panel.write(async () => {
      throw new EmployeePluginUnavailableError();
    }),
  ).rejects.toThrow('unavailable');
  expect(f.current()).toBeNull();
  expect(panel.signal.aborted).toBe(true);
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

it('restores focus only after returning to the same authorized conversation', async () => {
  const f = fixture();
  const restoreFocus = vi.fn();
  await f.carrier.open(f.moduleId, restoreFocus);
  f.panel().returnToChat();
  expect(f.current()).toBeNull();
  expect(restoreFocus).not.toHaveBeenCalled();
  await Promise.resolve();
  expect(restoreFocus).toHaveBeenCalledTimes(1);

  await f.carrier.open(f.moduleId, restoreFocus);
  f.panel().returnToChat();
  f.resource.abort();
  await Promise.resolve();
  expect(restoreFocus).toHaveBeenCalledTimes(1);
});

it('restores focus while a cancelled authorization request is still settling', async () => {
  const f = fixture();
  const restoreFocus = vi.fn();
  await f.carrier.open(f.moduleId, restoreFocus);
  const checked = Promise.withResolvers<EmployeePluginGrant>();
  f.authorize.mockReturnValueOnce(checked.promise);
  const opening = f.carrier.open(f.moduleId);
  await Promise.resolve();
  f.panel().returnToChat();
  await Promise.resolve();
  expect(restoreFocus).toHaveBeenCalledTimes(1);
  checked.resolve(f.grant);
  await expect(opening).rejects.toThrow('unavailable');
});

it('keeps a native panel selected after a later navigation in the same turn', async () => {
  const f = fixture();
  const opening = f.carrier.open(f.moduleId);
  const unrelated = 'schedules' as MainPanelId;
  f.selectPanel(unrelated);
  await expect(opening).rejects.toThrow('unavailable');
  expect(f.current()).toBe(unrelated);
  expect(f.authorize).toHaveBeenCalledTimes(1);
});

it('does not restore focus after the returning plugin is replaced by an identical registration', async () => {
  const f = fixture();
  const restoreFocus = vi.fn();
  await f.carrier.open(f.moduleId, restoreFocus);
  f.panel().returnToChat();
  f.unregister();
  f.register();
  await Promise.resolve();
  expect(restoreFocus).not.toHaveBeenCalled();
});

it('retains native cancellation for an open triggered inside a navigation abort', async () => {
  const f = fixture();
  const earlierNavigation = f.beginNavigation();
  const checked = Promise.withResolvers<EmployeePluginGrant>();
  let reentered: Promise<void> | undefined;
  earlierNavigation.addEventListener(
    'abort',
    () => {
      reentered = f.carrier.open(f.moduleId);
    },
    { once: true },
  );
  f.authorize.mockReturnValueOnce(checked.promise);
  await expect(f.carrier.open(f.moduleId)).rejects.toThrow('unavailable');
  expect(reentered).toBeDefined();
  expect(f.authorize).toHaveBeenCalledTimes(1);
  const unrelated = 'schedules' as MainPanelId;
  f.selectPanel(unrelated);
  checked.resolve(f.grant);
  await expect(reentered).rejects.toThrow('unavailable');
  expect(f.current()).toBe(unrelated);
});

it('cancels a reentrant open when native selection changes during the abort itself', async () => {
  const f = fixture();
  const earlierNavigation = f.beginNavigation();
  const unrelated = 'schedules' as MainPanelId;
  let reentered: Promise<void> | undefined;
  earlierNavigation.addEventListener(
    'abort',
    () => {
      reentered = f.carrier.open(f.moduleId);
      f.selectPanel(unrelated);
    },
    { once: true },
  );
  await expect(f.carrier.open(f.moduleId)).rejects.toThrow('unavailable');
  expect(reentered).toBeDefined();
  await expect(reentered).rejects.toThrow('unavailable');
  expect(f.current()).toBe(unrelated);
  expect(f.authorize).not.toHaveBeenCalled();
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

it('reads the exact grant from the authenticated directory using the business thread address', async () => {
  const { grant, moduleId, scope } = fixture();
  const signal = new AbortController().signal;
  const read = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ instanceId: scope.employeeInstanceId, modules: [grant] }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  vi.stubGlobal('fetch', read);
  try {
    await expect(
      readEmployeePluginGrant(scope, moduleId, signal),
    ).resolves.toEqual(grant);
    expect(read).toHaveBeenNthCalledWith(
      1,
      '/api/v1/d-entry/panels/instance-a/modules?workspaceId=work-a&threadId=thread-a',
      {
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          'x-allrice-expected-viewer-id': scope.personId,
          'x-allrice-organization-id': scope.organizationId,
          'x-allrice-workspace-id': scope.workspaceId,
        },
        signal,
      },
    );
    await expect(
      readEmployeePluginGrant(scope, moduleId, signal),
    ).resolves.toBeNull();
    await expect(
      readEmployeePluginGrant(scope, moduleId, signal),
    ).rejects.toThrow('authorization request failed');
  } finally {
    vi.unstubAllGlobals();
  }
});
