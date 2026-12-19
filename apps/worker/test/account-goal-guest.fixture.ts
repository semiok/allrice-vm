import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  DEntryEmployeeSessionBinding,
  DEntryGoalScope,
} from '@allrice/contracts';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry, { agentEvents, type Agent } from '@deepseek-ai/dsh-agent';
import { agentPresetProjectionDefinition } from '@deepseek-ai/dsh-agent-preset-registry';
import CommandRuntime, { parseCommand } from '@deepseek-ai/dsh-commands';
import { GoalService } from '@deepseek-ai/dsh-goal';
import { carrierKeyOf, createScope } from '@deepseek-ai/dsh-scope';
import SessionStore from '@deepseek-ai/dsh-session-store';
import { SessionId } from '@deepseek-ai/dsh-session';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import { onTestFinished, vi } from 'vitest';
import {
  createFixtureSession,
  provideFixtureSessionQuery,
} from './native-session.fixture.js';
import { loadFixtureToolRuntime } from './native-tool-call.fixture.js';
import { installAccountEmployeeToolGuard } from '../src/native-web/account-employee-tool-guard.js';
import {
  guardAccountGoalService,
  installAccountGoalGuest,
  loadAccountGoalTools,
} from '../src/native-web/account-goal-guest.js';

export async function createAccountGoalGuestFixture(
  overrides: Partial<Parameters<typeof installAccountGoalGuest>[1]> = {},
  withTools = false,
  identity?: { scope: DEntryGoalScope; binding: DEntryEmployeeSessionBinding },
) {
  const ctx = new Context();
  const root = await mkdtemp(join(tmpdir(), 'allrice-account-goal-'));
  onTestFinished(async () => {
    await ctx.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  });
  await ctx.plugin(JsonlPersistence, { root, compression: 'none' }).await();
  await ctx.plugin(SessionData).await();
  await ctx.plugin(SessionStore).await();
  await ctx.plugin(SessionProjectionRegistry).await();
  await ctx.plugin(AgentRegistry).await();
  await ctx.plugin(CommandRuntime).await();
  await ctx.plugin(guardAccountGoalService(GoalService)).await();
  if (withTools) await loadFixtureToolRuntime(ctx);

  const packages = createRequire(import.meta.url);
  const fromWebApp = createRequire(
    packages.resolve('@deepseek-ai/dsh-web-app/package.json'),
  );
  await ctx
    .plugin(
      await import(
        pathToFileURL(fromWebApp.resolve('@deepseek-ai/dsh-command-goal')).href
      ),
    )
    .await();

  const host = identity?.scope.host ?? {
    personId: randomUUID(),
    organizationId: randomUUID(),
    vmId: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 7,
    generation: randomUUID(),
  };
  const scope: DEntryGoalScope = identity?.scope ?? {
    host,
    employeeInstanceId: randomUUID(),
    nativeSessionId: SessionId(randomUUID()),
    executionId: randomUUID(),
    attemptId: randomUUID(),
    loginSessionId: randomUUID(),
  };
  const preset = identity?.binding.preset.agentPreset ?? 'fixture-preset';
  const binding: DEntryEmployeeSessionBinding = identity?.binding ?? {
    ...host,
    employeeInstanceId: scope.employeeInstanceId,
    nativeSessionId: scope.nativeSessionId,
    cwd: '/work/employees/' + scope.employeeInstanceId,
    parentNativeSessionId: null,
    threadId: randomUUID(),
    workspaceId: randomUUID(),
    nativeWorkspaceId: randomUUID(),
    preset: {
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
      agentPreset: preset,
    },
  };
  ctx.provide('agentPresets', {
    composedPreset: () => preset,
  } as unknown as Context['agentPresets']);
  await ctx.sessionProjections.register(agentPresetProjectionDefinition);
  const session = await createFixtureSession(
    ctx,
    SessionId(scope.nativeSessionId),
    {
      meta: { cwd: binding.cwd, agentPreset: preset },
    },
  );
  provideFixtureSessionQuery(ctx);
  const lifecycle = { status: 'idle', wait: Promise.resolve() };
  const agent = {
    id: session.id,
    session,
    ctx,
    get status() {
      return lifecycle.status;
    },
    inbox: { nextStep: [], nextTurn: [], prepend: vi.fn(), remove: vi.fn() },
    cancel: vi.fn(),
    whenIdle: () => lifecycle.wait,
  } as unknown as Agent;
  let scopeContext = ctx;
  if (withTools) {
    const tools = ctx.plugin({
      inject: ['tools', 'goals', 'agents', 'sessionProjections'],
      apply() {},
    });
    await tools.await();
    scopeContext = tools.ctx;
  }
  Object.assign(agent, { ctx: createScope(scopeContext, agent).ctx });
  const detachAgent = await ctx.agents.register(agent);
  ctx.provide('sessionController', {
    resolveAgent: async () => ({ agent }),
  } as unknown as Context['sessionController']);

  const signal = new AbortController().signal;
  const guest = installAccountGoalGuest(ctx, {
    host,
    lifetime: signal,
    readSession: async () => ({ binding }),
    runLinux: async () => {
      throw Error('unexpected Linux operation');
    },
    parseCommand,
    carrierKeyOf,
    authorize: async () => {},
    authorizeRound: async () => {},
    recordMutation: async () => {},
    ...(withTools && {
      tools: await loadAccountGoalTools(
        scopeContext,
        createRequire(
          new URL(
            '../../../packages/dsh-web-composition/package.json',
            import.meta.url,
          ),
        ).resolve('@deepseek-ai/dsh/package.json'),
      ),
    }),
    ...overrides,
  });
  if (withTools) {
    await ctx
      .plugin({
        inject: ['tools'],
        apply(scope) {
          installAccountEmployeeToolGuard(scope, {
            admitted: () => new Map(),
            delegationDepthOf: () => 0,
            goalDefinition: guest.toolDefinition,
            async readCurrent(candidate) {
              if (candidate !== agent) throw Error('foreign employee');
              return { binding, revoked: signal };
            },
            current: new AsyncLocalStorage(),
            lifetime: signal,
          });
        },
      })
      .await();
  }
  const native = agentEvents(ctx, agent);
  return {
    ctx,
    guest,
    scope,
    agent,
    session,
    native,
    lifecycle,
    signal,
    detachAgent,
  };
}
