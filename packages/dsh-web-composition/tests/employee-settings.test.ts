import { act, createElement, StrictMode, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import { Context } from '@deepseek-ai/cordis';
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots';
import type { SettingsLauncherOwnerProps } from '@deepseek-ai/dsh-client-ui-settings/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apply, bindEmployeeSettings } from '../src/employee-settings';
import { EmployeeSettingsModel } from '../src/employee-settings-model';
import type {
  EmployeeSettingsOptions,
  EmployeeSettingsScope,
} from '../src/employee-settings-port';
import { nativeClientModule } from './native-client-module.mjs';
import { createSettingsHost } from './fixtures/employee-settings/host';
import { createLauncherMount } from './fixtures/employee-settings/launcher-mount';

const contexts: Context[] = [];
const models: EmployeeSettingsModel[] = [];
const mounts: Awaited<ReturnType<typeof createLauncherMount>>[] = [];
afterEach(async () => {
  for (const mount of mounts.splice(0)) await mount.dispose();
  for (const model of models.splice(0)) model.dispose();
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose();
});

function setupModel(notifications = false) {
  const host = createSettingsHost();
  const model = new EmployeeSettingsModel(host.port, notifications);
  models.push(model);
  const scope = () => model.getSnapshot().scope!;
  return { host, model, scope };
}

function nativeLauncher(settingsOpen = false): SettingsLauncherOwnerProps {
  return {
    wide: true,
    settingsOpen,
    openSettings: vi.fn(),
    openOnboarding: vi.fn(),
  };
}

describe('trusted employee settings actions', () => {
  it('opens the real account owner and then closes the native panel', () => {
    const { host, model, scope } = setupModel();
    const close = vi.fn();
    expect(model.openAccount(scope(), close)).toBe(true);
    expect(host.port.openAccountSettings).toHaveBeenCalledWith(scope());
    expect(close).toHaveBeenCalledOnce();
  });

  it('does not dismiss the panel when the owner cannot open the account', () => {
    const { host, model, scope } = setupModel();
    const close = vi.fn();
    host.port.openAccountSettings = () => {
      throw new Error('owner unavailable');
    };
    expect(() => model.openAccount(scope(), close)).toThrow(
      'owner unavailable',
    );
    expect(close).not.toHaveBeenCalled();
  });

  it('does not close a new identity panel when account navigation changes the binding synchronously', () => {
    const { host, model, scope } = setupModel();
    const close = vi.fn();
    host.port.openAccountSettings = () =>
      host.update({ scopeKey: 'person-b/employee-b/binding-2' });
    model.openAccount(scope(), close);
    expect(close).not.toHaveBeenCalled();
  });

  it('passes the current abort signal to existing preference actions, without writing a local value', () => {
    const { host, model, scope } = setupModel();
    model.reloadPreferences(scope());
    model.setStreamingOutput(scope(), false);
    expect(host.port.reloadPreferences).toHaveBeenCalledWith(scope());
    expect(host.port.setStreamingOutput).toHaveBeenCalledWith(scope(), false);
    expect(
      model.getSnapshot().snapshot?.preferences.values?.streamingOutput,
    ).toBe(true);
    host.update({
      preferences: {
        values: { streamingOutput: false },
        pending: false,
        error: null,
      },
    });
    expect(
      model.getSnapshot().snapshot?.preferences.values?.streamingOutput,
    ).toBe(false);
  });

  it('does not write before a value is read or while its real writer is pending', () => {
    const { host, model, scope } = setupModel();
    host.update({ preferences: { values: null, pending: false, error: null } });
    model.setStreamingOutput(scope(), false);
    host.update({
      preferences: {
        values: { streamingOutput: true },
        pending: true,
        error: null,
      },
    });
    model.setStreamingOutput(scope(), false);
    expect(host.port.setStreamingOutput).not.toHaveBeenCalled();
  });

  it('aborts old reads and rejects callbacks retained across a person/employee change and revocation', () => {
    const { host, model, scope } = setupModel(true);
    const old = scope();
    const close = vi.fn();
    host.update({
      scopeKey: 'person-b/employee-b/binding-2',
      preferences: {
        values: { streamingOutput: false },
        pending: false,
        error: null,
      },
    });
    expect(old.signal.aborted).toBe(true);
    expect(
      model.getSnapshot().snapshot?.preferences.values?.streamingOutput,
    ).toBe(false);
    model.openAccount(old, close);
    model.reloadPreferences(old);
    model.setStreamingOutput(old, true);
    model.reloadNotifications(old);
    model.setNotification(old, 'taskCompleted', true);
    expect(host.port.openAccountSettings).not.toHaveBeenCalled();
    expect(host.port.reloadPreferences).not.toHaveBeenCalled();
    expect(host.port.setStreamingOutput).not.toHaveBeenCalled();
    expect(host.port.notificationPreferences?.reload).not.toHaveBeenCalled();
    expect(host.port.notificationPreferences?.set).not.toHaveBeenCalled();
    const latest = scope();
    host.set(null);
    expect(latest.signal.aborted).toBe(true);
    expect(model.getSnapshot()).toEqual({ scope: null, snapshot: null });
    model.openAccount(latest, close);
    expect(close).not.toHaveBeenCalled();
  });

  it('does not revive a retained action when the same key returns after revocation', () => {
    const { host, model, scope } = setupModel();
    const originalSnapshot = host.port.getSnapshot();
    const old = scope();
    host.set(null);
    host.set(originalSnapshot);
    expect(scope()).not.toBe(old);
    expect(old.signal.aborted).toBe(true);
    model.setStreamingOutput(old, false);
    expect(host.port.setStreamingOutput).not.toHaveBeenCalled();
  });

  it('does not lose an identity change made while installing its source subscription', () => {
    const host = createSettingsHost();
    const subscribe = host.port.subscribe;
    host.port.subscribe = (listener) => {
      host.update({ scopeKey: 'person-b/employee-b/binding-2' });
      return subscribe(listener);
    };
    const model = new EmployeeSettingsModel(host.port);
    models.push(model);
    expect(model.getSnapshot().scope?.key).toBe(
      'person-b/employee-b/binding-2',
    );
  });
});

describe('native shell launcher lifetime', () => {
  it('forwards the actual native open callback/state and releases it on scope change', () => {
    const { host, model, scope } = setupModel();
    const native = nativeLauncher(true);
    const off = model.bindLauncher(scope(), native);
    const binding = [...host.launchers][0]!;
    expect(binding.settingsOpen).toBe(true);
    expect(binding.scopeKey).toBe(scope().key);
    binding.openSettings();
    expect(native.openSettings).toHaveBeenCalledOnce();
    host.update({ scopeKey: 'new/binding' });
    expect(host.launchers.size).toBe(0);
    binding.openSettings();
    expect(native.openSettings).toHaveBeenCalledOnce();
    off();
    expect(host.unbind).toHaveBeenCalledOnce();
  });

  it('invalidates a captured callback on same-scope disposal while a new launcher still opens', () => {
    const { host, model, scope } = setupModel();
    const currentScope = scope();
    const oldNative = nativeLauncher();
    const off = model.bindLauncher(currentScope, oldNative);
    const oldOpen = [...host.launchers][0]!.openSettings;
    off();
    oldOpen();
    expect(oldNative.openSettings).not.toHaveBeenCalled();
    expect(host.unbind).toHaveBeenCalledOnce();
    const nextNative = nativeLauncher();
    const nextOff = model.bindLauncher(currentScope, nextNative);
    const nextOpen = [...host.launchers][0]!.openSettings;
    oldOpen();
    nextOpen();
    expect(oldNative.openSettings).not.toHaveBeenCalled();
    expect(nextNative.openSettings).toHaveBeenCalledOnce();
    off();
    expect(host.unbind).toHaveBeenCalledOnce();
    expect(scope()).toBe(currentScope);
    expect(currentScope.signal.aborted).toBe(false);
    nextOff();
    nextOpen();
    expect(nextNative.openSettings).toHaveBeenCalledOnce();
    expect(host.unbind).toHaveBeenCalledTimes(2);
  });

  it('invalidates before owner cleanup, including a reentrant callback and cleanup error', () => {
    const { host, model, scope } = setupModel();
    const native = nativeLauncher();
    let capturedOpen = () => {};
    const unbind = vi.fn(() => {
      capturedOpen();
      throw new Error('owner cleanup failed');
    });
    host.port.bindNativeLauncher = (launcher) => {
      capturedOpen = launcher.openSettings;
      return unbind;
    };
    const off = model.bindLauncher(scope(), native);
    expect(() => off()).toThrow('owner cleanup failed');
    capturedOpen();
    expect(native.openSettings).not.toHaveBeenCalled();
    off();
    expect(unbind).toHaveBeenCalledOnce();
  });

  it('immediately releases a launcher when the owner changes identity during binding', () => {
    const { host, model, scope } = setupModel();
    const bind = host.port.bindNativeLauncher;
    host.port.bindNativeLauncher = (launcher) => {
      const off = bind(launcher);
      host.update({ scopeKey: 'new/binding' });
      return off;
    };
    model.bindLauncher(scope(), nativeLauncher());
    expect(host.launchers.size).toBe(0);
  });

  it('aborts, unsubscribes and releases every binding even when one cleanup fails', () => {
    const { host, model, scope } = setupModel();
    const originalScope = scope();
    const off = vi.fn();
    host.port.bindNativeLauncher = () =>
      off.mock.calls.length === 0
        ? () => {
            off();
            throw new Error('first cleanup failed');
          }
        : off;
    model.bindLauncher(scope(), nativeLauncher());
    model.bindLauncher(scope(), nativeLauncher());
    expect(() => model.dispose()).toThrow(AggregateError);
    expect(off).toHaveBeenCalledTimes(2);
    expect(originalScope.signal.aborted).toBe(true);
    expect(host.listeners.size).toBe(0);
    expect(model.getSnapshot()).toEqual({ scope: null, snapshot: null });
  });

  it('still publishes the cleared identity when a launcher cleanup reports a failure', () => {
    const { host, model, scope } = setupModel();
    host.port.bindNativeLauncher = () => () => {
      throw new Error('owner cleanup failed');
    };
    model.bindLauncher(scope(), nativeLauncher());
    const changed = vi.fn();
    model.subscribe(changed);
    expect(() => host.set(null)).toThrow(AggregateError);
    expect(model.getSnapshot()).toEqual({ scope: null, snapshot: null });
    expect(changed).toHaveBeenCalledOnce();
  });

  it('still aborts and releases launchers when the source unsubscriber reports a failure', () => {
    const host = createSettingsHost();
    const subscribe = host.port.subscribe;
    host.port.subscribe = (listener) => {
      const off = subscribe(listener);
      return () => {
        off();
        throw new Error('source cleanup failed');
      };
    };
    const model = new EmployeeSettingsModel(host.port);
    models.push(model);
    const scope = model.getSnapshot().scope!;
    model.bindLauncher(scope, nativeLauncher());
    const changed = vi.fn();
    model.subscribe(changed);
    expect(() => model.dispose()).toThrow();
    expect(scope.signal.aborted).toBe(true);
    expect(host.listeners.size).toBe(0);
    expect(host.launchers.size).toBe(0);
    expect(model.getSnapshot()).toEqual({ scope: null, snapshot: null });
    expect(changed).toHaveBeenCalledOnce();
  });
});

describe('notification feature gate', () => {
  it('never reads or writes hidden notifications, even if a preference port is present', () => {
    const { host, model, scope } = setupModel();
    model.reloadNotifications(scope());
    model.setNotification(scope(), 'taskCompleted', true);
    expect(host.port.notificationPreferences?.reload).not.toHaveBeenCalled();
    expect(host.port.notificationPreferences?.set).not.toHaveBeenCalled();
  });

  it('requires the named preference port when explicitly enabled', () => {
    const host = createSettingsHost();
    delete host.port.notificationPreferences;
    expect(() => new EmployeeSettingsModel(host.port, true)).toThrow(
      'preference port is required',
    );
    expect(host.listeners.size).toBe(0);
  });

  it('writes only the named current preference and renders the owner result, with no delivery call', () => {
    const { host, model, scope } = setupModel(true);
    model.reloadNotifications(scope());
    model.setNotification(scope(), 'needsConfirmation', true);
    expect(host.port.notificationPreferences?.reload).toHaveBeenCalledWith(
      scope(),
    );
    expect(host.port.notificationPreferences?.set).toHaveBeenCalledWith(
      scope(),
      'needsConfirmation',
      true,
    );
    expect(model.getSnapshot().snapshot?.notifications?.values).toEqual({
      taskCompleted: false,
      needsConfirmation: false,
    });
    host.update({
      notifications: {
        values: { taskCompleted: false, needsConfirmation: true },
        pending: false,
        error: null,
      },
    });
    expect(
      model.getSnapshot().snapshot?.notifications?.values?.needsConfirmation,
    ).toBe(true);
    host.update({
      notifications: { values: null, pending: true, error: null },
    });
    model.setNotification(scope(), 'taskCompleted', true);
    expect(host.port.notificationPreferences?.set).toHaveBeenCalledTimes(1);
  });
});

type Seats =
  | 'settings.section'
  | 'settings.general.item'
  | 'settings.launcher'
  | 'settings.action';
function TestRoot({ renderSlot }: PropsRenderSlots<Seats>) {
  return createElement(
    'main',
    {},
    renderSlot('settings.general.item', {}),
    renderSlot('settings.section', { close: () => {} }),
  );
}

async function setupSlots(
  notifications?: boolean,
  bind = true,
  renderLauncher?: EmployeeSettingsOptions['renderLauncher'],
) {
  const ctx = new Context();
  contexts.push(ctx);
  const renderer = nativeClientModule(
    '@deepseek-ai/dsh-client-ui-renderer',
  ) as { apply: (ctx: Context) => void };
  renderer.apply(ctx);
  const host = createSettingsHost();
  if (bind) bindEmployeeSettings(ctx, host.port);
  const options = { notifications, renderLauncher };
  const plugin = ctx.plugin({ inject: ['slots'], apply }, options);
  await plugin;
  const declare = () =>
    ctx.slots.register(
      {
        name: 'root',
        children: {
          'settings.section': { kind: 'list', scope: 'root' },
          'settings.general.item': { kind: 'list', scope: 'root' },
          'settings.general.group.display.item': {
            kind: 'list',
            scope: 'root',
          },
          'settings.launcher': { kind: 'single', scope: 'root' },
          'settings.action': { kind: 'list', scope: 'root' },
        },
      },
      TestRoot,
    );
  const remove = declare();
  // The released renderer is browser-only. Exercise its real winning entries
  // here; full native-shell rendering is covered by the prepared browser suite.
  const html = () =>
    [
      ...ctx.slots.entriesOfSlot('settings.general.item'),
      ...ctx.slots.entriesOfSlot('settings.section'),
    ]
      .map((entry) =>
        renderToStaticMarkup(
          createElement(
            entry.component as ComponentType<{ close: () => void }>,
            { close: () => {} },
          ),
        ),
      )
      .join('');
  return { ctx, host, plugin, declare, remove, html, options };
}

function launcherElement(ctx: Context, native: SettingsLauncherOwnerProps) {
  return createElement(
    ctx.slots.entriesOfSlot('settings.launcher')[0]!
      .component as ComponentType<SettingsLauncherOwnerProps>,
    native,
  );
}

describe('optional rendered native launcher', () => {
  it('renders the owner public Button in SSR without binding or exposing raw actions', async () => {
    const seen: SettingsLauncherOwnerProps[] = [];
    const { ctx, host } = await setupSlots(undefined, true, (props) => {
      seen.push(props);
      return createElement(Button, { onClick: props.openSettings }, '设置');
    });
    const native = nativeLauncher(true);
    const output = renderToStaticMarkup(launcherElement(ctx, native));
    expect(output).toContain('设置');
    expect(output).toContain('<button');
    expect(host.launchers.size).toBe(0);
    expect(seen[0]!.settingsOpen).toBe(true);
    expect(seen[0]!.wide).toBe(true);
    expect(seen[0]!.openSettings).not.toBe(native.openSettings);
    seen[0]!.openSettings();
    seen[0]!.openOnboarding('welcome');
    expect(native.openSettings).not.toHaveBeenCalled();
    expect(native.openOnboarding).not.toHaveBeenCalled();
  });

  it('keeps the default null output and still binds/releases in a real React effect', async () => {
    const { ctx, host } = await setupSlots();
    const element = launcherElement(ctx, nativeLauncher());
    expect(renderToStaticMarkup(element)).toBe('');
    expect(host.launchers.size).toBe(0);
    const mount = await createLauncherMount();
    mounts.push(mount);
    await mount.render(element);
    expect(host.launchers.size).toBe(1);
    await mount.unmount();
    expect(host.launchers.size).toBe(0);
  });

  it('replaces same-scope rendered actions without reviving captured old callbacks', async () => {
    const seen: SettingsLauncherOwnerProps[] = [];
    const duringRender: number[] = [];
    const { ctx, host } = await setupSlots(undefined, true, (props) => {
      seen.push(props);
      duringRender.push(host.launchers.size);
      return null;
    });
    const mount = await createLauncherMount();
    mounts.push(mount);
    const native = nativeLauncher();
    await mount.render(launcherElement(ctx, native));
    expect(duringRender[0]).toBe(0);
    const firstRender = seen[0]!;
    const old = seen.at(-1)!;
    firstRender.openSettings();
    expect(native.openSettings).not.toHaveBeenCalled();
    old.openSettings();
    old.openOnboarding('welcome');
    expect(native.openSettings).toHaveBeenCalledOnce();
    expect(native.openOnboarding).toHaveBeenCalledOnce();
    expect(native.openOnboarding).toHaveBeenCalledWith('welcome');
    const nextNative = {
      ...nativeLauncher(true),
      wide: false,
      settingsShortcut: { keys: ['Ctrl', ','], aria: 'Control+Comma' },
    };
    await mount.render(launcherElement(ctx, nextNative));
    const next = seen.at(-1)!;
    old.openSettings();
    old.openOnboarding('welcome');
    expect(native.openSettings).toHaveBeenCalledOnce();
    expect(native.openOnboarding).toHaveBeenCalledOnce();
    expect(next.settingsOpen).toBe(true);
    expect(next.wide).toBe(false);
    expect(next.settingsShortcut).toBe(nextNative.settingsShortcut);
    next.openSettings();
    expect(nextNative.openSettings).toHaveBeenCalledOnce();
    await mount.render(null);
    next.openSettings();
    next.openOnboarding('welcome');
    expect(nextNative.openSettings).toHaveBeenCalledOnce();
    expect(nextNative.openOnboarding).not.toHaveBeenCalled();
    expect(host.launchers.size).toBe(0);
    await mount.render(launcherElement(ctx, nextNative));
    const remounted = seen.at(-1)!;
    next.openSettings();
    remounted.openSettings();
    expect(nextNative.openSettings).toHaveBeenCalledTimes(2);
    await mount.unmount();
    remounted.openSettings();
    expect(nextNative.openSettings).toHaveBeenCalledTimes(2);
  });

  it('invalidates rendered callbacks immediately on identity change and revocation', async () => {
    const seen: SettingsLauncherOwnerProps[] = [];
    const { ctx, host } = await setupSlots(undefined, true, (props) => {
      seen.push(props);
      return null;
    });
    const mount = await createLauncherMount();
    mounts.push(mount);
    const native = nativeLauncher();
    await mount.render(launcherElement(ctx, native));
    const old = seen.at(-1)!;
    await act(async () => host.update({ scopeKey: 'other/person/binding' }));
    old.openSettings();
    expect(native.openSettings).not.toHaveBeenCalled();
    const next = seen.at(-1)!;
    next.openSettings();
    expect(native.openSettings).toHaveBeenCalledOnce();
    await act(async () => host.set(null));
    next.openSettings();
    expect(native.openSettings).toHaveBeenCalledOnce();
    expect(host.launchers.size).toBe(0);
  });

  it('keeps StrictMode replay and slot removal from reviving old rendered actions', async () => {
    const seen: SettingsLauncherOwnerProps[] = [];
    const { ctx, host, remove } = await setupSlots(undefined, true, (props) => {
      seen.push(props);
      return null;
    });
    const bound: (() => void)[] = [];
    const bind = host.port.bindNativeLauncher;
    host.port.bindNativeLauncher = (launcher) => {
      bound.push(launcher.openSettings);
      return bind(launcher);
    };
    const mount = await createLauncherMount();
    mounts.push(mount);
    const native = nativeLauncher();
    await mount.render(
      createElement(StrictMode, {}, launcherElement(ctx, native)),
    );
    expect(bound).toHaveLength(2);
    bound[0]!();
    expect(native.openSettings).not.toHaveBeenCalled();
    const live = seen.at(-1)!;
    live.openSettings();
    expect(native.openSettings).toHaveBeenCalledOnce();
    remove();
    await mount.render(null);
    live.openSettings();
    bound[1]!();
    expect(native.openSettings).toHaveBeenCalledOnce();
    expect(host.launchers.size).toBe(0);
  });

  it('invalidates rendered actions before an owner cleanup reenters and throws', async () => {
    const seen: SettingsLauncherOwnerProps[] = [];
    const { ctx, host } = await setupSlots(undefined, true, (props) => {
      seen.push(props);
      return null;
    });
    const bind = host.port.bindNativeLauncher;
    host.port.bindNativeLauncher = (launcher) => {
      const off = bind(launcher);
      return () => {
        off();
        seen.at(-1)!.openSettings();
        throw new Error('owner cleanup failed');
      };
    };
    const mount = await createLauncherMount();
    mounts.push(mount);
    const native = nativeLauncher();
    await mount.render(launcherElement(ctx, native));
    const live = seen.at(-1)!;
    await expect(mount.unmount()).rejects.toThrow('owner cleanup failed');
    live.openSettings();
    expect(native.openSettings).not.toHaveBeenCalled();
    expect(host.launchers.size).toBe(0);
  });
});

describe('public native settings assembly', () => {
  it('registers real account/business entries only after a trusted owner exists, with hidden notifications by default', async () => {
    const { ctx, host, html } = await setupSlots(undefined, false);
    expect(ctx.slots.entries('settings.section')).toHaveLength(0);
    bindEmployeeSettings(ctx, host.port);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(
      ctx.slots.entries('settings.section').map((entry) => entry.options.id),
    ).toEqual([
      'allrice-account',
      'allrice-computer',
      'allrice-work',
      'allrice-apps',
    ]);
    const output = html();
    expect(output).toContain('打开账号设置');
    expect(output).toContain('existing computer surface');
    expect(output).toContain('existing work surface');
    expect(output).toContain('existing apps surface');
    expect(output).toContain('aria-label="流式输出"');
    expect(output).not.toContain('任务完成通知');
    expect(output).not.toContain('设计预览');
    expect(output).not.toContain('API');
    expect(host.port.renderSection).toHaveBeenCalledTimes(3);
    for (const [, scope] of vi.mocked(host.port.renderSection).mock.calls)
      expect((scope as EmployeeSettingsScope).signal.aborted).toBe(false);
  });

  it('leaves all native general rows intact and restores shaded management rows on unload', async () => {
    const { ctx, plugin } = await setupSlots();
    const native = () => createElement('span', {}, 'native');
    for (const id of [
      'language',
      'appearance',
      'font-size',
      'transcript-view',
      'current-version',
    ])
      ctx.slots.register({ name: 'settings.general.item', id }, native);
    const display = 'settings.general.group.display.item';
    for (const id of ['permission', 'developer-tools', 'new-file-preview'])
      ctx.slots.register({ name: display, id }, native);
    ctx.slots.register(
      { name: 'settings.action', id: 'open-document' },
      native,
    );
    const nativeIds = () =>
      ctx.slots
        .entriesOfSlot('settings.general.item')
        .filter((entry) => entry.component === native)
        .map((entry) => entry.options.id);
    expect(nativeIds()).toEqual([
      'language',
      'appearance',
      'font-size',
      'transcript-view',
      'current-version',
    ]);
    expect(
      ctx.slots.entriesOfSlot(display).map(({ component }) => component),
    ).not.toContain(native);
    expect(
      (
        ctx.slots.entriesOfSlot('settings.action')[0]!.component as () => null
      )(),
    ).toBeNull();
    await plugin.dispose();
    expect(
      ctx.slots
        .entriesOfSlot(display)
        .filter(({ component }) => component === native)
        .map(({ options }) => options.id),
    ).toEqual(['permission', 'developer-tools', 'new-file-preview']);
    expect(ctx.slots.entries('settings.section')).toHaveLength(0);
    expect(ctx.slots.entriesOfSlot('settings.action')[0]?.component).toBe(
      native,
    );
  });

  it('rebinds exactly once after native slot declarations are destroyed and recreated', async () => {
    const { ctx, remove, declare } = await setupSlots();
    remove();
    declare();
    expect(ctx.slots.entries('settings.section')).toHaveLength(4);
    expect(
      ctx.slots
        .entries('settings.general.item')
        .filter((entry) => entry.options.id === 'allrice-streaming-output'),
    ).toHaveLength(1);
    expect(ctx.slots.entries('settings.launcher')).toHaveLength(1);
  });

  it('does not expose hidden notifications when a caller mutates an old options object', async () => {
    const { ctx, options, remove, declare } = await setupSlots(false);
    options.notifications = true;
    remove();
    declare();
    expect(
      ctx.slots
        .entries('settings.general.item')
        .some((entry) => entry.options.id === 'allrice-notifications'),
    ).toBe(false);
  });

  it('renders enabled notification controls only from the authoritative preference snapshot', async () => {
    const { host, html } = await setupSlots(true);
    expect(html()).toContain('aria-label="任务完成通知"');
    expect(html()).toContain('aria-label="需要确认通知"');
    host.update({
      notifications: { values: null, pending: true, error: null },
    });
    expect(html()).not.toContain('aria-label="任务完成通知"');
    expect(html()).toContain('正在读取通知偏好');
    host.update({
      notifications: {
        values: null,
        pending: false,
        error: '通知偏好读取失败',
      },
    });
    expect(html()).toContain('通知偏好读取失败');
    expect(html()).toContain('重新读取');
  });

  it('removes prior identity content immediately after revocation', async () => {
    const { host, html } = await setupSlots();
    expect(html()).toContain('existing computer surface');
    host.set(null);
    const output = html();
    expect(output).not.toContain('existing computer surface');
    expect(output).not.toContain('aria-label="流式输出"');
    expect(output).toContain('当前设置不可用');
  });

  it('hides composer-enter in workbench settings, normalizes legacy steer once per revision, and keeps other native items', async () => {
    const ctx = new Context();
    contexts.push(ctx);
    const renderer = nativeClientModule(
      '@deepseek-ai/dsh-client-ui-renderer',
    ) as { apply: (ctx: Context) => void };
    renderer.apply(ctx);
    const listeners = new Set<() => void>();
    let snapshot: {
      value?: { busyEnter?: string };
      revision?: number;
      writable: boolean;
    } = { value: { busyEnter: 'steer' }, revision: 3, writable: false };
    const set = vi.fn(async (_field: string, value: string) => {
      snapshot = { value: { busyEnter: value }, revision: 4, writable: true };
      for (const listener of listeners) listener();
      return true;
    });
    const configForms = {
      get: vi.fn((ns: string) => {
        expect(ns).toBe('ui-conversation');
        return {
          getSnapshot: () => snapshot,
          subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          set,
        };
      }),
    };
    ctx.provide('configForms' as never, configForms as never);
    const owner = () => createElement('div');
    ctx.slots.register(
      {
        name: 'root',
        children: {
          'settings.general.item': { kind: 'list', scope: 'root' },
          'settings.general.group.display.item': {
            kind: 'list',
            scope: 'root',
          },
          'settings.general.group.interaction.item': {
            kind: 'list',
            scope: 'root',
          },
          'settings.action': { kind: 'list', scope: 'root' },
        },
      },
      owner,
    );
    const native = () => createElement('span', {}, 'native');
    for (const id of ['appearance', 'font-size', 'transcript-view'])
      ctx.slots.register({ name: 'settings.general.item', id }, native);
    const display = 'settings.general.group.display.item';
    const interaction = 'settings.general.group.interaction.item';
    for (const id of ['permission', 'developer-tools', 'new-file-preview'])
      ctx.slots.register({ name: display, id }, native);
    ctx.slots.register({ name: interaction, id: 'composer-enter' }, native);
    const plugin = ctx.plugin(
      { name: 'allrice-employee-settings-workbench', inject: ['slots'], apply },
      { workbench: true },
    );
    await plugin;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const nativeIds = () =>
      ctx.slots
        .entriesOfSlot('settings.general.item')
        .filter((entry) => entry.component === native)
        .map((entry) => entry.options.id);
    expect(nativeIds()).toEqual(['appearance', 'font-size', 'transcript-view']);
    for (const name of [display, interaction])
      expect(
        ctx.slots.entriesOfSlot(name).map(({ component }) => component),
      ).not.toContain(native);
    // Read-only / loading host must not issue a doomed settings/mutate write.
    expect(set).not.toHaveBeenCalled();

    // Once writable, legacy steer normalizes to queue once.
    snapshot = { value: { busyEnter: 'steer' }, revision: 3, writable: true };
    for (const listener of listeners) listener();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(set).toHaveBeenCalledExactlyOnceWith('busyEnter', 'queue');
    expect(snapshot).toEqual({
      value: { busyEnter: 'queue' },
      revision: 4,
      writable: true,
    });

    // Failed write at a fixed revision must not trigger a retry loop.
    set.mockClear();
    set.mockImplementation(async () => {
      for (const listener of listeners) listener();
      return false;
    });
    snapshot = { value: { busyEnter: 'steer' }, revision: 9, writable: true };
    for (const listener of listeners) listener();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(set).toHaveBeenCalledExactlyOnceWith('busyEnter', 'queue');

    await plugin.dispose();
    expect(ctx.slots.entriesOfSlot(interaction)[0]?.component).toBe(native);
    expect(
      ctx.slots
        .entriesOfSlot(display)
        .filter(({ component }) => component === native)
        .map(({ options }) => options.id),
    ).toEqual(['permission', 'developer-tools', 'new-file-preview']);
  });

  it('hides native QueueDock only when Account Workbench owns the queue dock', async () => {
    const scope = globalThis as typeof globalThis & {
      window?: { __ALLRICE_ACCOUNT_WORKBENCH__?: { loginSessionId?: string } };
    };
    const previousWindow = scope.window;
    scope.window = {
      __ALLRICE_ACCOUNT_WORKBENCH__: { loginSessionId: 'login-1' },
    };
    try {
      const ctx = new Context();
      contexts.push(ctx);
      const renderer = nativeClientModule(
        '@deepseek-ai/dsh-client-ui-renderer',
      ) as { apply: (ctx: Context) => void };
      renderer.apply(ctx);
      ctx.slots.register(
        {
          name: 'root',
          children: {
            'conversation.input.dock': { kind: 'list', scope: 'session' },
            'settings.general.item': { kind: 'list', scope: 'root' },
            'settings.action': { kind: 'list', scope: 'root' },
          },
        },
        () => createElement('div'),
      );
      const nativeQueue = () => createElement('div', {}, 'native-queue');
      const allriceQueue = () => createElement('div', {}, 'allrice-queue');
      ctx.slots.register(
        { name: 'conversation.input.dock', id: 'queue', order: 20 },
        nativeQueue,
      );
      ctx.slots.register(
        {
          name: 'conversation.input.dock',
          id: 'allrice-account-task-queue',
          order: 20,
        },
        allriceQueue,
      );
      const plugin = ctx.plugin(
        {
          name: 'allrice-employee-settings-account-queue',
          inject: ['slots'],
          apply,
        },
        { workbench: true },
      );
      await plugin;
      const dockById = () =>
        new Map(
          ctx.slots
            .entriesOfSlot('conversation.input.dock')
            .map((entry) => [entry.options.id, entry.component]),
        );
      expect(dockById().get('allrice-account-task-queue')).toBe(allriceQueue);
      expect(dockById().get('queue')).not.toBe(nativeQueue);
      expect((dockById().get('queue') as () => null)()).toBeNull();
      await plugin.dispose();
      expect(dockById().get('queue')).toBe(nativeQueue);

      // Without loginSessionId, allrice-account-task-queue does not mount so native QueueDock stays intact.
      scope.window.__ALLRICE_ACCOUNT_WORKBENCH__ = {};
      const missingLogin = ctx.plugin(
        {
          name: 'allrice-employee-settings-no-login-queue',
          inject: ['slots'],
          apply,
        },
        { workbench: true },
      );
      await missingLogin;
      expect(dockById().get('queue')).toBe(nativeQueue);
      await missingLogin.dispose();

      // Without Account Workbench active, native QueueDock stays intact.
      delete scope.window.__ALLRICE_ACCOUNT_WORKBENCH__;
      const nonAccount = ctx.plugin(
        {
          name: 'allrice-employee-settings-non-account-queue',
          inject: ['slots'],
          apply,
        },
        { workbench: true },
      );
      await nonAccount;
      expect(dockById().get('queue')).toBe(nativeQueue);
      await nonAccount.dispose();
    } finally {
      if (previousWindow === undefined) delete scope.window;
      else scope.window = previousWindow;
    }
  });
});
