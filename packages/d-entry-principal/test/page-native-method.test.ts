import { dEntryProfileArtifactEntry } from '@allrice/contracts';
import type { InvocationDescriptor } from '@deepseek-ai/dsh-typert-protocol';
import { expect, it } from 'vitest';
import { z } from 'zod';
import {
  pageSettingsNamespaces,
  projectEmployeePageCatalog,
} from '../src/page-capability-policy.js';
import {
  encodePageNativeResult,
  requirePageNativeMethod,
} from '../src/page-native-method.js';

function descriptor(
  namespace: string,
  method: string,
  options: Partial<InvocationDescriptor> = {},
): InvocationDescriptor {
  return {
    id: `@deepseek-ai/dsh-fixture#${namespace}/${method}`,
    namespace,
    method,
    service: namespace,
    invocation: { kind: 'direct' },
    parameters: [],
    result: {
      mode: 'strict',
      typeSymbol: 'Fixture',
      create: () => z.string(),
    },
    ...options,
  };
}

it('uses a live DSH descriptor for new native methods and requires the matching carrier', () => {
  const search = descriptor('session', 'search');
  const registry = { get: () => search };
  expect(
    requirePageNativeMethod(registry, 'session/search', 'unary', {}, new Set()),
  ).toBe(search);
  expect(() =>
    requirePageNativeMethod(
      registry,
      'session/search',
      'stream',
      {},
      new Set(),
    ),
  ).toThrow('此操作暂不可用');
  expect(() =>
    requirePageNativeMethod(registry, 'session/other', 'unary', {}, new Set()),
  ).toThrow('此操作暂不可用');
});

it('keeps Standard managed while allowing the native preset and language reads', () => {
  const require = (endpoint: string, args = {}) => {
    const [ns, method] = endpoint.split('/') as [string, string];
    return requirePageNativeMethod(
      { get: () => descriptor(ns, method) },
      endpoint,
      'unary',
      args,
      new Set(),
    );
  };
  expect(() => require('agentPresets/select')).toThrow('此操作由平台管理');
  expect(() =>
    require('settings/update', { ns: 'agent-preset-registry' }),
  ).toThrow('此操作由平台管理');
  expect(require('agentPresets/list').method).toBe('list');
  expect(require('settings/update', { ns: 'locale' }).method).toBe('update');
});

it('limits the employee menu and native execution to the approved commands', () => {
  const commands = ['file', 'model'];
  const removed = [
    'plan',
    'compact',
    'permission',
    'export',
    'feedback',
    'other-command',
    'goal',
  ];
  const list = [...commands, ...removed].map((name) => ({ name }));
  expect(projectEmployeePageCatalog('commands/list', list)).toEqual(
    commands.map((name) => ({ name })),
  );
  expect(projectEmployeePageCatalog('commands/list', list, true)).toEqual(
    [...commands, 'goal'].map((name) => ({ name })),
  );
  const invoke = (name: string) =>
    requirePageNativeMethod(
      { get: () => descriptor('commands', 'execute') },
      'commands/execute',
      'unary',
      { line: `/${name} details` },
      new Set(),
    );
  for (const name of commands) expect(invoke(name).method).toBe('execute');
  for (const name of removed)
    expect(() => invoke(name)).toThrow('此操作由平台管理');
});

it('admits native terminal methods with their ordinary stream uplink descriptor', () => {
  const create = descriptor('terminal', 'create');
  const attach = descriptor('terminal', 'attach', {
    mode: 'stream',
    uplink: {
      codec: {
        mode: 'strict',
        typeSymbol: 'TerminalInput',
        create: () => z.string(),
      },
    },
  });
  expect(
    requirePageNativeMethod(
      { get: () => create },
      'terminal/create',
      'unary',
      {},
      new Set(),
    ),
  ).toBe(create);
  expect(
    requirePageNativeMethod(
      { get: () => attach },
      'terminal/attach',
      'stream',
      {},
      new Set(),
    ),
  ).toBe(attach);
});

