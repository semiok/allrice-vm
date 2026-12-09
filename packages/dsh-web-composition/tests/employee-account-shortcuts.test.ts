import { Context } from '@deepseek-ai/cordis';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterEach, expect, it, vi } from 'vitest';
import {
  accountDisabledShortcuts,
  bindEmployeeAccountShortcuts,
} from '../src/employee-account-shortcuts';

const require = createRequire(import.meta.url);
const contexts: Context[] = [];
const cleanups: (() => void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  for (const context of contexts.splice(0)) await context.fiber.dispose();
  vi.restoreAllMocks();
});

function createWindowShortcutEnvironment() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const addEventListener = (type: string, fn: (event: unknown) => void) => {
    let set = listeners.get(type);
    if (!set) {
      set = new Set();
      listeners.set(type, set);
    }
    set.add(fn);
  };
  const removeEventListener = (type: string, fn: (event: unknown) => void) => {
    listeners.get(type)?.delete(fn);
  };
  const fakeDocument = {
    documentElement: { dataset: {} },
    body: {
      querySelector: () => null,
    },
    querySelectorAll: () => [],
    addEventListener,
    removeEventListener,
  };
  const fakeWindow = {
    document: fakeDocument,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    addEventListener,
    removeEventListener,
    localStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
  };
  const fakeNavigator = {
    platform: 'MacIntel',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
  };
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevNavigator = globalThis.navigator;
  const prevObserver = globalThis.MutationObserver;
  const prevElement = (globalThis as Record<string, unknown>).Element;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: fakeWindow,
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: fakeDocument,
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: fakeNavigator,
  });
  Object.defineProperty(globalThis, 'MutationObserver', {
    configurable: true,
    value: class {
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  });
  Object.defineProperty(globalThis, 'Element', {
    configurable: true,
    value: class {},
  });
  cleanups.push(() => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: prevWindow,
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: prevDocument,
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: prevNavigator,
    });
    Object.defineProperty(globalThis, 'MutationObserver', {
      configurable: true,
      value: prevObserver,
    });
    Object.defineProperty(globalThis, 'Element', {
      configurable: true,
      value: prevElement,
    });
  });

  const dispatchKeydown = (init: {
    code: string;
    key: string;
    metaKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
  }) => {
    let prevented = false;
    const event = {
      type: 'keydown',
      code: init.code,
      key: init.key,
      metaKey: Boolean(init.metaKey),
      ctrlKey: Boolean(init.ctrlKey),
      altKey: Boolean(init.altKey),
      shiftKey: Boolean(init.shiftKey),
      repeat: false,
      isComposing: false,
      defaultPrevented: false,
      target: null,
      composedPath: () => [],
      getModifierState: () => false,
      preventDefault() {
        prevented = true;
        this.defaultPrevented = true;
      },
    };
    for (const listener of listeners.get('keydown') ?? []) listener(event);
    return prevented;
  };
  return { dispatchKeydown };
}

function loadRealShortcutsService() {
  const pkgPath =
    require.resolve('@deepseek-ai/dsh-client-ui-workspace/package.json');
  const workspaceRequire = createRequire(pkgPath);
  const shortcutsClientPath = workspaceRequire.resolve(
    '@deepseek-ai/dsh-client-shortcuts/client',
  );
  const code = readFileSync(shortcutsClientPath, 'utf8');
  let loaded: unknown;
  const loader = {
    load(entry: { factory: (req: (id: string) => unknown) => unknown }) {
      loaded = entry.factory((id) =>
        id === '@deepseek-ai/dsh-client-ui-primitives'
          ? {
              modalSelector: '[role="dialog"]',
              observeComposition: () => ({
                guards: () => false,
                isComposing: () => false,
                wasComposing: () => false,
                reset: () => {},
                dispose: () => {},
              }),
            }
          : workspaceRequire(id),
      );
    },
  };
  const prevLoader = (globalThis.window as Record<string, unknown>)
    .__ModuleLoader__;
  (globalThis.window as Record<string, unknown>).__ModuleLoader__ = loader;
  try {
    new Function(code)();
  } finally {
    if (prevLoader === undefined) {
      delete (globalThis.window as Record<string, unknown>).__ModuleLoader__;
    } else {
      (globalThis.window as Record<string, unknown>).__ModuleLoader__ =
        prevLoader;
    }
  }
  return loaded as new (ctx: Context) => {
    catalog: { getSnapshot(): readonly { id: string }[] };
    register(command: Record<string, unknown>): () => void;
  };
}

function makeCommand(
  id: string,
  code: string,
  desktopModifiers: readonly string[],
  webMacModifiers: readonly string[],
  onRun: () => void,
) {
  return {
    id,
    label: () => id,
    aliases: [id],
    defaults: {
      'desktop:macos': { code, modifiers: desktopModifiers },
      'desktop:windows': { code, modifiers: desktopModifiers },
      'desktop:linux': { code, modifiers: desktopModifiers },
      'web:macos': { code, modifiers: webMacModifiers },
    },
    regions: ['page', 'editable', 'terminal'],
    modals: [],
    resolve: () => ({
      status: 'handled',
      run: onRun,
    }),
  };
}

