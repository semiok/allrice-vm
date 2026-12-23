import {
  executeNativeTool,
  loadFixtureToolRuntime,
} from '../../test/native-tool-call.fixture.js';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import ts from 'typescript';
import { composeEntries } from '@deepseek-ai/dsh-app-boot';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { Context } from '@deepseek-ai/cordis';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import * as NativeWebTools from '@deepseek-ai/dsh-tool-web';
import TypertRegistry from '@deepseek-ai/dsh-typert-registry';
import Web from '@deepseek-ai/dsh-web';
import {
  NativeWebGuestLaunchUnacknowledged,
  PersonVmError,
  type PersonVmBootstrapScope,
  type PersonVmJobExit,
  type PersonVmNativeWebGuestAddress,
} from '@allrice/person-vm';
import { deferred } from '../../../../packages/model-gateway/src/gateway.fixture.js';
import { nativeWebLaunchOnGuest, prepareNativeWebLaunch } from './launch.js';
import { openNativeWebOwner, readNativeModelAttempt } from './owner.js';
import { nativeScopedModelPatches } from './model-task-presets.js';
import { nativeEmployeePersonaPatches } from './employee-instructions.js';
import {
  nativeEmployeePresetPatches,
  nativeSearchToolPatches,
  nativeWebBundlePatches,
} from './search-tools.js';
import { nativeSetupError } from './startup-diagnostic.js';
import * as webTransport from './transport.js';

vi.mock(import('./transport.js'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, nativeWebTransport: vi.fn(actual.nativeWebTransport) };
});

const binding = {
  vmId: randomUUID(),
  instanceId: randomUUID(),
  personId: randomUUID(),
  organizationId: randomUUID(),
  leaseEpoch: 1,
};
it('keeps scoped native tools and enables employee instructions in every stock Web preset', () => {
  const model = nativeScopedModelPatches({
    compaction: { provider: 'openai', model: 'gpt-4.1-mini' },
  });
  const original = composeEntries([...nativeWebBundlePatches(), model]);
  const entries = composeEntries([
    ...nativeWebBundlePatches(),
    model,
    nativeEmployeePersonaPatches(model),
  ]);
  const presets = entries.filter(
    ({ name }) => name === '@deepseek-ai/dsh-agent-preset',
  );
  expect(presets.map(({ id }) => id).sort()).toEqual([
    'preset-chat',
    'preset-cordis',
    'preset-minimal',
    'preset-ptc',
    'preset-standard',
  ]);
  for (const { id, config } of presets) {
    const plugins = config?.plugins as { name: string }[];
    const isInstructionOrPersona = ({ name }: { name: string }) =>
      name === '@deepseek-ai/dsh-persona' ||
      name === '@deepseek-ai/dsh-agent-instructions';
    expect(plugins.filter(isInstructionOrPersona)).toEqual([
      expect.objectContaining({
        name: '@deepseek-ai/dsh-persona',
        config: expect.objectContaining({ prefix: '', complete: false }),
      }),
      expect.objectContaining({
        name: '@deepseek-ai/dsh-agent-instructions',
        config: expect.objectContaining({ maxBytes: 65536 }),
      }),
    ]);
    const previous = original.find((entry) => entry.id === id)?.config
      ?.plugins as typeof plugins;
    expect(plugins.filter((entry) => !isInstructionOrPersona(entry))).toEqual(
      previous.filter((entry) => !isInstructionOrPersona(entry)),
    );
  }
});
it('生产compiler收集全部native Web产品而不emit测试；typecheck仍收集完整测试', () => {
  const worker = fileURLToPath(new URL('../../', import.meta.url));
  function configuration(name: string) {
    const loaded = ts.readConfigFile(join(worker, name), ts.sys.readFile);
    expect(loaded.error).toBeUndefined();
    const parsed = ts.parseJsonConfigFileContent(loaded.config, ts.sys, worker);
    expect(parsed.errors).toEqual([]);
    return parsed;
  }
  const build = configuration('tsconfig.build.json'),
    typecheck = configuration('tsconfig.json');
  for (const file of ['launch', 'owner', 'transport', 'composition'])
    expect(build.fileNames).toContain(
      join(worker, `src/native-web/${file}.ts`),
    );
  expect(build.fileNames.filter((file) => file.endsWith('.test.ts'))).toEqual(
    [],
  );
  for (const file of [
    'composition.test.ts',
    'owner.native.integration.test.ts',
  ])
    expect(typecheck.fileNames).toContain(join(worker, 'src/native-web', file));
  expect(build.options.rootDir).toBe(join(worker, 'src'));
  expect(build.options.paths).toEqual({});
});
it('applies both maintenance task routes before preparation, preserving the native Search and Fetch preset boundaries', () => {
  const title = { provider: 'deepseek', model: 'deepseek-flash' };
  const compaction = { provider: 'openai', model: 'gpt-4.1-mini' };
  const entries = composeEntries([
    ...nativeWebBundlePatches(),
    nativeScopedModelPatches({ title, compaction }),
  ]);
  expect(entries.find(({ id }) => id === 'session-title-llm')).toMatchObject({
    config: {
      ...title,
      maxInputBytes: 4096,
      maxOutputTokens: 4096,
      targetCjkCharacters: 10,
      timeoutMs: 60000,
    },
  });
  const presets = entries.filter(
    ({ name }) => name === '@deepseek-ai/dsh-agent-preset',
  );
  expect(presets.length).toBeGreaterThan(0);
  const standard = presets.find(({ id }) => id === 'preset-standard');
  expect(standard?.config?.plugins).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: '@deepseek-ai/dsh-tool-web',
        config: expect.objectContaining({ search: false }),
      }),
      expect.objectContaining({
        id: 'compaction',
        config: expect.arrayContaining([
          expect.objectContaining({
            name: '@deepseek-ai/dsh-compaction-basic',
            config: {
              summarizationProvider: compaction.provider,
              summarizationModel: compaction.model,
            },
          }),
        ]),
      }),
    ]),
  );
});