it('keeps Goal reads available while refusing the generic mutation paths', () => {
  function require(method: string) {
    return requirePageNativeMethod(
      { get: () => descriptor('goals', method) },
      `goals/${method}`,
      'unary',
      {},
      new Set(),
    );
  }
  expect(require('get').method).toBe('get');
  for (const method of [
    'create',
    'resume',
    'edit',
    'pause',
    'complete',
    'clear',
  ])
    expect(() => require(method)).toThrow('此操作由平台管理');
});

it('excludes the private AllRice registry and refuses managed operations before dispatch', () => {
  const privateMethod = descriptor('allricePrincipal', 'openScope', {
    id: '@allrice/d-entry-principal#allricePrincipal/openScope',
  });
  const activate = descriptor('dynamicCordisRunner', 'runHostHalf');
  expect(() =>
    requirePageNativeMethod(
      { get: () => privateMethod },
      'allricePrincipal/openScope',
      'unary',
      {},
      new Set(),
    ),
  ).toThrow('此操作暂不可用');
  expect(() =>
    requirePageNativeMethod(
      { get: () => activate },
      'dynamicCordisRunner/runHostHalf',
      'unary',
      {},
      new Set(),
    ),
  ).toThrow('此操作由平台管理');
});

it('allows inventories and ordinary settings through the same native boundary', () => {
  for (const [namespace, method] of [
    ['pluginManager', 'listPlugins'],
    ['pluginInventory', 'list'],
    ['dynamicCordisRunner', 'inventory'],
    ['pluginMarket', 'search'],
    ['settings', 'update'],
    ['session', 'selectModel'],
  ]) {
    const native = descriptor(namespace!, method!);
    expect(
      requirePageNativeMethod(
        { get: () => native },
        `${namespace}/${method}`,
        'unary',
        { ns: 'general' },
        new Set(['provider']),
      ),
    ).toBe(native);
  }
});

it('admits audited presentation mutations without opening other settings writes', () => {
  const theme = {
    ns: 'ui-theme',
    ops: [{ op: 'set', path: ['fontSize'], value: 18 }],
  };
  const invoke = (
    method: string,
    args: typeof theme,
    providers = new Set<string>(),
  ) =>
    requirePageNativeMethod(
      { get: () => descriptor('settings', method) },
      `settings/${method}`,
      'unary',
      args,
      providers,
    );
  expect(invoke('mutate', theme).method).toBe('mutate');
  for (const method of ['replace', 'update'])
    expect(() => invoke(method, theme)).toThrow('此操作由平台管理');
  expect(() => invoke('mutate', theme, new Set(['ui-theme']))).toThrow(
    '此操作由平台管理',
  );
  expect(() =>
    invoke('mutate', {
      ...theme,
      ops: [{ op: 'set', path: ['fontSize'], value: 100 }],
    }),
  ).toThrow('此操作由平台管理');
  expect(() =>
    requirePageNativeMethod(
      { get: () => descriptor('settings', 'mutate') },
      'settings/mutate',
      'unary',
      {
        ns: 'ui-conversation',
        ops: [{ op: 'set', path: ['busyEnter'], value: 'steer' }],
      },
      new Set(),
    ),
  ).toThrow('此操作由平台管理');
});

it('retains every code identity and unadmitted config value in profile attestation', () => {
  const entry = {
    id: '@deepseek-ai/dsh-client-ui-theme',
    url: 'plugins/??@deepseek-ai/dsh-client-ui-theme/client.js&rev=4dcde001',
    rev: '4dcde001',
    config: { fontSize: 15, exportedTenantSettings: true },
  };
  const compare = dEntryProfileArtifactEntry(entry);
  expect(compare).toEqual({
    ...entry,
    config: { exportedTenantSettings: true },
  });
  expect(
    dEntryProfileArtifactEntry({
      ...entry,
      config: { ...entry.config, fontSize: 18 },
    }),
  ).toEqual(compare);
  expect(
    dEntryProfileArtifactEntry({
      ...entry,
      config: { ...entry.config, fontSize: 100 },
    }),
  ).not.toEqual(compare);
  expect(dEntryProfileArtifactEntry({ ...entry, rev: '6d01e721' })).not.toEqual(
    compare,
  );
  const unknown = {
    ...entry,
    id: '@deepseek-ai/dsh-client-ui-settings-agent-loop',
  };
  expect(dEntryProfileArtifactEntry(unknown)).toEqual(unknown);
});

