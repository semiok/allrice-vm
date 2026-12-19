import { executeNativeTool } from '../../../test/native-tool-call.fixture.js';
import { createRequire } from 'node:module';
import { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { composeEntries } from '@deepseek-ai/dsh-app-boot';
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SkillRegistry from '@deepseek-ai/dsh-skill';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools';
import { expect, it, vi } from 'vitest';
import { nativeWebBundlePatches } from '../search-tools.js';
import {
  accountEmployeePresetTools,
  createAccountEmployeeToolRegistry,
  createAccountVocationalTools,
  loadAccountEmployeeToolModules,
  requiresRootAgent,
} from './registry.js';
import { installAccountEmployeeToolGuard } from '../account-employee-tool-guard.js';

it('releases exact native memory registrations and admits new definitions on hot remount', async () => {
  const ctx = new Context();
  await ctx.plugin(SystemPrompt, {});
  await ctx.plugin(ToolRuntime, {});
  try {
    const registry = createAccountEmployeeToolRegistry(ctx);
    const mount = () => {
      const tools = ['memory_read', 'memory_remember'].map((id) =>
        defineTool({
          name: 'mcp__allrice__' + id,
          description: 'Fixture memory tool',
          parameters: {},
          output: {
            schema: { type: 'string' },
            render: (_ctx, text) => [{ type: 'text', text }],
          },
          async execute() {
            return 'fixture';
          },
        }),
      );
      const release = tools.map((tool) => ctx.tools.register(tool));
      registry.admitMemoryTools(tools);
      return { tools, dispose: () => release.forEach((dispose) => dispose()) };
    };
    const first = mount();
    expect([...registry.admitted.values()]).toEqual(first.tools);
    expect(() => registry.admitMemoryTools(first.tools)).toThrow();
    first.dispose();
    expect(registry.admitted.size).toBe(0);
    const second = mount();
    first.dispose();
    expect([...registry.admitted.values()]).toEqual(second.tools);
    expect(registry.admitted.get(second.tools[0]!.name)).toBe(second.tools[0]);
    second.dispose();
    expect(registry.admitted.size).toBe(0);
  } finally {
    await ctx.fiber.dispose();
  }
});

it('keeps vocational tools registered on transient short-read failures and immediately unregisters on explicit revocation', async () => {
  const ctx = new Context();
  await ctx.plugin(SystemPrompt, {});
  await ctx.plugin(ToolRuntime, {});
  let toolContext: Context | undefined;
  const releaseToolContext = ctx.inject(['tools'], (scope) => {
    toolContext = scope;
  });
  await releaseToolContext;
  if (!toolContext) throw Error('Missing tools scope');
  const lifetime = new AbortController();
  const composition = createRequire(
    new URL(
      '../../../../../packages/dsh-web-composition/package.json',
      import.meta.url,
    ),
  );
  const ref = 'vocational:skill-author';
  const toolName = 'mcp__allrice__vocational_skill_author';
  let mode:
    | 'allow'
    | 'timeout'
    | 'unavailable'
    | 'revoked'
    | 'session-denied'
    | 'empty' = 'allow';
  const agent = { id: 'vocational-root' } as unknown as Agent;
  const vocational = createAccountVocationalTools(
    toolContext,
    composition.resolve('@deepseek-ai/dsh/package.json'),
    lifetime.signal,
    async () => {
      if (mode === 'allow') return [ref];
      if (mode === 'empty') return [];
      if (mode === 'timeout')
        throw new DOMException('short read timed out', 'TimeoutError');
      if (mode === 'unavailable')
        throw Error('D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE');
      if (mode === 'session-denied')
        throw Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
      throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
    },
  );
  const release = await vocational.tools.setVocationalTools(
    [
      {
        ref,
        name: toolName,
        description: 'Fixture vocational tool',
        parameters: { type: 'object', properties: {} },
        version: 'sha256:' + 'a'.repeat(64),
      },
    ],
    (definition) => definition,
  );
  try {
    await expect(
      vocational.registration.refresh(agent, lifetime.signal),
    ).resolves.toBe(true);
    const mounted = vocational.registration.definition(agent, toolName);
    expect(mounted).toBeDefined();
    expect(ctx.tools.get(toolName, agent)).toBe(mounted);

    // Transient timeout and 5xx do NOT unregister the mounted vocational tool.
    mode = 'timeout';
    await expect(
      vocational.registration.refresh(agent, lifetime.signal, 'projection'),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(vocational.registration.definition(agent, toolName)).toBe(mounted);
    expect(ctx.tools.get(toolName, agent)).toBe(mounted);

    mode = 'unavailable';
    await expect(
      vocational.registration.refresh(agent, lifetime.signal),
    ).rejects.toThrow('D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE');
    expect(vocational.registration.definition(agent, toolName)).toBe(mounted);

    // Recovery reuses the exact mounted definition with zero churn.
    mode = 'allow';
    await expect(
      vocational.registration.refresh(agent, lifetime.signal),
    ).resolves.toBe(false);
    expect(vocational.registration.definition(agent, toolName)).toBe(mounted);

    // Explicit revocation immediately unregisters the vocational tool.
    mode = 'revoked';
    await expect(
      vocational.registration.refresh(agent, lifetime.signal),
    ).rejects.toThrow('D_ENTRY_ACCOUNT_GUEST_REVOKED');
    expect(vocational.registration.definition(agent, toolName)).toBeUndefined();
    expect(ctx.tools.get(toolName, agent)).toBeUndefined();

    // Explicit session-binding denial immediately unregisters the vocational tool.
    mode = 'allow';
    await expect(
      vocational.registration.refresh(agent, lifetime.signal),
    ).resolves.toBe(true);
    expect(vocational.registration.definition(agent, toolName)).toBeDefined();
    mode = 'session-denied';
    await expect(
      vocational.registration.refresh(agent, lifetime.signal),
    ).rejects.toThrow('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
    expect(vocational.registration.definition(agent, toolName)).toBeUndefined();
    expect(ctx.tools.get(toolName, agent)).toBeUndefined();

    // Re-enable then empty allowlist also immediately unregisters.
    mode = 'allow';
    await expect(
      vocational.registration.refresh(agent, lifetime.signal),
    ).resolves.toBe(true);
    expect(vocational.registration.definition(agent, toolName)).toBeDefined();
    mode = 'empty';
    await expect(
      vocational.registration.refresh(agent, lifetime.signal),
    ).resolves.toBe(true);
    expect(vocational.registration.definition(agent, toolName)).toBeUndefined();
  } finally {
    lifetime.abort();
    await release();
    await releaseToolContext.dispose();
    await ctx.fiber.dispose();
  }
});

function collectPluginNames(
  rows: readonly PresetDefinition['plugins'][number][],
): string[] {
  const names: string[] = [];
  for (const row of rows) {
    names.push(row.name);
    if (
      (row.name === 'cordis:group' ||
        row.name === '@deepseek-ai/cordis-plugin-group' ||
        row.group === true) &&
      Array.isArray(row.config)
    )
      names.push(...collectPluginNames(row.config));
  }
  return names;
}

it('strips ask-user and nested plan-mode packages from the real standard preset while keeping other preset plugins', () => {
  const standard = composeEntries(nativeWebBundlePatches()).find(
    ({ id, name }) =>
      id === 'preset-standard' && name === '@deepseek-ai/dsh-agent-preset',
  );
  const rawPlugins = standard?.config?.plugins as
    PresetDefinition['plugins'] | undefined;
  expect(rawPlugins).toBeDefined();
  const rawNames = collectPluginNames(rawPlugins!);
  // Confirm the stock standard preset actually declares both packages before filtering.
  expect(rawNames).toContain('@deepseek-ai/dsh-tool-ask-user');
  expect(rawNames).toContain('@deepseek-ai/dsh-plan-mode');

  const filtered = accountEmployeePresetTools(rawPlugins!);
  const filteredNames = collectPluginNames(filtered);
  expect(filteredNames).not.toContain('@deepseek-ai/dsh-tool-ask-user');
  expect(filteredNames).not.toContain('@deepseek-ai/dsh-plan-mode');
  expect(filteredNames).not.toContain('@deepseek-ai/dsh-tool-fs');
  expect(filteredNames).not.toContain('@deepseek-ai/dsh-tool-fs-search');
  expect(filteredNames).not.toContain('@deepseek-ai/dsh-tool-bash');
  expect(filteredNames).toContain('@deepseek-ai/dsh-persona');
  expect(filteredNames).toContain('@deepseek-ai/dsh-time-context');

  // Also strip withheld packages nested under `@deepseek-ai/cordis-plugin-group`
  // or `group: true` carriers recognized by `@deepseek-ai/dsh-app-boot`.
  const nestedGroups = accountEmployeePresetTools([
    {
      name: '@deepseek-ai/cordis-plugin-group',
      config: [
        { name: '@deepseek-ai/dsh-tool-ask-user' },
        { name: '@deepseek-ai/dsh-time-context' },
      ],
    },
    {
      name: 'custom-group',
      group: true,
      config: [
        {
          name: '@deepseek-ai/dsh-plan-mode',
          config: { section: 'Plan mode.' },
        },
        { name: '@deepseek-ai/dsh-persona' },
      ],
    } as PresetDefinition['plugins'][number],
  ]);
  expect(nestedGroups).toEqual([
    {
      name: '@deepseek-ai/cordis-plugin-group',
      config: [{ name: '@deepseek-ai/dsh-time-context' }],
    },
    {
      name: 'custom-group',
      group: true,
      config: [{ name: '@deepseek-ai/dsh-persona' }],
    },
  ]);
});

it('does not load or mount withheld ask_user_question or exit_plan_mode packages even when supplied in preset plugins', async () => {
  const modules = await loadAccountEmployeeToolModules(import.meta.filename);
  const loadedPackages: readonly string[] = [...modules.tools.keys()];
  expect(loadedPackages).not.toContain('@deepseek-ai/dsh-tool-ask-user');
  expect(loadedPackages).not.toContain('@deepseek-ai/dsh-plan-mode');
  expect(loadedPackages).toContain('@deepseek-ai/dsh-tool-bash');
  expect(loadedPackages).toContain('@deepseek-ai/dsh-tool-todo');
  expect(loadedPackages).toContain('@deepseek-ai/dsh-tool-skill');
  expect(loadedPackages).toContain('@deepseek-ai/dsh-tool-schedule');

  const ctx = new Context();
  await ctx.plugin(SystemPrompt, {});
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(ToolRuntime, {});
  await ctx.plugin(SkillRegistry, {});
  const ask = vi.fn();
  ctx.provide('userQuestions', { ask } as unknown as Context['userQuestions']);
  ctx.provide('agents', {} as Context['agents']);
  ctx.provide('shellEnv', { collect: () => ({}) });
  ctx.provide('workingDirectory', {
    ensure: async () => '/work',
  } as unknown as Context['workingDirectory']);
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'read-only' }) });
  ctx.provide('shell', {
    sandboxMode: 'workspace-write',
    resolve: () => {
      throw Error('unused');
    },
    execute: async () => {
      throw Error('unused');
    },
  } as unknown as Context['shell']);
  try {
    const registry = createAccountEmployeeToolRegistry(ctx);
    await registry.mountTools({
      modules,
      plugins: [
        { name: '@deepseek-ai/dsh-tool-bash' },
        { name: '@deepseek-ai/dsh-tool-ask-user' },
        {
          name: 'cordis:group',
          config: [
            {
              name: '@deepseek-ai/dsh-plan-mode',
              config: { section: 'Plan mode fixture.' },
            },
          ],
        },
        {
          name: '@deepseek-ai/dsh-tool-todo',
          config: { allowParallelInProgress: true },
        },
        { name: '@deepseek-ai/dsh-tool-skill' },
        { name: '@deepseek-ai/dsh-tool-schedule' },
      ],
      subagents: false,
    });
    expect(ctx.tools.get('ask_user_question')).toBeUndefined();
    expect(ctx.tools.get('exit_plan_mode')).toBeUndefined();
    expect(registry.admitted.has('ask_user_question')).toBe(false);
    expect(registry.admitted.has('exit_plan_mode')).toBe(false);
    expect([...registry.admitted.keys()]).toEqual([
      'bash',
      'todo_write',
      'skill',
    ]);
    expect(ask).not.toHaveBeenCalled();
  } finally {
    await ctx.fiber.dispose();
  }
});

