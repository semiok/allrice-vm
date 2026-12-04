import { Context } from '@deepseek-ai/cordis';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools';
import { expect, it } from 'vitest';
import { createAccountEmployeeToolRegistry } from './registry.js';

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
