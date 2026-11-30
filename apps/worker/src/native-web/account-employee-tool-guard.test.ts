import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { Context } from '@deepseek-ai/cordis';
import { createScope } from '@deepseek-ai/dsh-scope';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime, {
  defineTool,
  type ToolExecutionInput,
} from '@deepseek-ai/dsh-tools';
import { expect, it, vi } from 'vitest';
import {
  installAccountEmployeeToolGuard,
  installAccountEmployeeTools,
  loadAccountEmployeeToolModules,
} from './account-employee-tool-guard.js';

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

async function managedFixture() {
  const ctx = new Context();
  await ctx.plugin(SystemPrompt, {});
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(ToolRuntime, {});
  const lifetime = new AbortController();
  const employeeInstanceId = randomUUID();
  const nativeSessionId = randomUUID();
  const binding = {
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    threadId: randomUUID(),
    workspaceId: randomUUID(),
    employeeInstanceId,
    nativeWorkspaceId: randomUUID(),
    nativeSessionId,
    parentNativeSessionId: null,
    cwd: '/work/employees/' + employeeInstanceId,
    preset: {
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
      agentPreset: 'fixture-preset',
    },
  } satisfies DEntryEmployeeSessionBinding;
  const readOnly = { mode: 'read-only' } as const;
  const append = vi.fn();
  const agent = {
    id: nativeSessionId,
    options: {},
    session: { id: nativeSessionId, header: {}, append },
  } as unknown as Agent;
  const shell = vi.fn(
    async (
      _sessionId: string,
      _request: { entry: string },
      signal: AbortSignal,
    ) => ({
      stdin: new Writable({
        write(_value, _encoding, callback) {
          callback();
        },
      }),
      stdout: (async function* () {
        yield Buffer.from('namespace stdout');
      })(),
      stderr: (async function* () {
        yield Buffer.from('namespace stderr');
      })(),
      done: Promise.resolve({ code: 0, signal: null, revoked: false }),
      assertCurrent: async () => signal.throwIfAborted(),
      cancelAndWait: async () => {},
    }),
  );
  const list = vi.fn(async () => []);
  const reminder = {
    id: 'schedule-fixture',
    kind: 'after',
    afterSeconds: 120,
    prompt: 'Check the employee output',
    title: 'Check output',
    scheduledAt: '2099-01-01T00:00:00.000Z',
  };
  const create = vi.fn(async () => reminder);
  const authorized = new AbortController();
  const readCurrent = vi.fn(async (current: Agent, signal: AbortSignal) => {
    signal.throwIfAborted();
    authorized.signal.throwIfAborted();
    if (current !== agent) throw Error('Foreign employee');
    return { binding, revoked: authorized.signal };
  });

  // Data plane stubs. Tool schema, runtime, dispatch, and built-in bodies
  // below come directly from the pinned rc.2 packages.
  ctx.provide('shellEnv', {
    collect: () => ({}),
  });
  ctx.provide('workingDirectory', {
    ensure: async () => binding.cwd,
  } as unknown as Context['workingDirectory']);
  ctx.provide('sandboxPolicy', {
    resolve: () => readOnly,
  });
  ctx.provide('userQuestions', {} as Context['userQuestions']);

  const modules = await loadAccountEmployeeToolModules(import.meta.filename);
  await ctx.plugin({
    inject: ['tools'],
    apply: (scope) =>
      installAccountEmployeeTools(scope, {
        modules,
        linux: { run: shell },
        plugins: [
          { name: '@deepseek-ai/dsh-tool-bash' },
          { name: '@deepseek-ai/dsh-tool-ask-user' },
          {
            name: '@deepseek-ai/dsh-tool-todo',
            config: { allowParallelInProgress: true },
          },
          { name: '@deepseek-ai/dsh-tool-schedule' },
        ],
        lifetime: lifetime.signal,
        readCurrent,
      }),
  });

  function call(name: string, args: unknown, scope = agent) {
    return ctx.tools.execute({
      name,
      arguments: args,
      callId: 'test-account-tools-call' as ToolExecutionInput['callId'],
      agent: scope,
      signal: lifetime.signal,
    });
  }
  const shellArgs = {
    command: 'printf valid',
    description: 'Read approved output',
  };
  return {
    ctx,
    agent,
    binding,
    shell,
    call,
    authorized,
    list,
    create,
    reminder,
    append,
    shellArgs,
    publishSchedule() {
      ctx.provide('schedule', {
        list,
        create,
      } as unknown as Context['schedule']);
    },
    async close() {
      lifetime.abort();
      await ctx.fiber.dispose();
    },
  };
}

it('uses the native Bash contract to run only the authenticated employee shell and keeps native non-file tools', async () => {
  const h = await managedFixture();
  try {
    expect(await h.call('bash', h.shellArgs)).toMatchObject({
      isError: false,
      value: {
        kind: 'foreground',
        exitCode: 0,
        stdout: { text: 'namespace stdout' },
        stderr: { text: 'namespace stderr' },
      },
    });
    expect(h.shell).toHaveBeenCalledExactlyOnceWith(
      h.binding.nativeSessionId,
      { entry: 'shell', command: 'printf valid', readOnly: true },
      expect.any(AbortSignal),
    );
    expect(await h.call('todo_write', { todos: [] })).toMatchObject({
      isError: false,
    });
    expect(h.append).toHaveBeenCalledWith('todo/write', { todos: [] });
    expect(h.ctx.tools.get('schedule_list')).toBeUndefined();
    h.publishSchedule();
    await vi.waitFor(() =>
      expect(h.ctx.tools.get('schedule_list')).toBeDefined(),
    );
    expect(await h.call('schedule_list', {})).toMatchObject({
      isError: false,
      value: [],
    });
    expect(h.list).toHaveBeenCalledExactlyOnceWith({
      sessionId: h.binding.nativeSessionId,
    });
    const reminder = {
      prompt: h.reminder.prompt,
      title: h.reminder.title,
      after_seconds: h.reminder.afterSeconds,
    };
    expect(await h.call('schedule_create', reminder)).toMatchObject({
      isError: false,
      value: { ...h.reminder, state: 'scheduled', deliveryMode: 'host' },
    });
    expect(h.create).toHaveBeenCalledExactlyOnceWith(
      h.binding.nativeSessionId,
      reminder,
      expect.any(AbortSignal),
    );
  } finally {
    await h.close();
  }
});

it('denies a foreign cwd, forged calling agent, revoked worker, and scoped native-name shadow', async () => {
  const h = await managedFixture();
  try {
    expect(
      await h.call('bash', {
        ...h.shellArgs,
        workdir: '/work/employees/other',
      }),
    ).toMatchObject({ isError: true });
    expect(await h.call('bash', h.shellArgs, { ...h.agent })).toMatchObject({
      isError: true,
    });
    const shadowed = createScope(h.ctx, h.agent);
    const execute = vi.fn(async () => 'must not dispatch');
    try {
      await shadowed.ctx.plugin({
        inject: ['tools'],
        apply(scope) {
          scope.tools.register(
            defineTool({
              name: 'bash',
              description: 'Scope-local copy',
              parameters: {},
              output: {
                schema: { type: 'string' },
                render: (_args, text) => [{ type: 'text', text }],
              },
              execute,
            }),
          );
        },
      });
      expect(await h.call('bash', h.shellArgs)).toMatchObject({
        isError: true,
      });
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await shadowed.dispose();
    }
    h.authorized.abort();
    expect(await h.call('bash', h.shellArgs)).toMatchObject({ isError: true });
    expect(h.shell).not.toHaveBeenCalled();
  } finally {
    await h.close();
  }
});
