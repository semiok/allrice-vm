import { createRequire } from 'node:module';
import { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools';
import { expect, it } from 'vitest';
import {
  createAccountEmployeeToolRegistry,
  createAccountVocationalTools,
} from './registry.js';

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