it('stage实际native Host插件/patch，独立员工HOME并保原生no-open CLI；不写token或端口池', async () => {
  const config = {
    origin: 'http://127.0.0.1:32179/',
    publicUrl: 'https://e1.example.test/',
    guestPort: 8080,
    dshHome: '/work/employee-a/dsh',
    agentsHome: '/work/employee-a/agents',
    workdir: '/work/shared',
    cliPath: '/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js',
    startupTimeoutMs: 5000,
    principalProfile: {
      workspaceId: randomUUID(),
      employeeInstanceId: randomUUID(),
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
    },
  };
  const profile = [
    { path: 'package.json', contents: '{"name":"fixture-profile"}' },
  ] as const;
  const accountHost = { ...binding, generation: '17' };
  const staged = await prepareNativeWebLaunch(config, accountHost, profile);
  // The launch and the native Principal each carry only the physical key.
  // The authenticated account-control configuration owns the A3 generation.
  expect(staged.binding).toStrictEqual(binding);
  expect(staged.commandWithoutHost.args).not.toContain('--host');
  const a = nativeWebLaunchOnGuest(
    staged,
    '10.0.0.2' as PersonVmNativeWebGuestAddress,
  );
  const b = nativeWebLaunchOnGuest(
    await prepareNativeWebLaunch(
      {
        ...config,
        dshHome: '/work/employee-b/dsh',
        principalProfile: {
          ...config.principalProfile,
          employeeInstanceId: randomUUID(),
          employeeVersionId: randomUUID(),
        },
      },
      binding,
      profile,
    ),
    '10.0.0.6' as PersonVmNativeWebGuestAddress,
  );
  const modelRoute = { provider: 'openai', model: 'fixture-model' };
  const modelInfo = {
    provider: modelRoute.provider,
    id: modelRoute.model,
    name: modelRoute.model,
    inputModalities: ['text'] as const,
  };
  const withPersona = await prepareNativeWebLaunch(
    {
      ...config,
      employeeInstructions: '# Fixture employee instructions',
      nativeMemoryEnabled: true,
    },
    binding,
    profile,
    undefined,
    {
      ...modelRoute,
      origin: 'http://127.0.0.1:32180/',
      capability: 'q'.repeat(43),
      modelInfo,
      scoped: {
        rules: [],
        title: modelRoute,
        compaction: modelRoute,
        models: [{ ...modelRoute, modelInfo }],
      },
    },
  );
  const modelFiles = new Map(
    withPersona.files
      .filter(({ path }) => path.includes('/model-gateway/'))
      .map(({ path, contents }) => [path.split('/').at(-1), contents]),
  );
  expect(modelFiles.get('dsh-provider.js')).toContain('#model-connection');
  expect(JSON.parse(modelFiles.get('package.json')!).imports).toEqual({
    '#model-connection': './model-connection.js',
  });
  expect(modelFiles.get('model-connection.js')).toContain(
    'modelConnectionInterruptedCopy',
  );
  expect(modelFiles.get('connection-read.js')).toContain(
    'isModelConnectionClosed',
  );
  const layeredPatch = withPersona.files.find(({ path }) =>
    path.endsWith('/owner.patch.json'),
  );
  if (!layeredPatch) throw Error('actual native owner patch missing');
  const layered = composeEntries([
    ...nativeWebBundlePatches(),
    JSON.parse(layeredPatch.contents),
  ]);
  const managedPermissions = [
    {
      id: 'sandbox-policy',
      config: { mode: 'workspace-write', workspaceRoot: config.workdir },
    },
    { id: 'approval', config: { policy: 'never' } },
    {
      id: 'permission',
      config: {
        defaultPreset: 'workspace-write',
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'never' },
          'workspace-write': { sandbox: 'workspace-write', approval: 'never' },
        },
      },
    },
  ];
  for (const { id, config: expected } of managedPermissions) {
    expect(layered.find((entry) => entry.id === id)?.config).toEqual(expected);
  }
  expect(
    layered.find(({ id }) => id === 'allrice-native-web-owner')?.config,
  ).toMatchObject({
    modelAdapter: {
      memoryTools: [
        expect.objectContaining({ id: 'memory_read' }),
        expect.objectContaining({
          id: 'memory_remember',
          version: 'allrice-native-employee-memory-v4',
          description: expect.stringContaining(
            'even without a request to remember',
          ),
        }),
      ],
    },
  });
  expect(
    layered.find(({ id }) => id === 'agent-default-model')?.config,
  ).toMatchObject(modelRoute);
  expect(
    layered.find(({ id }) => id === 'session-title-llm')?.config,
  ).toMatchObject(modelRoute);
  for (const id of ['preset-standard', 'preset-ptc', 'preset-cordis']) {
    expect(layered.find((entry) => entry.id === id)?.config?.plugins).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'skill-filesystem', disabled: true }),
        expect.objectContaining({ id: 'tool-skill' }),
        expect.objectContaining({
          name: '@deepseek-ai/dsh-tool-web',
          config: expect.objectContaining({ search: false }),
        }),
        expect.objectContaining({
          name: '@deepseek-ai/dsh-persona',
          config: expect.objectContaining({ prefix: '', complete: false }),
        }),
        expect.objectContaining({
          name: '@deepseek-ai/dsh-agent-instructions',
        }),
        expect.objectContaining({
          id: 'compaction',
          config: expect.arrayContaining([
            expect.objectContaining({
              name: '@deepseek-ai/dsh-compaction-basic',
              config: expect.objectContaining({
                summarizationProvider: modelRoute.provider,
                summarizationModel: modelRoute.model,
              }),
            }),
          ]),
        }),
      ]),
    );
  }
  expect(a.command.args.slice(1, 3)).toEqual(['--profile', 'allrice-web']);
  expect(a.command.args).toContain('--no-open');
  expect(a.command.args.slice(a.command.args.indexOf('--port'))).toEqual([
    '--port',
    '8080',
    '--public-url',
    config.publicUrl,
    '--trusted-host',
    '127.0.0.1:32179',
    '--trusted-host',
    'e1.example.test',
    '--host',
    '10.0.0.2',
  ]);
  expect(a.auth.origin).toBe(config.origin);
  expect(a.command.args.indexOf('--patch')).toBeLessThan(
    a.command.args.indexOf('--no-open'),
  );
  expect(a.command.env).toEqual({
    DSH_HOME: config.dshHome,
    DSH_AGENTS_HOME: config.agentsHome,
  });
  expect(a.files[0]!.contents).toContain(
    "ctx.emit(ctx.webServer, 'webserver/entry-url', baseUrl, entries)",
  );
  expect(a.files[0]!.contents).toContain('authenticatedUrl: login.href');
  const patch = a.files.find((file) => file.path.endsWith('/owner.patch.json'));
  if (!patch) throw Error('actual native owner patch missing');
  const entries = JSON.parse(patch.contents);
  expect(
    entries.filter(({ id }: { id?: string }) =>
      managedPermissions.some((permission) => permission.id === id),
    ),
  ).toEqual(managedPermissions);
  expect(entries).toEqual(
    expect.arrayContaining([
      { id: 'session-log-deepseek', disabled: true },
      { id: 'ui-settings-session-log', disabled: true },
    ]),
  );
  const terminalIds = ['terminal-controller', 'ui-sidebar-terminal'];
  expect(
    entries.filter(({ id }: { id?: string }) => terminalIds.includes(id ?? '')),
  ).toEqual([]);
  const restricted = await prepareNativeWebLaunch(
    { ...config, terminalEnabled: false },
    binding,
    profile,
  );
  const restrictedPatch = restricted.files.find((file) =>
    file.path.endsWith('/owner.patch.json'),
  );
  if (!restrictedPatch) throw Error('actual native owner patch missing');
  expect(JSON.parse(restrictedPatch.contents)).toEqual(
    expect.arrayContaining(terminalIds.map((id) => ({ id, disabled: true }))),
  );
  expect(entries[1].insert.map((entry: { id: string }) => entry.id)).toEqual([
    'allrice-current-principal',
    'allrice-native-web-owner',
  ]);
  expect(entries[1].insert[1].config.baseUrl).toBe(config.origin);
  expect(entries[1].insert[0]).toEqual({
    id: 'allrice-current-principal',
    name: 'file:///work/employee-a/dsh/native-web/current-principal.mjs',
    config: {
      profile: config.principalProfile,
      binding,
      moduleBase: config.cliPath,
    },
  });
  const plugin = a.files.find((file) =>
    file.path.endsWith('/current-principal.mjs'),
  );
  if (!plugin) throw Error('actual sealed principal plugin missing');
  expect(plugin.mode).toBe(0o600);
  expect(plugin.contents).toContain('PRINCIPAL_METADATA_INVALID');
  expect(entries[0]).toEqual({
    id: 'web-runtime',
    config: {
      openBrowser: false,
      publicUrl: config.publicUrl,
      surfaceContext: true,
      printUrl: false,
    },
  });
  // Use rc.2's public boot composition, which replaces the whole config.
  const composed = composeEntries([
    [
      {
        insert: [
          {
            id: 'web-runtime',
            name: '@deepseek-ai/dsh-web-app',
            config: {
              openBrowser: true,
              publicUrl: 'http://10.0.0.2:8080/',
              surfaceContext: true,
              printUrl: true,
            },
          },
        ],
      },
    ],
    entries,
  ]);
  expect(composed.find((entry) => entry.id === 'web-runtime')?.config).toEqual({
    openBrowser: false,
    publicUrl: config.publicUrl,
    surfaceContext: true,
    printUrl: false,
  });
  expect(b.auth.nonce).not.toBe(a.auth.nonce);
  expect(JSON.stringify(a)).not.toContain('?token=');
  for (const guestAddress of [
    '0.0.0.0',
    '127.0.0.1',
    '172.16.0.5',
    '198.51.100.6',
    '::',
    '::1%lo0',
    'guest.example.test',
  ])
    expect(() =>
      nativeWebLaunchOnGuest(
        staged,
        guestAddress as PersonVmNativeWebGuestAddress,
      ),
    ).toThrow(expect.objectContaining({ code: 'PROVIDER_FAILED' }));
  for (const suffix of ['?workspaceId=fixture', '#fragment', '?', '#'])
    await expect(
      prepareNativeWebLaunch(
        { ...config, publicUrl: config.publicUrl + suffix },
        binding,
        profile,
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
});