it('withdraws pre-registered session.fork from the real DSH ShortcutsService while keeping session.archive active', async () => {
  const { dispatchKeydown } = createWindowShortcutEnvironment();
  const ShortcutsService = loadRealShortcutsService();
  const ctx = new Context();
  contexts.push(ctx);
  ctx.provide('locale', {
    subscribe: () => () => {},
  });
  const service = ctx.plugin(ShortcutsService);
  await service;
  // Wait for ShortcutsService's async webShortcutStorage.get() hydration.
  await Promise.resolve();
  await Promise.resolve();

  const shortcuts = ctx.get('shortcuts' as never) as {
    catalog: { getSnapshot(): readonly { id: string }[] };
    register(command: Record<string, unknown>): () => void;
  };
  const forkRun = vi.fn();
  const archiveRun = vi.fn();
  shortcuts.register(
    makeCommand(
      'session.fork',
      'KeyF',
      ['primary', 'alt'],
      ['primary', 'shift'],
      forkRun,
    ),
  );
  shortcuts.register(
    makeCommand(
      'session.archive',
      'KeyA',
      ['primary', 'shift'],
      ['primary', 'alt'],
      archiveRun,
    ),
  );
  await Promise.resolve();
  await Promise.resolve();
  expect(shortcuts.catalog.getSnapshot().map((row) => row.id)).toEqual([
    'session.fork',
    'session.archive',
  ]);

  const lifetime = new AbortController();
  bindEmployeeAccountShortcuts(ctx, lifetime.signal);
  await Promise.resolve();
  await Promise.resolve();

  expect(accountDisabledShortcuts.has('session.fork')).toBe(true);
  expect(shortcuts.catalog.getSnapshot().map((row) => row.id)).toEqual([
    'session.archive',
  ]);
  expect(
    dispatchKeydown({
      code: 'KeyF',
      key: 'F',
      metaKey: true,
      shiftKey: true,
    }),
  ).toBe(false);
  expect(forkRun).not.toHaveBeenCalled();

  expect(
    dispatchKeydown({
      code: 'KeyA',
      key: 'a',
      metaKey: true,
      altKey: true,
    }),
  ).toBe(true);
  expect(archiveRun).toHaveBeenCalledOnce();

  lifetime.abort();
  await Promise.resolve();
  await Promise.resolve();
  expect(shortcuts.catalog.getSnapshot().map((row) => row.id)).toEqual([
    'session.archive',
    'session.fork',
  ]);
});

it('blocks session.fork registered after binding while allowing session.archive', async () => {
  const { dispatchKeydown } = createWindowShortcutEnvironment();
  const ShortcutsService = loadRealShortcutsService();
  const ctx = new Context();
  contexts.push(ctx);
  ctx.provide('locale', {
    subscribe: () => () => {},
  });
  await ctx.plugin(ShortcutsService);
  await Promise.resolve();
  await Promise.resolve();

  const lifetime = new AbortController();
  bindEmployeeAccountShortcuts(ctx, lifetime.signal);
  await Promise.resolve();

  const shortcuts = ctx.get('shortcuts' as never) as {
    catalog: { getSnapshot(): readonly { id: string }[] };
    register(command: Record<string, unknown>): () => void;
  };
  const forkRun = vi.fn();
  const archiveRun = vi.fn();
  const offFork = shortcuts.register(
    makeCommand(
      'session.fork',
      'KeyF',
      ['primary', 'alt'],
      ['primary', 'shift'],
      forkRun,
    ),
  );
  shortcuts.register(
    makeCommand(
      'session.archive',
      'KeyA',
      ['primary', 'shift'],
      ['primary', 'alt'],
      archiveRun,
    ),
  );
  await Promise.resolve();
  await Promise.resolve();

  expect(shortcuts.catalog.getSnapshot().map((row) => row.id)).toEqual([
    'session.archive',
  ]);
  expect(
    dispatchKeydown({
      code: 'KeyF',
      key: 'F',
      metaKey: true,
      shiftKey: true,
    }),
  ).toBe(false);
  expect(forkRun).not.toHaveBeenCalled();
  expect(
    dispatchKeydown({
      code: 'KeyA',
      key: 'a',
      metaKey: true,
      altKey: true,
    }),
  ).toBe(true);
  expect(archiveRun).toHaveBeenCalledOnce();

  offFork();
  lifetime.abort();
  await Promise.resolve();
  // Because offFork() disposed the suppressed registration before abort,
  // aborting does not resurrect a disposed shortcut.
  expect(shortcuts.catalog.getSnapshot().map((row) => row.id)).toEqual([
    'session.archive',
  ]);
});
