import { Context } from '@deepseek-ai/cordis';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime, {
  defineTool,
  type ToolExecutionInput,
} from '@deepseek-ai/dsh-tools';
import { expect, it, vi } from 'vitest';
import { installAccountEmployeeToolGuard } from './account-employee-tool-guard.js';

async function createToolRuntime() {
  const ctx = new Context();
  await ctx.plugin(SystemPrompt, {});
  await ctx.plugin(ToolRuntime, {});
  const execute = vi.fn(async () => 'dispatched');
  ctx.tools.register(
    defineTool({
      name: 'synthetic_stock_tool',
      description: 'Observe dispatch without using a real subprocess.',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, text) => [{ type: 'text', text }],
      },
      execute,
    }),
  );
  return {
    ctx,
    execute,
    call: () =>
      ctx.tools.execute({
        name: 'synthetic_stock_tool',
        callId: 'synthetic-stock-call' as ToolExecutionInput['callId'],
        arguments: {},
        signal: new AbortController().signal,
      }),
  };
}

it('denies the pinned ToolRuntime before dispatch after an extensible allow decision', async () => {
  const tools = await createToolRuntime();
  try {
    const earlierAllow = vi.fn(async () => ({ kind: 'allow' }) as const);
    tools.ctx.on('tools/pre-execute', earlierAllow);
    await tools.ctx.plugin({
      inject: ['tools'],
      apply: installAccountEmployeeToolGuard,
    });
    expect(await tools.call()).toMatchObject({
      isError: true,
      error: { message: 'D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE' },
    });
    expect(earlierAllow).toHaveBeenCalledOnce();
    expect(tools.execute).not.toHaveBeenCalled();
  } finally {
    await tools.ctx.fiber.dispose();
  }
});

it('keeps the account guard isolated to its owning Cordis scope', async () => {
  const account = await createToolRuntime();
  const legacy = await createToolRuntime();
  try {
    await account.ctx.plugin({
      inject: ['tools'],
      apply: installAccountEmployeeToolGuard,
    });
    expect(await account.call()).toMatchObject({ isError: true });
    expect(await legacy.call()).not.toMatchObject({ isError: true });
    expect(account.execute).not.toHaveBeenCalled();
    expect(legacy.execute).toHaveBeenCalledOnce();
  } finally {
    await account.ctx.fiber.dispose();
    await legacy.ctx.fiber.dispose();
  }
});