it('closes filesystem Skill discovery, plugin management and Goal entry points in every effective preset', () => {
  const scoped = nativeScopedModelPatches({
    compaction: { provider: 'openai', model: 'compact-model' },
  });
  const base = [...nativeWebBundlePatches(), scoped];
  const before = composeEntries(base);
  const after = composeEntries([...base, nativeEmployeePresetPatches(scoped)]);
  const known = ['preset-standard', 'preset-ptc', 'preset-cordis'];
  for (const id of known) {
    const original = before.find((entry) => entry.id === id)?.config;
    expect(after.find((entry) => entry.id === id)?.config).toEqual({
      ...original,
      plugins: original.plugins
        .filter(
          ({ id }: { id: string }) =>
            !['command-goal', 'tool-goal', 'tool-plugin-manager'].includes(id),
        )
        .map((plugin: { id: string }) =>
          plugin.id === 'skill-filesystem'
            ? { ...plugin, disabled: true }
            : plugin,
        ),
    });
    expect(original.plugins).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'skill-filesystem' }),
        expect.objectContaining({ id: 'tool-skill' }),
        expect.objectContaining({ id: 'command-goal' }),
        expect.objectContaining({ id: 'tool-goal' }),
        expect.objectContaining({ id: 'tool-plugin-manager' }),
      ]),
    );
  }
});