it('keeps sensitive Host effects and file preview unavailable even when registered', () => {
  const settings = descriptor('settings', 'update');
  expect(() =>
    requirePageNativeMethod(
      { get: () => settings },
      'settings/update',
      'unary',
      {
        ns: 'the-profile-market-entry',
      },
      new Set(),
      new Set(['the-profile-market-entry']),
    ),
  ).toThrow('此操作由平台管理');
  for (const [namespace, method, mode] of [
    ['account', 'watch', 'stream'],
    ['remoteAccess', 'pair', 'unary'],
    ['credentials', 'set', 'unary'],
    ['settings', 'openSettingsDocument', 'unary'],
    ['settings', 'replace', 'unary'],
    ['pluginManager', 'installBundle', 'unary'],
    ['dynamicCordisRunner', 'settleUserRun', 'unary'],
    ['pluginMarket', 'setIndexes', 'unary'],
    ['runtimeUpgrade', 'install', 'unary'],
    ['workspaceFiles', 'changes', 'stream'],
    ['workspaceFiles', 'readBytes', 'unary'],
    ['officeToPdf', 'render', 'unary'],
  ] as const) {
    const native = descriptor(
      namespace,
      method,
      mode === 'stream' ? { mode } : {},
    );
    expect(() =>
      requirePageNativeMethod(
        { get: () => native },
        `${namespace}/${method}`,
        mode,
        { ns: 'provider' },
        new Set(['provider']),
      ),
    ).toThrow(/此操作(?:由平台管理|暂不可用)/);
  }
});

it('protects managed model and permission settings while leaving ordinary settings available', () => {
  const { providerSettings, pluginSettings } = pageSettingsNamespaces(
    [
      {
        entry: {
          options: {
            id: 'profile-model',
            name: '@deepseek-ai/dsh-agent-default-model',
          },
        },
      },
      {
        entry: {
          options: {
            id: 'permission',
            name: '@deepseek-ai/dsh-permission-presets',
          },
        },
      },
      {
        entry: {
          options: {
            id: 'appearance',
            name: '@deepseek-ai/dsh-client-ui-theme',
          },
        },
      },
    ],
    [{ settingsNs: 'configured-provider' }],
  );
  for (const method of ['update', 'replace', 'mutate']) {
    const native = descriptor('settings', method);
    const endpoint = `settings/${method}`;
    for (const ns of ['profile-model', 'configured-provider', 'permission']) {
      expect(() =>
        requirePageNativeMethod(
          { get: () => native },
          endpoint,
          'unary',
          { ns },
          providerSettings,
          pluginSettings,
        ),
      ).toThrow('此操作由平台管理');
    }
    expect(
      requirePageNativeMethod(
        { get: () => native },
        endpoint,
        'unary',
        { ns: 'appearance' },
        providerSettings,
        pluginSettings,
      ),
    ).toBe(native);
  }
});

it('retains native attachment bytes and paths, and validates results before returning them', () => {
  const attachment = descriptor('session', 'attachment', {
    result: {
      mode: 'strict',
      typeSymbol: 'FixtureBytes',
      create: () => z.object({ nested: z.array(z.instanceof(Uint8Array)) }),
      encode: (input, writeBytes) => {
        const { nested } = z
          .object({ nested: z.array(z.instanceof(Uint8Array)) })
          .parse(input);
        return {
          nested: nested.map((bytes, i) => writeBytes(bytes, ['nested', i])),
        };
      },
    },
  });
  const bytes = new Uint8Array([1, 2, 3]);
  expect(encodePageNativeResult(attachment, { nested: [bytes] })).toEqual({
    value: { nested: [null] },
    attachments: [{ bytes, path: ['nested', 0] }],
  });
  expect(() =>
    encodePageNativeResult(attachment, { nested: [false] }),
  ).toThrow();
});