it('strips dsh-tool-present from standard/nested presets, mounts and admits present for root agents, and isolates subagents and non-science accounts', async () => {
  const standard = composeEntries(nativeWebBundlePatches()).find(
    ({ id, name }) =>
      id === 'preset-standard' && name === '@deepseek-ai/dsh-agent-preset',
  );
  const rawPlugins = standard?.config?.plugins as
    PresetDefinition['plugins'] | undefined;
  expect(rawPlugins).toBeDefined();
  expect(collectPluginNames(rawPlugins!)).toContain(
    '@deepseek-ai/dsh-tool-present',
  );

  // Preset filtering removes dsh-tool-present (top-level and nested) so presets cannot double-mount it.
  expect(
    collectPluginNames(accountEmployeePresetTools(rawPlugins!)),
  ).not.toContain('@deepseek-ai/dsh-tool-present');
  const nestedFiltered = accountEmployeePresetTools([
    {
      name: 'cordis:group',
      group: true,
      config: [
        { name: '@deepseek-ai/dsh-tool-present', config: { maxFiles: 4 } },
        { name: '@deepseek-ai/dsh-time-context' },
      ],
    } as PresetDefinition['plugins'][number],
  ]);
  expect(collectPluginNames(nestedFiltered)).not.toContain(
    '@deepseek-ai/dsh-tool-present',
  );
  expect(collectPluginNames(nestedFiltered)).toContain(
    '@deepseek-ai/dsh-time-context',
  );

  // present requires root agent (never exposed to delegated subagents).
  expect(requiresRootAgent('present')).toBe(true);

  const modules = await loadAccountEmployeeToolModules(import.meta.filename);
  expect([...modules.tools.keys()]).toContain('@deepseek-ai/dsh-tool-present');

  // Verify mounting top-level and nested cordis:group present plugin, plus root vs subagent guard isolation.
  for (const nested of [false, true]) {
    const ctx = new Context();
    await ctx.plugin(SystemPrompt, {});
    await ctx.plugin(SessionProjectionRegistry);
    await ctx.plugin(ToolRuntime, {});
    await ctx.plugin(SkillRegistry, {});
    ctx.provide('userQuestions', {
      ask: vi.fn(),
    } as unknown as Context['userQuestions']);
    ctx.provide('agents', {} as Context['agents']);
    ctx.provide('shellEnv', { collect: () => ({}) });
    ctx.provide('workingDirectory', {
      ensure: async () => '/work',
    } as unknown as Context['workingDirectory']);
    ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'read-only' }) });
    ctx.provide('fs', {
      lstat: async () => undefined,
      resolve: async (p: string) => p,
      stat: async () => undefined,
      processPath: (p: string) => p,
    } as unknown as Context['fs']);
    ctx.provide('shell', {
      sandboxMode: 'workspace-write',
      resolve: () => {
        throw Error('unused');
      },
      execute: async () => {
        throw Error('unused');
      },
    } as unknown as Context['shell']);
    try {
      const registry = createAccountEmployeeToolRegistry(ctx);
      const rootAgent = {
        id: 'root-session-1',
        session: {
          id: 'root-session-1',
          header: {},
          requestHeader: () => undefined,
        },
      } as unknown as Agent;
      const childAgent = {
        id: 'child-session-1',
        session: {
          id: 'child-session-1',
          header: { parentSession: 'root-session-1' },
          requestHeader: () => undefined,
        },
      } as unknown as Agent;
      installAccountEmployeeToolGuard(ctx, {
        admitted: () => registry.admitted,
        delegationDepthOf: (agent) => (agent === childAgent ? 1 : 0),
        readCurrent: async () => {
          throw Error('unused');
        },
        current: {} as never,
        lifetime: new AbortController().signal,
        writes: {
          register: async () => {},
          finish: async () => {},
        },
      });
      const plugins: PresetDefinition['plugins'] = [
        { name: '@deepseek-ai/dsh-tool-bash' },
        {
          name: '@deepseek-ai/dsh-tool-todo',
          config: { allowParallelInProgress: true },
        },
        { name: '@deepseek-ai/dsh-tool-skill' },
        { name: '@deepseek-ai/dsh-tool-schedule' },
        nested
          ? ({
              name: 'cordis:group',
              group: true,
              config: [
                {
                  name: '@deepseek-ai/dsh-tool-present',
                  config: { maxFiles: 4 },
                },
              ],
            } as PresetDefinition['plugins'][number])
          : { name: '@deepseek-ai/dsh-tool-present' },
      ];
      await registry.mountTools({
        modules,
        plugins,
        subagents: false,
      });
      expect(ctx.tools.get('present')).toBeDefined();
      expect(registry.admitted.get('present')).toBe(ctx.tools.get('present'));
      // Non-science accounts get `present` without leaking science proxy tools.
      expect(registry.hasScienceProxy()).toBe(false);
      expect(registry.admitted.has('materials_project_query')).toBe(false);

      // Root agent sees `present` in systemPrompt; delegated subagent does NOT.
      const rootPrompt = await ctx.systemPrompt.assemble({
        scope: rootAgent,
        agent: rootAgent,
      });
      expect(rootPrompt.tools.map(({ name }) => name)).toContain('present');
      const childPrompt = await ctx.systemPrompt.assemble({
        scope: childAgent,
        agent: childAgent,
      });
      expect(childPrompt.tools.map(({ name }) => name)).not.toContain(
        'present',
      );

      // Subagent calling `present` directly is blocked by tool guard.
      const childExec = await executeNativeTool(ctx.tools, {
        name: 'present',
        arguments: { files: [{ path: 'report.md' }] },
        callId: 'subagent-present-call' as never,
        agent: childAgent,
        signal: new AbortController().signal,
      });
      expect(childExec.isError).toBe(true);
      expect(
        JSON.stringify(childExec.isError ? childExec.error : ''),
      ).toContain('D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE');
    } finally {
      await ctx.fiber.dispose();
    }
  }
});