it.each([false, true])(
  'advertises native Search only with a host provider (%s) and still executes WebFetch',
  async (webSearchEnabled) => {
    const layers = nativeWebBundlePatches();
    const patches = nativeSearchToolPatches(webSearchEnabled);
    const before = composeEntries(layers);
    // prepareNativeWebLaunch writes this overlay as JSON in the guest.
    const composed = composeEntries([
      ...layers,
      JSON.parse(JSON.stringify(patches)),
    ]);
    const presetIds = [
      'preset-standard',
      'preset-chat',
      'preset-ptc',
      'preset-cordis',
    ];
    expect(patches.map(({ id }) => id)).toEqual(presetIds);
    expect(composed.find(({ id }) => id === 'tool-web')?.disabled).toBe(true);
    for (const id of presetIds) {
      const original = before.find((entry) => entry.id === id)?.config;
      const actual = composed.find((entry) => entry.id === id)?.config;
      expect(actual).toEqual({
        ...original,
        plugins: original.plugins.map(
          (plugin: { name: string; config?: Record<string, unknown> }) =>
            plugin.name === '@deepseek-ai/dsh-tool-web'
              ? {
                  ...plugin,
                  config: {
                    ...plugin.config,
                    ...(webSearchEnabled
                      ? { searchMaxResults: 8 }
                      : { search: false }),
                  },
                }
              : plugin,
        ),
      });
    }
    const standard = composed.find(
      ({ id }) => id === 'preset-standard',
    )?.config;
    const config = standard.plugins.find(
      (plugin: { id: string }) => plugin.id === 'tool-web',
    )?.config;
    expect(config).toEqual({
      fetch: true,
      searchTimeoutMs: 60_000,
      ...(webSearchEnabled ? { searchMaxResults: 8 } : { search: false }),
    });

    const ctx = new Context();
    try {
      const agent = {
        id: 'fixture-agent',
        model: { current: () => ({ provider: 'openai-codex' }) },
        session: { requestContext: () => undefined },
      } as unknown as Agent;
      ctx.provide('agents', {
        list: () => [agent],
      } as Context['agents']);
      await ctx.plugin(TypertRegistry).await();
      await loadFixtureToolRuntime(ctx);
      await ctx
        .plugin(Web, {
          searchProvider: 'deepseek-official',
          fetchProvider: 'http',
        })
        .await();
      if (webSearchEnabled)
        ctx.web.registerSearchProvider({
          id: 'deepseek-official',
          available: () => true,
          search: async () => ({ sources: [], truncated: false }),
        });
      ctx.web.registerFetchProvider({
        id: 'http',
        available: () => true,
        fetch: async ({ url }) => ({
          url,
          statusCode: 200,
          body: { kind: 'text', content: 'fixture fetch' },
          truncated: false,
        }),
      });
      await ctx
        .plugin(
          NativeWebTools,
          config as Parameters<typeof NativeWebTools.apply>[1],
        )
        .await();
      await ctx.serial('agent/created', { agent, source: 'startup' });
      expect(
        ctx.tools
          .getAll(agent)
          .map(({ name }) => name)
          .sort(),
      ).toEqual(webSearchEnabled ? ['web_fetch', 'web_search'] : ['web_fetch']);
      const fetch = await executeNativeTool(ctx.tools, {
        callId: ToolCallId('fixture-fetch'),
        name: 'web_fetch',
        agent,
        arguments: { url: 'https://example.test/' },
        signal: new AbortController().signal,
      });
      expect(fetch).toMatchObject({
        isError: false,
        value: { statusCode: 200 },
      });
    } finally {
      await ctx.fiber.dispose();
    }
  },
);

