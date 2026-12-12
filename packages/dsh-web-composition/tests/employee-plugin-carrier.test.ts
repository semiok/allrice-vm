import { randomUUID } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { observeBrandMediaGrant } from '../src/employee-brand-media';
import { createWorkbenchQueryDocument } from '@allrice/ui/workbench';
import { brandMediaRelease } from '@allrice/contracts';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import { expect, it, vi } from 'vitest';
import { pluginCarrierFixture as fixture } from './fixtures/employee-plugin-carrier';
import type { EmployeePluginGrant } from '../src/employee-plugin-carrier-authority';
import { EmployeePluginUnavailableError } from '../src/employee-plugin-carrier-authority';
import { readEmployeePluginGrant } from '../src/employee-plugin-carrier-http';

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

it.each([false, true])(
  'maintains exactly one live grant through chat return and retires cached reads on withdrawal (hover=%s)',
  async (hover) => {
    const owner = new AbortController();
    const doc = createWorkbenchQueryDocument(
      {
        organizationId: 'org-a',
        personId: 'person-a',
        documentGeneration: 'observed',
      },
      owner.signal,
    );
    const f = fixture(brandMediaRelease.moduleId, undefined, undefined, {
      open(selection, grant, signal) {
        const scope = doc.openScope(
          {
            workspaceId: selection.scope.workspaceId,
            employeeInstanceId: selection.scope.employeeInstanceId,
            rootId: selection.scope.threadId,
            moduleId: grant.release.moduleId,
            moduleRevision: grant.revision,
          },
          signal,
        );
        return { scope, render: (children) => children };
      },
      prefetch: async (_, scope) => {
        await scope.setData('seed', 'hover');
      },
    });
    const grant = {
      ...f.grant,
      release: brandMediaRelease,
      employee: { revision: 1, versionId: randomUUID() },
    };
    f.owner.set({
      ...f.scope,
      workspaceId: randomUUID(),
      threadId: randomUUID(),
      employeeInstanceId: randomUUID(),
    });
    f.access.set(grant);
    f.observe.mockImplementation(observeBrandMediaGrant);
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    const events = vi.fn(async (url: string) => {
      expect(new URL(url, 'https://test.invalid').pathname).toMatch(
        /\/workspace\/events$/,
      );
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streams.push(controller);
          controller.enqueue(
            new TextEncoder().encode('event: ready\ndata: {}\n\n'),
          );
        },
      });
      return new Response(stream, {
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    vi.stubGlobal('fetch', events);
    try {
      if (hover) await f.carrier.prefetch!(f.moduleId, grant);
      await f.carrier.open(f.moduleId);
      const original = f.panel().queries!;
      if (hover) expect(original.getData('seed')).toBe('hover');
      await original.setData('topics', 'private');
      f.panel().returnToChat();
      await f.carrier.open(f.moduleId);
      expect(f.panel().queries).toBe(original);
      expect(original.getData('topics')).toBe('private');
      f.panel().returnToChat();
      expect(f.observe).toHaveBeenCalledTimes(1);
      const [target, , withdraw] = f.observe.mock.calls[0]!;
      expect(target.signal.aborted).toBe(false);
      expect(events).toHaveBeenCalledTimes(1);
      const retired = new Promise<void>((resolve) =>
        original.signal.addEventListener('abort', () => resolve(), {
          once: true,
        }),
      );
      streams[0]!.close();
      await retired;
      expect(target.signal.aborted).toBe(true);
      expect(original.signal.aborted).toBe(true);
      expect(original.getData('topics')).toBeUndefined();
      await f.carrier.open(f.moduleId);
      expect(f.observe).toHaveBeenCalledTimes(2);
      expect(events).toHaveBeenCalledTimes(2);
      withdraw();
      expect(f.panel().queries!.signal.aborted).toBe(false);
      f.observe.mock.calls[1]![2]();
      expect(f.current()).toBeNull();
    } finally {
      f.lifetime.abort();
      owner.abort();
      vi.unstubAllGlobals();
    }
  },
);

it('releases a cancelled open before a shared hover grant is ready and keeps the prefetch live', async () => {
  const lifetime = new AbortController();
  const doc = createWorkbenchQueryDocument(
    {
      organizationId: 'org-a',
      personId: 'person-a',
      documentGeneration: 'hover',
    },
    lifetime.signal,
  );
  const ready = Promise.withResolvers<void>();
  const f = fixture(brandMediaRelease.moduleId, undefined, undefined, {
    open(selection, grant, signal) {
      const scope = doc.openWorkspaceScope(
        {
          workspaceId: selection.scope.workspaceId,
          moduleId: grant.release.moduleId,
        },
        signal,
      );
      return { scope, render: (children) => children };
    },
    async prefetch(_, scope) {
      await scope.setData('seed', 'hover');
    },
  });
  try {
    f.observe.mockReturnValueOnce(ready.promise);
    const hover = f.carrier.prefetch!(f.moduleId, f.grant);
    await Promise.resolve();
    const [target, handshake] = f.observe.mock.calls[0]!;
    const listeners = () => getEventListeners(target.signal, 'abort').length;
    const baseline = listeners();
    const permission = Promise.withResolvers<EmployeePluginGrant>();
    f.authorize.mockReturnValueOnce(permission.promise);
    const caller = new AbortController();
    const opening = f.carrier.open(f.moduleId, undefined, caller.signal);
    permission.resolve(f.grant);
    await permission.promise;
    expect(listeners()).toBe(baseline + 1);
    caller.abort();
    await expect(opening).rejects.toBeInstanceOf(
      EmployeePluginUnavailableError,
    );
    expect(listeners()).toBe(baseline);
    expect(handshake.aborted).toBe(false);
    expect(f.current()).toBeNull();

    ready.resolve();
    await hover;
    expect(f.current()).toBeNull();
    await f.carrier.open(f.moduleId);
    expect(f.panel().queries!.getData('seed')).toBe('hover');
    expect(f.observe).toHaveBeenCalledOnce();
    expect(
      getEventListeners(f.authorize.mock.calls[1]![2], 'abort'),
    ).toHaveLength(0);
  } finally {
    ready.resolve();
    f.lifetime.abort();
    lifetime.abort();
  }
});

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