it('真实Web启动缺有界auth capability时先拒绝，不launch或假ready', async () => {
  const launch = {
    binding,
    auth: {
      dshHome: '/work/a',
      origin: 'http://127.0.0.1:32179/',
      nonce: randomUUID(),
      timeoutMs: 3000,
    },
    files: [],
    command: { executable: 'node', args: [] },
  };
  const scope = {
    launch: vi.fn(),
    assertCurrent: vi.fn(),
    signal: new AbortController().signal,
  } as unknown as PersonVmBootstrapScope;
  await expect(
    openNativeWebOwner({
      scope,
      launch,
      context: {} as never,
      vm: { assertCurrentBinding: vi.fn() },
      lifetime: new AbortController().signal,
      cleanupTimeoutMs: 3000,
    }),
  ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  expect(scope.launch).not.toHaveBeenCalled();
});

it('启动plan绑定exact host epoch，旧plan不能在新scope dispatch', async () => {
  const scope = {
    binding,
    launch: vi.fn(),
    assertCurrent: vi.fn(),
    readNativeWebAuth: vi.fn(),
    signal: new AbortController().signal,
  };
  await expect(
    openNativeWebOwner({
      scope,
      launch: {
        binding: { ...binding, leaseEpoch: binding.leaseEpoch + 1 },
        auth: {
          dshHome: '/work/a',
          nonce: randomUUID(),
          origin: 'http://127.0.0.1:32179/',
          timeoutMs: 3000,
        },
        files: [],
        command: { executable: 'node', args: [] },
      },
      context: {} as never,
      vm: { assertCurrentBinding: vi.fn() },
      lifetime: new AbortController().signal,
      cleanupTimeoutMs: 3000,
    }),
  ).rejects.toMatchObject({ code: 'LEASE_LOST' });
  expect(scope.launch).not.toHaveBeenCalled();
});

it.each([true, false])(
  'reports the unacknowledged guest receipt as guest-only only when the Host joins (%s)',
  async (joined) => {
    const closeEntered = deferred<void>();
    const finishClose = deferred<void>();
    const lostReceipt = new PersonVmError('CLEANUP_INCOMPLETE');
    const hostFailure = Error('Host transport close did not prove join');
    const real = await vi.importActual<typeof webTransport>('./transport.js');
    vi.mocked(webTransport.nativeWebTransport).mockImplementationOnce(
      (...args) => {
        const transport = real.nativeWebTransport(...args);
        return {
          ...transport,
          async close() {
            closeEntered.resolve(undefined);
            await finishClose.promise;
            await transport.close();
            if (!joined) throw hostFailure;
          },
        };
      },
    );
    const readNativeWebAuth = vi.fn();
    let settled = false;
    const outcome = openNativeWebOwner({
      scope: {
        binding,
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        launch: vi.fn().mockRejectedValue(lostReceipt),
        readNativeWebAuth,
      },
      launch: {
        binding,
        auth: {
          dshHome: '/work/a',
          nonce: randomUUID(),
          origin: 'http://127.0.0.1:32179/',
          timeoutMs: 3000,
        },
        files: [],
        command: { executable: 'node', args: [] },
      },
      context: {} as never,
      vm: { assertCurrentBinding: vi.fn() },
      lifetime: new AbortController().signal,
      cleanupTimeoutMs: 3000,
    }).catch((error: unknown) => {
      settled = true;
      return error;
    });
    try {
      await closeEntered.promise;
      expect(settled).toBe(false);
      expect(readNativeWebAuth).not.toHaveBeenCalled();
    } finally {
      finishClose.resolve(undefined);
    }
    const error = await outcome;
    expect(error).toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
    if (joined) {
      expect(error).toBeInstanceOf(NativeWebGuestLaunchUnacknowledged);
      expect(error).toHaveProperty('cause', lostReceipt);
    } else {
      expect(error).not.toBeInstanceOf(NativeWebGuestLaunchUnacknowledged);
      expect(error).toHaveProperty('cause.errors', [
        expect.objectContaining({ code: 'CLEANUP_INCOMPLETE' }),
      ]);
    }
  },
);

it('CLI 启动退出会取消本次认证读取，等读取和原生关闭收尾后返回脱敏错误', async () => {
  const lifetime = new AbortController();
  const guestExited = deferred<PersonVmJobExit>();
  const readerStarted = deferred<AbortSignal | undefined>();
  const readerClosed = deferred<void>();
  const readerJoined = deferred<void>();
  const transportClosing = deferred<void>();
  const allowTransportClose = deferred<void>();
  const transportClosed = deferred<void>();
  const exit = { exitCode: 1, timedOut: false };
  const cancelAndWait = vi.fn(async () => exit);
  const real = await vi.importActual<typeof webTransport>('./transport.js');
  vi.mocked(webTransport.nativeWebTransport).mockImplementationOnce(
    (...args) => {
      const transport = real.nativeWebTransport(...args);
      return {
        ...transport,
        async close() {
          transportClosing.resolve(undefined);
          await allowTransportClose.promise;
          await transport.close();
          transportClosed.resolve(undefined);
        },
      };
    },
  );
  const launch = {
    binding,
    auth: {
      dshHome: '/work/a',
      origin: 'http://127.0.0.1:32179/',
      nonce: randomUUID(),
      timeoutMs: 60000,
    },
    files: [],
    command: { executable: 'node', args: [] },
  };
  const scope: PersonVmBootstrapScope = {
    binding,
    signal: new AbortController().signal,
    assertCurrent: vi.fn().mockResolvedValue(undefined),
    launch: vi.fn().mockResolvedValue({
      binding,
      jobId: 'fixture-launch',
      wait: () => guestExited.promise,
      cancelAndWait,
    }),
    readNativeWebAuth: async (request, signal) => {
      expect(request).toBe(launch.auth);
      readerStarted.resolve(signal);
      await readerClosed.promise;
      readerJoined.resolve(undefined);
      throw Error('fixture private reader diagnostic');
    },
  };
  let settled = false;
  const outcome = openNativeWebOwner({
    scope,
    launch,
    context: {} as never,
    vm: { assertCurrentBinding: vi.fn() },
    lifetime: lifetime.signal,
    cleanupTimeoutMs: 2000,
  })
    .catch((error: unknown) => error)
    .finally(() => {
      settled = true;
    });
  try {
    const readerSignal = await readerStarted.promise;
    guestExited.resolve(exit);
    await vi.waitFor(() => expect(readerSignal?.aborted).toBe(true));
    await transportClosing.promise;
    expect(scope.signal.aborted).toBe(false);
    expect(lifetime.signal.aborted).toBe(false);
    expect(settled).toBe(false);
    readerClosed.resolve(undefined);
    await readerJoined.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    allowTransportClose.resolve(undefined);
    await transportClosed.promise;
    const failure = await outcome;
    expect(failure).toMatchObject({
      code: 'PROVIDER_FAILED',
      message: 'PROVIDER_FAILED',
    });
    expect(failure).not.toHaveProperty('cause');
    expect(cancelAndWait).not.toHaveBeenCalled();
  } finally {
    guestExited.resolve(exit);
    readerClosed.resolve(undefined);
    allowTransportClose.resolve(undefined);
    lifetime.abort();
    await outcome;
  }
});

it.each([
  ['/connect', 'authenticate'],
  ['/', 'authenticate-index'],
] as const)(
  'reports a rejected %s exchange before native cleanup without leaking credentials',
  async (path, step) => {
    const secrets = {
      token: 'synthetic-launch-token',
      cookie: 'synthetic-cookie-value',
      body: 'synthetic-private-response',
      redirect: 'synthetic-redirect-token',
      nonce: randomUUID(),
    };
    const server = createServer((request, response) => {
      const pathname = new URL(request.url!, 'http://fixture').pathname;
      if (pathname === path) {
        response.writeHead(401, {
          location: '/?token=' + secrets.redirect,
          'set-cookie': 'private=' + secrets.cookie,
        });
        if (path === '/') response.write(secrets.body);
        else response.end(secrets.body);
      } else {
        response.writeHead(302, {
          location: './api/remote.mux',
          'set-cookie': 'private=' + secrets.cookie,
        });
        response.end();
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const target = `127.0.0.1:${(server.address() as { port: number }).port}`;
    const origin = `http://${target}/`;
    const requestId = randomUUID();
    const calls: string[] = [];
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {
      calls.push('log');
    });
    const destroy = IncomingMessage.prototype.destroy;
    const responseDiscarded = vi.fn();
    const discard = vi
      .spyOn(IncomingMessage.prototype, 'destroy')
      .mockImplementation(function (
        this: IncomingMessage,
        ...args: Parameters<IncomingMessage['destroy']>
      ) {
        if (this.statusCode === 401 && !this.complete) responseDiscarded();
        return destroy.apply(this, args);
      });
    const auditStarted = deferred<void>();
    const auditFinished = deferred<void>();
    const audit = vi.fn(async (_diagnostic: unknown, signal: AbortSignal) => {
      expect(signal.aborted).toBe(false);
      calls.push('audit');
      auditStarted.resolve(undefined);
      await auditFinished.promise;
      calls.push('audit-finished');
    });
    const exited = deferred<PersonVmJobExit>();
    const exit = { exitCode: 1, timedOut: false };
    const lifetime = new AbortController();
    const cancelAndWait = vi.fn(async () => {
      calls.push('cancel');
      exited.resolve(exit);
      return exit;
    });
    try {
      const outcome = openNativeWebOwner({
        scope: {
          binding,
          signal: new AbortController().signal,
          assertCurrent: vi.fn().mockResolvedValue(undefined),
          launch: vi.fn().mockResolvedValue({
            binding,
            jobId: 'fixture',
            wait: () => exited.promise,
            cancelAndWait,
          }),
          readNativeWebAuth: async () => ({
            authenticatedUrl: origin + '?token=' + secrets.token,
          }),
        },
        launch: {
          binding,
          auth: {
            dshHome: '/work/a',
            origin,
            nonce: secrets.nonce,
            timeoutMs: 5000,
          },
          files: [],
          command: { executable: 'node', args: [] },
        },
        context: { requestId } as never,
        vm: { assertCurrentBinding: vi.fn() },
        lifetime: lifetime.signal,
        cleanupTimeoutMs: 3000,
        recordStartupFailure: audit,
      });
      const assertion = expect(outcome).rejects.toMatchObject({
        code: 'PROVIDER_FAILED',
        message: 'PROVIDER_FAILED',
      });
      await auditStarted.promise;
      expect(calls).toEqual(['log', 'audit']);
      expect(responseDiscarded).not.toHaveBeenCalled();
      auditFinished.resolve(undefined);
      await assertion;
      if (path === '/') expect(responseDiscarded).toHaveBeenCalled();
      const fields = {
        step,
        errorType: 'HttpError',
        errorCode: 'UNEXPECTED_HTTP_RESPONSE',
        httpStatus: 401,
        target,
      };
      expect(calls).toEqual(['log', 'audit', 'audit-finished', 'cancel']);
      expect(audit).toHaveBeenCalledExactlyOnceWith(
        fields,
        expect.any(AbortSignal),
      );
      expect(warning.mock.calls).toEqual([
        [
          '[MET-273] native Web startup failed',
          {
            requestId,
            vmId: binding.vmId,
            leaseEpoch: binding.leaseEpoch,
            ...fields,
          },
        ],
      ]);
      const recorded = JSON.stringify([
        warning.mock.calls,
        audit.mock.calls[0]?.[0],
      ]);
      for (const value of Object.values(secrets))
        expect(recorded).not.toContain(value);
    } finally {
      auditFinished.resolve(undefined);
      lifetime.abort();
      exited.resolve(exit);
      warning.mockRestore();
      discard.mockRestore();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  },
);

it('does not copy arbitrary names, codes, causes or opaque abort reasons', () => {
  const privateValue = 'synthetic-private-diagnostic';
  const error = Object.assign(
    new Error(privateValue, { cause: privateValue }),
    {
      name: privateValue,
      code: privateValue,
    },
  );
  expect(nativeSetupError(error)).toEqual({ errorType: 'Error' });
  const opaque = new Proxy(error, {
    getPrototypeOf() {
      throw error;
    },
  });
  expect(nativeSetupError(opaque)).toEqual({ errorType: 'Error' });
});

it('requires the exact current compaction bracket and cannot substitute it for the assistant call', () => {
  function event(
    type: string,
    seq: number,
    data: { compactionId?: string; turn?: number | null } = {},
  ) {
    return { type: 'event' as const, event: { type, seq, time: 1, data } };
  }
  const start = event('compaction/start', 8, {
    compactionId: 'actual-compact',
    turn: 3,
  });
  expect(readNativeModelAttempt({ records: [start] }, 'compaction')).toEqual({
    kind: 'compaction',
    id: 'actual-compact',
    turn: 3,
    cursor: 8,
  });
  expect(readNativeModelAttempt({ records: [start] }, 'assistant')).toBeNull();
  for (const type of ['session/end-seed', 'compaction/end'])
    expect(
      readNativeModelAttempt(
        { records: [start, event(type, 9)] },
        'compaction',
      ),
    ).toBeNull();
});
