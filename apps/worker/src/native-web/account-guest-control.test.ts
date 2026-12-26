import { executeNativeTool } from '../../test/native-tool-call.fixture.js';
import {
  createDetachedFixtureSession,
  createFixtureSession,
} from '../../test/native-session.fixture.js';
import { mountFixtureSessionController } from '../../test/native-session-controller.fixture.js';
import { nativeDispatchInboxOutcome } from './account-capabilities/native-proof.js';
import { accountMcpDispatchRecord } from './account-capabilities/mcp/wire.js';
import type { McpModelDispatch } from './account-capabilities/mcp/history.js';
import { getEventListeners, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ACCOUNT_OPENAI_SOL_HIGH,
  DEntryDelegationToolInputSchema,
  type DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent';
import {
  agentPresetProjectionDefinition,
  type PresetDefinition,
} from '@deepseek-ai/dsh-agent-preset-registry';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import { GatewayLlmAdapter } from '@allrice/model-gateway';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import { SessionQueryError } from '@deepseek-ai/dsh-session-query';
import SkillRegistry from '@deepseek-ai/dsh-skill';
import Subagents from '@deepseek-ai/dsh-subagent';
import * as SpawnSubagents from '@deepseek-ai/dsh-subagent-spawn-in-process';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime, { type ToolExecutionInput } from '@deepseek-ai/dsh-tools';
import * as NativeTools from '@deepseek-ai/dsh-tool-registry-native';
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types';
import LlmRuntime, {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  ReasoningEffortId,
  ToolCallId,
  type GenerateOptions,
} from '@deepseek-ai/dsh-llm';
import { SessionStore } from '@deepseek-ai/dsh-session-store';
import {
  buildSessionHeader,
  SessionId,
  SessionLogOffset,
  SessionSeq,
} from '@deepseek-ai/dsh-session';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  assertAccountModelWriteDeadline,
  installAccountModelWriteFence,
  createAccountModelSyncReceipts,
  discardRetainedAccountInput,
  nativeDelegationIssuer,
  nativeDelegationReceipt,
  nativeDelegationResult,
  nativeInboxFacts,
  projectDelegationText,
  readAccountGuestSessionBinding,
  readAccountGuestSubagentGrant,
  readAccountGuestTeamGrant,
  readNativeDelegationJournal,
  submitAccountWriteReceipt,
} from './account-guest-control.js';
import { accountModelAdapterForGuest } from './account-model-selection.js';
import { accountModelSyncCapability } from './account-capabilities/model-wire.js';
import {
  createAccountGuestTurnReader,
  readAccountGuestSessionProjection,
} from './account-capabilities/guest-control.js';
import {
  accountTurnBindingPending,
  accountTurnContextCommands,
  accountTurnProtocolHeader,
  accountTurnProtocolUnconfirmed,
} from './account-capabilities/turn-context-wire.js';
import {
  accountToolLeaseClock,
  accountToolLeaseContent,
  accountToolLeaseMs,
  type AccountToolLeaseFrame,
} from './account-capabilities/team-lease-wire.js';
import type { createGuestTurnContext } from './account-capabilities/turn-context.js';
import type { createAccountVocationalTools } from './account-capabilities/registry.js';
import type { NativeWebModelAdapter } from './launch.js';
import {
  AccountGuestReadSessionRequestSchema,
  requireAccountGuestProviders,
} from './production-account-control.js';
import { readStageAAccountGuestFiles } from './account-guest-artifacts.js';
import { deferredPromptFact } from './prompt-observation.js';
import { joinAccountModelSync } from './account-host/tasks.js';
import type * as ProductionGuest from './account-guest-control.js';
import type * as AccountTerminalProvider from './account-terminal-provider.js';
import type * as AccountSystemPrompt from './account-system-prompt.js';

async function stageAccountGuest(directory: string) {
  const files = await readStageAAccountGuestFiles(directory);
  await Promise.all(
    files.map(async ({ path, contents, mode }) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, contents, { mode });
    }),
  );
}

async function mountFixtureSubagents(ctx: Context) {
  await ctx.plugin(Subagents, {}).await();
  await ctx.plugin(SpawnSubagents, { providerName: 'spawn' }).await();
}

it('admits only the Worker-pinned model during native sync, including a model without an effort', async () => {
  const ctx = new Context();
  const home = await mkdtemp(join(tmpdir(), 'account-platform-model-'));
  try {
    await ctx.plugin(AgentRegistry);
    await ctx
      .plugin(JsonlPersistence, {
        root: join(home, 'sessions'),
        compression: 'none',
      })
      .await();
    await ctx.plugin(SessionStore);
    await ctx.plugin(SessionData).await();
    await ctx.plugin(SessionProjectionRegistry).await();
    await ctx.plugin(SystemPrompt, {});
    await ctx.plugin(ToolRuntime, {}).await();
    await ctx.plugin(NativeTools).await();
    await ctx.plugin(LlmRuntime);
    await ctx.plugin(AgentLoop, {});
    ctx.llm.registerAdapter(
      ['fixture'],
      new GatewayLlmAdapter('http://localhost/v1/stream', undefined, {
        provider: 'fixture',
        model: 'test',
        modelInfo: { provider: 'fixture', id: 'test', name: 'Fixture' },
        resolveCallReference: async () => {
          throw Error('Unexpected inference request');
        },
      }),
    );
    let write!: ReturnType<typeof installAccountModelWriteFence>;
    await ctx.plugin((child) => {
      write = installAccountModelWriteFence(child);
    });
    const { agent } = await ctx.agents.create({
      sessionId: SessionId(randomUUID()),
      meta: { cwd: home },
      agentOptions: { provider: 'fixture', model: 'test' },
    });

    const controller = await mountFixtureSessionController(ctx, home);
    const model = { provider: 'openai', id: 'gpt-4.1', name: 'GPT-4.1' };
    const other = { ...model, id: 'gpt-4.1-mini' };
    const adapter = new GatewayLlmAdapter(
      'http://localhost/v1/stream',
      undefined,
      {
        provider: model.provider,
        model: model.id,
        models: [],
        platformModels: [model, other],
        platformModelDuringSync: write.currentSelection,
        resolveCallReference: async () => {
          throw Error('Unexpected inference request');
        },
      },
    );
    const registered = ctx.llm.registerAdapter([model.provider], adapter);
    try {
      const nativeSelected = { provider: model.provider, model: model.id };
      expect(await ctx.llm.listModels(model.provider)).toEqual([]);
      await expect(
        controller.selectModel({ sessionId: agent.id, ...nativeSelected }),
      ).rejects.toThrow('Select an available model');
      await expect(
        write(
          agent,
          { ...nativeSelected, reasoningEffort: 'none' },
          () => {},
          async () => {
            expect(
              await ctx.llm.isModelInCatalog(model.provider, other.id),
            ).toBe(false);
            expect(
              await controller.selectModel({
                sessionId: agent.id,
                ...nativeSelected,
              }),
            ).toEqual({ selected: nativeSelected });
          },
        ),
      ).resolves.toBe(true);
      expect(
        agent.session
          .snapshotEvents()
          .find((event) => event.type === 'model/selection')?.data,
      ).toEqual(nativeSelected);
      const check = vi.fn();
      const originalEvents = agent.session
        .snapshotEvents()
        .filter((event) => event.type === 'model/selection');
      await expect(
        write(
          agent,
          { ...nativeSelected, reasoningEffort: 'none' },
          check,
          async () => {
            expect(
              await controller.selectModel({
                sessionId: agent.id,
                ...nativeSelected,
              }),
            ).toEqual({ selected: nativeSelected });
            expect(await ctx.sessions.flush(agent.session)).toBe(true);
          },
        ),
      ).resolves.toBe('unchanged');
      expect(check).toHaveBeenCalledOnce();
      expect(
        agent.session
          .snapshotEvents()
          .filter((event) => event.type === 'model/selection'),
      ).toEqual(originalEvents);
      expect(await ctx.llm.listModels(model.provider)).toEqual([]);
    } finally {
      registered();
    }
  } finally {
    await ctx.fiber.dispose();
    await rm(home, { recursive: true, force: true });
  }
});

it('loads the sealed account Guest with the staged files and no Worker packages', async () => {
  const directory = await mkdtemp(
    join(tmpdir(), 'allrice-account-guest-seal-'),
  );
  try {
    await stageAccountGuest(directory);
    execFileSync(process.execPath, [
      '--input-type=module',
      '--eval',
      'await import(process.argv[1])',
      pathToFileURL(join(directory, 'account-guest-control.js')).href,
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('allows explicit null list options and requires both actual delegation inputs', () => {
  expect(
    DEntryDelegationToolInputSchema.parse({
      operation: 'list',
      employeeInstanceId: null,
      instructions: null,
    }),
  ).toEqual({
    operation: 'list',
    employeeInstanceId: undefined,
    instructions: undefined,
  });
  expect(
    DEntryDelegationToolInputSchema.safeParse({
      operation: 'delegate',
      employeeInstanceId: null,
      instructions: null,
    }).success,
  ).toBe(false);
  expect(
    DEntryDelegationToolInputSchema.safeParse({
      operation: 'delegate',
      employeeInstanceId: 'ced408fb-4451-4c4f-91d2-99b4d69e26e4',
      instructions: '   ',
    }).success,
  ).toBe(false);
});

it.each([
  'account-attachment-a2-terminal-v2',
  'account-attachment-a2-terminal-team-v2',
  'account-attachment-a2-terminal-team-v3',
  'account-attachment-a2-terminal-team-follow-v4',
  'account-attachment-a2-terminal-team-follow-v5',
  'account-attachment-a2-terminal-team-follow-v6',
  'account-attachment-a2-terminal-team-follow-goal-profile-v6',
  'account-attachment-a2-terminal-team-follow-goal-profile-v7',
  'account-attachment-a2-terminal-team-follow-goal-profile-v8',
  'account-attachment-a2-terminal-team-follow-goal-profile-v9',
  'account-attachment-a2-terminal-team-follow-goal-profile-v10',
  'account-attachment-a2-terminal-team-follow-goal-profile-v11',
  'account-attachment-a2-terminal-team-follow-goal-profile-v12',
])(
  'joins a retained Guest with provider proof %s before replacement',
  async (providers) => {
    const active = new AbortController();
    let confirmStop!: () => void;
    const stopped = new Promise<void>((resolve) => {
      confirmStop = resolve;
    });
    const stop = vi.fn(() => stopped);
    await expect(
      requireAccountGuestProviders(
        {
          providers:
            'account-attachment-a2-terminal-team-follow-goal-profile-v13',
        },
        stop,
        active.signal,
      ),
    ).resolves.toBeUndefined();
    expect(stop).not.toHaveBeenCalled();

    const settled = vi.fn();
    const incompatible = requireAccountGuestProviders(
      { providers },
      stop,
      active.signal,
    ).catch(settled);
    await Promise.resolve();
    expect(stop).toHaveBeenCalledOnce();
    expect(settled).not.toHaveBeenCalled();
    confirmStop();
    await incompatible;
    expect(settled).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'RUNTIME_NOT_READY' }),
    );
  },
);

it('preserves cancellation after joining an incompatible retained Guest', async () => {
  const active = new AbortController();
  const reason = new Error('Authority lost after Guest join');
  const stop = vi.fn(async () => active.abort(reason));

  await expect(
    requireAccountGuestProviders(
      { providers: 'account-attachment-a2-terminal-v2' },
      stop,
      active.signal,
    ),
  ).rejects.toBe(reason);
  expect(stop).toHaveBeenCalledOnce();
});

it('joins a confirmed Guest missing the required picker writer before replacement', async () => {
  const signal = new AbortController().signal;
  const legacy = {
    providers: 'account-attachment-a2-terminal-team-follow-goal-profile-v13',
  };
  let confirmStop!: () => void;
  const job = new Promise<void>((resolve) => {
    confirmStop = resolve;
  });
  const stop = vi.fn(() => job);
  const checkPicker = (proof: object) =>
    requireAccountGuestProviders(
      proof,
      stop,
      signal,
      undefined,
      undefined,
      accountModelSyncCapability,
    );
  await expect(
    requireAccountGuestProviders(legacy, stop, signal),
  ).resolves.toBeUndefined();
  await expect(
    checkPicker({ ...legacy, modelSync: accountModelSyncCapability }),
  ).resolves.toBeUndefined();
  expect(stop).not.toHaveBeenCalled();
  const settled = vi.fn();
  const retired = checkPicker(legacy).catch(settled);
  expect(stop).toHaveBeenCalledOnce();
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  confirmStop();
  await retired;
  expect(settled).toHaveBeenCalledWith(
    expect.objectContaining({ code: 'RUNTIME_NOT_READY' }),
  );
});

const dshRequire = createRequire(
  new URL(
    '../../../../packages/dsh-web-composition/package.json',
    import.meta.url,
  ),
);
const installedGuestCli = join(
  dirname(dshRequire.resolve('@deepseek-ai/dsh/package.json')),
  'lib/bin.js',
);

const accountReverse = {
  host: {
    organizationId: 'organization',
    personId: 'person',
    vmId: 'vm',
    instanceId: 'instance',
    leaseEpoch: 1,
    generation: 'generation',
  },
  secret: 'fixture',
  reverseOrigin: 'http://127.0.0.1',
  egressCapability: 'fixture',
};

const modelSyncOutcomes = ['written', 'deferred'] as const;
it.for(modelSyncOutcomes)('joins a lost %s model ACK', async (expected) => {
  const ctx = new Context();
  const durable = deferredPromptFact<void>();
  const laterWork = deferredPromptFact<void>();
  const siblingWork = deferredPromptFact<void>();
  try {
    await ctx.plugin(AgentRegistry);
    await ctx.plugin(SessionStore);
    await ctx.plugin(SessionData).await();
    await ctx.plugin(SessionProjectionRegistry).await();
    await ctx.plugin(SystemPrompt, {});
    await ctx.plugin(ToolRuntime, {}).await();
    await ctx.plugin(NativeTools).await();
    await ctx.plugin(LlmRuntime);
    await ctx.plugin(AgentLoop, {});
    let guarded!: ReturnType<typeof installAccountModelWriteFence>;
    await ctx.plugin((plugin) => {
      guarded = installAccountModelWriteFence(plugin);
    });
    const create = () =>
      ctx.agents.create({
        sessionId: SessionId(randomUUID()),
        meta: { cwd: '/tmp' },
        agentOptions: { provider: 'fixture', model: 'fixture' },
      });
    const { agent } = await create();
    const { agent: sibling } = await create();
    const binding = {
      ...accountReverse.host,
      employeeInstanceId: randomUUID(),
      workspaceId: randomUUID(),
      threadId: randomUUID(),
      nativeSessionId: agent.id,
      nativeWorkspaceId: randomUUID(),
      cwd: '/tmp',
      parentNativeSessionId: null,
      preset: {
        employeeRevision: 1,
        employeeVersionId: randomUUID(),
        agentPreset: 'fixture',
      },
    } satisfies DEntryEmployeeSessionBinding;
    const operation = {
      id: randomUUID(),
      scopeId: randomUUID(),
      requestId: 'model',
    };
    const receipts = createAccountModelSyncReceipts();
    const deadline = performance.now() + 1_000;
    const selected = {
      provider: 'openai-codex',
      model: 'fixture',
      reasoningEffort: ReasoningEffortId('high'),
    } as const;
    receipts.prepare(agent, binding, operation);
    const siblingFinished = vi.fn();
    const other = sibling.runMaintenance(() =>
      siblingWork.promise.then(siblingFinished),
    );
    const laterFinished = vi.fn();
    const retire = vi.fn(async () => {});
    const offerInbox = vi.fn();
    const issued = deferredPromptFact<void>();
    const joining = deferredPromptFact<void>();
    const timeout = new DOMException('control deadline', 'TimeoutError');
    const worker = joinAccountModelSync(
      operation,
      async (beforeSend) => {
        beforeSend();
        const original = receipts.run(
          agent,
          binding,
          operation,
          deadline,
          async () => {
            let appendDeadline = deadline;
            const joined = await guarded(
              agent,
              selected,
              () => assertAccountModelWriteDeadline(appendDeadline),
              async () => {
                if (expected === 'deferred') {
                  issued.resolve();
                  await durable.promise;
                  appendDeadline = 0;
                  agent.session.append('model/selection', selected);
                } else {
                  agent.session.append('model/selection', selected);
                  issued.resolve();
                  await durable.promise;
                }
              },
            );
            return joined ? 'written' : 'deferred';
          },
        );
        await issued.promise;
        await original;
        void agent.runMaintenance(() => laterWork.promise.then(laterFinished));
        throw timeout;
      },
      retire,
      {
        sessionId: agent.id,
        deadline,
        async readJoin() {
          joining.resolve();
          const outcome = await receipts.join(
            agent,
            binding,
            operation,
            deadline,
          );
          return { ...operation, sessionId: agent.id, deadline, outcome };
        },
      },
    ).then((result) => {
      if (result.ok) offerInbox();
      return result;
    });
    await issued.promise;
    const joined = vi.fn();
    const proof = receipts
      .join(agent, binding, operation, deadline)
      .then(joined);
    await Promise.resolve();
    expect(joined).not.toHaveBeenCalled();
    durable.resolve();
    await joining.promise;
    await expect(worker).resolves.toEqual({
      ok: false,
      joined: true,
      outcome: expected,
      recovered: true,
      error:
        expected === 'written'
          ? timeout
          : expect.objectContaining({ cause: timeout }),
    });
    await proof;
    expect(
      agent.session
        .snapshotEvents()
        .filter(({ type }) => type === 'model/selection'),
    ).toHaveLength(expected === 'written' ? 1 : 0);
    expect(offerInbox).not.toHaveBeenCalled();
    expect(retire).not.toHaveBeenCalled();
    expect(siblingFinished).not.toHaveBeenCalled();
    expect(laterFinished).not.toHaveBeenCalled();
    expect(() =>
      receipts.join(sibling, binding, operation, deadline),
    ).toThrow();
    expect(() =>
      receipts.join(agent, binding, operation, deadline + 1),
    ).toThrow();
    const unstarted = { ...operation, scopeId: randomUUID() };
    receipts.prepare(agent, binding, unstarted);
    await expect(
      receipts.join(agent, binding, unstarted, deadline),
    ).resolves.toBe('not-started');
    const late = vi.fn(async () => 'written' as const);
    expect(() =>
      receipts.run(agent, binding, unstarted, deadline, late),
    ).toThrow();
    expect(late).not.toHaveBeenCalled();
    siblingWork.resolve();
    await other;
  } finally {
    durable.resolve();
    laterWork.resolve();
    siblingWork.resolve();
    await ctx.fiber.dispose();
  }
});

it.each([false, true])(
  'refuses a late model append with root shutdown %s',
  async (shutdown) => {
    const ctx = new Context();
    const selection = {
      provider: 'openai-codex',
      model: 'gpt-6.2-sol',
      reasoningEffort: ReasoningEffortId('high'),
    } as const;
    const expired = Error('login expired');
    let loginCurrent = true;
    let unqueue!: () => void;
    const queue = new Promise<void>((resolve) => {
      unqueue = resolve;
    });
    const assertLogin = () => {
      if (!loginCurrent) throw expired;
    };
    let stopped: Promise<unknown> | undefined;
    try {
      await ctx.plugin(AgentRegistry);
      await ctx.plugin(SessionStore);
      await ctx.plugin(SessionData).await();
      await ctx.plugin(SessionProjectionRegistry).await();
      await ctx.plugin(SystemPrompt, {});
      await ctx.plugin(ToolRuntime, {}).await();
      await ctx.plugin(NativeTools).await();
      await ctx.plugin(LlmRuntime);
      await ctx.plugin(AgentLoop, {});
      const sessions = ctx.sessions;
      const { agent } = await ctx.agents.create({
        sessionId: SessionId(randomUUID()),
        meta: { cwd: '/tmp' },
        agentOptions: { provider: 'fixture', model: 'fixture' },
      });
      const { session } = agent;
      let guarded!: ReturnType<typeof installAccountModelWriteFence>;
      await ctx.plugin((plugin) => {
        guarded = installAccountModelWriteFence(plugin);
      });
      const append = async () => {
        await queue;
        session.append('model/selection', selection);
      };
      const selectionEvents = () =>
        session
          .snapshotEvents()
          .filter(({ type }) => type === 'model/selection');
      const response = guarded(agent, selection, assertLogin, append);
      const observed = shutdown
        ? expect(response).rejects.toBeDefined()
        : expect(response).rejects.toMatchObject({ errors: [expired] });
      const secondWrite = vi.fn(async () => {});
      await expect(
        guarded(agent, selection, assertLogin, secondWrite),
      ).resolves.toBe(false);
      expect(secondWrite).not.toHaveBeenCalled();
      if (shutdown) {
        let detached = false;
        stopped = ctx.fiber.dispose().then(() => {
          detached = true;
        });
        await delay(1);
        expect(detached).toBe(false);
        expect(sessions.get(agent.id)).toBe(session);
      }
      loginCurrent = false;
      unqueue();
      await observed;
      expect(selectionEvents()).toHaveLength(0);
      if (!shutdown) {
        loginCurrent = true;
        await expect(
          guarded(agent, selection, assertLogin, append),
        ).resolves.toBe(true);
        expect(selectionEvents()).toHaveLength(1);
      }
    } finally {
      unqueue();
      await (stopped ?? ctx.fiber.dispose());
    }
  },
);

it('mounts the production Guest and resolves both turn hooks over HTTP', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'allrice-account-turn-'));
  const ctx = new Context();
  const host = {
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    generation: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 1,
  };
  const binding = {
    organizationId: host.organizationId,
    personId: host.personId,
    vmId: host.vmId,
    employeeInstanceId: randomUUID(),
    workspaceId: randomUUID(),
    threadId: randomUUID(),
    nativeSessionId: randomUUID(),
    nativeWorkspaceId: randomUUID(),
    cwd: '/work',
    parentNativeSessionId: null,
    preset: {
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
      agentPreset: 'fixture-preset',
    },
  } satisfies DEntryEmployeeSessionBinding;
  const agent = {
    id: binding.nativeSessionId,
    options: {},
    session: await createDetachedFixtureSession(
      buildSessionHeader(SessionId(binding.nativeSessionId), {
        cwd: binding.cwd,
      }),
    ),
  } as unknown as Agent;
  const commands = z.discriminatedUnion('command', [
    ...accountTurnContextCommands(z),
    AccountGuestReadSessionRequestSchema,
  ]);
  const route = {
    provider: 'openai-codex',
    model: 'gpt-6.2-sol',
    reasoningEffort: 'high',
  };
  const secret = 'a'.repeat(64);
  const seen: string[] = [];
  let bindingPending: false | 'once' | 'persistent' = false;
  const reverse = createServer(async (request, reply) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = commands.parse(JSON.parse(Buffer.concat(chunks).toString()));
      expect(request.url).toBe('/v1/account-control');
      expect(request.headers['x-allrice-account-control']).toBe(secret);
      expect(body.generation).toBe(host.generation);
      expect(body.args.id).toBe(binding.nativeSessionId);
      if (body.command === 'read-session') {
        seen.push(
          body.args.vocational
            ? 'read-session:' + body.args.vocational
            : body.command,
        );
        reply
          .writeHead(200, {
            'content-type': 'application/json',
            [accountTurnProtocolHeader]: '1',
          })
          .end(
            JSON.stringify({ binding, peerEmployeeIds: [], vocational: [] }),
          );
        return;
      }
      expect(body.args).toMatchObject({
        id: binding.nativeSessionId,
        model: true,
      });
      seen.push(body.command);
      const dispatch = {
        sessionBinding: { binding, peerEmployeeIds: [] },
        modelRoute: route,
      };
      const pending = body.command === 'read-turn-prep' && bindingPending;
      if (pending === 'once') bindingPending = false;
      reply
        .writeHead(200, { 'content-type': 'application/json' })
        .end(
          JSON.stringify(
            body.command === 'read-turn-prep'
              ? pending
                ? accountTurnBindingPending
                : { ...dispatch, brandMediaGrant: null }
              : dispatch,
          ),
        );
    } catch {
      reply.writeHead(403).end();
    }
  });
  try {
    reverse.listen(0, '127.0.0.1');
    await once(reverse, 'listening');
    const address = reverse.address();
    if (!address || typeof address === 'string')
      throw Error('Missing TCP port');
    await stageAccountGuest(directory);
    const require = createRequire(import.meta.url);
    const terminal = require(
      join(directory, 'account-terminal-provider.js'),
    ) as typeof AccountTerminalProvider;
    const control = require(
      join(directory, 'account-guest-control.js'),
    ) as typeof ProductionGuest;

    // Supply native services at the Cordis boundary. The staged Guest and
    // its terminal guard, tool plugins and HTTP readers run unmodified.
    await ctx.plugin(SessionData).await();
    await ctx.plugin(SessionProjectionRegistry).await();
    const accountPrompt = require(
      join(directory, 'account-system-prompt.js'),
    ) as typeof AccountSystemPrompt;
    await ctx
      .plugin(accountPrompt, {
        cliPath: installedGuestCli,
        prompt: {},
      })
      .await();
    await ctx.plugin(SkillRegistry, {});
    await ctx.plugin(NativeTools).await();
    vi.spyOn(ctx.sessionProjections, 'stateOf').mockReturnValue(
      binding.preset.agentPreset,
    );
    const services = {
      workspaceRegistry: { list: () => [] },
      agentPresets: { composedPreset: () => binding.preset.agentPreset },
      agents: { get: (id: string) => (id === agent.id ? agent : undefined) },
      attachments: { publish() {} },
      connection: { fetch: { register() {} } },
      shellEnv: { collect: () => ({}) },
      workingDirectory: { ensure: async () => binding.cwd },
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
      storageDomain: {
        async open() {
          return { table: () => new Map(), async close() {} };
        },
      },
    };
    for (const name of control.inject) {
      if (name !== 'subprocess' && name !== 'subagents' && !ctx.get(name))
        ctx.provide(name, services[name as keyof typeof services] ?? {});
    }
    await mountFixtureSubagents(ctx);
    const cliPath = installedGuestCli;
    await ctx.plugin(terminal, { cliPath });
    await ctx.plugin(control, {
      host,
      seal: { runtimeDigest: 'fixture', bwrapSha256: 'fixture' },
      employees: [],
      presets: [],
      plugins: [
        { name: '@deepseek-ai/dsh-tool-bash' },
        { name: '@deepseek-ai/dsh-tool-ask-user' },
        {
          name: '@deepseek-ai/dsh-tool-todo',
          config: { allowParallelInProgress: true },
        },
        { name: '@deepseek-ai/dsh-tool-skill' },
      ],
      cliPath,
      reverseOrigin: 'http://127.0.0.1:' + address.port,
      secret,
      egressCapability: 'fixture',
      attachmentUploadMaxBytes: 1024,
      previewMaxBytes: 1024,
      turnContext: true,
      modelSelection: true,
    });
    type TurnHooks = ReturnType<typeof createGuestTurnContext>;
    const ready = ctx.get('allriceAccountGuestReady') as {
      withTurnPrep: TurnHooks['withPrep'];
      withTurnDispatch: TurnHooks['withDispatch'];
      setAntProof(...args: unknown[]): void;
    } & Pick<
      ReturnType<typeof createAccountVocationalTools>['tools'],
      'setVocationalTools'
    >;
    ready.setAntProof(
      () => null,
      () => ({ busy: false, revision: 0 }),
      undefined,
      undefined,
      () => null,
      () => 'human',
    );
    const signal = new AbortController().signal;
    await expect(
      ready.withTurnPrep(
        { agent, scope: agent, signal },
        async (model) => model,
      ),
    ).resolves.toEqual(route);
    await expect(
      ready.withTurnDispatch(
        agent,
        signal,
        async () => 'configured',
        (config, model) => ({ config, model }),
      ),
    ).resolves.toEqual({ config: 'configured', model: route });
    expect(seen).toEqual(['read-turn-prep', 'read-turn-dispatch']);
    bindingPending = 'persistent';
    seen.length = 0;
    const releaseVocational = await ready.setVocationalTools(
      [],
      (tool) => tool,
    );
    const context = { agent, scope: agent, signal };
    try {
      const assemble = vi.fn();
      await expect(ready.withTurnPrep(context, assemble)).rejects.toThrow(
        'D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE',
      );
      expect(assemble).not.toHaveBeenCalled();
      expect(seen).toEqual([
        'read-turn-prep',
        'read-session',
        'read-turn-prep',
      ]);

      bindingPending = 'once';
      seen.length = 0;
      await expect(
        ready.withTurnPrep(context, async (model) => {
          expect(model).toEqual(route);
          return ctx.systemPrompt.assemble(context);
        }),
      ).resolves.toHaveProperty('tools');
      expect(seen).toEqual([
        'read-turn-prep',
        'read-session',
        'read-turn-prep',
        'read-session:projection',
      ]);
    } finally {
      await releaseVocational();
    }
  } finally {
    try {
      await ctx.fiber.dispose();
    } finally {
      if (reverse.listening) {
        const closed = once(reverse, 'close');
        reverse.close();
        reverse.closeAllConnections();
        await closed;
      }
      await rm(directory, { recursive: true, force: true });
    }
  }
});

it('withholds ask_user_question and exit_plan_mode in the staged production Guest even when preset plugins include them', async ({
  signal,
}) => {
  const directory = await mkdtemp(join(tmpdir(), 'allrice-account-ask-gate-'));
  const ctx = new Context();
  const host = {
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    generation: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 1,
  };
  const binding = {
    organizationId: host.organizationId,
    personId: host.personId,
    vmId: host.vmId,
    employeeInstanceId: randomUUID(),
    workspaceId: randomUUID(),
    threadId: randomUUID(),
    nativeSessionId: randomUUID(),
    nativeWorkspaceId: randomUUID(),
    cwd: '/work',
    parentNativeSessionId: null,
    preset: {
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
      agentPreset: 'fixture-preset',
    },
  } satisfies DEntryEmployeeSessionBinding;
  const secret = 'b'.repeat(64);
  const leaseRoots: string[] = [];
  // The staged Guest now opens its authority stream on the first root
  // preview. Answer it through the same HTTP contract as the Host.
  const reverse = createServer((request, reply) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      body += chunk;
    });
    request.once('end', () => {
      try {
        const { command, args, generation } = JSON.parse(body);
        if (
          request.method !== 'POST' ||
          request.url !== '/v1/account-control' ||
          request.headers.authorization !== 'Bearer fixture' ||
          request.headers['x-allrice-account-control'] !== secret ||
          command !== 'watch-tool-grants' ||
          generation !== host.generation ||
          args.id !== binding.nativeSessionId
        ) {
          reply.writeHead(403).end();
          return;
        }
        leaseRoots.push(args.id);
        const clock = performance.now();
        const { nativeSessionId, parentNativeSessionId, cwd, preset } = binding;
        const snapshot = {
          type: 'snapshot',
          generation,
          binding: { nativeSessionId, parentNativeSessionId, cwd, preset },
          expiresAt: clock + accountToolLeaseMs,
          team: null,
          subagent: null,
          delegationActive: false,
        } satisfies AccountToolLeaseFrame;
        reply.writeHead(200, {
          'content-type': accountToolLeaseContent,
          [accountToolLeaseClock]: String(clock),
        });
        reply.write(JSON.stringify(snapshot) + '\n');
      } catch {
        reply.writeHead(400).end();
      }
    });
  });
  const askUserQuestion = vi.fn();
  const registeredPresets: PresetDefinition[] = [];
  const routes = new Map<string, (request: Request) => Promise<Response>>();
  const collectPlugins = (
    rows: readonly PresetDefinition['plugins'][number][],
  ): string[] =>
    rows.flatMap((row) => [
      row.name,
      ...((row.name === 'cordis:group' ||
        row.name === '@deepseek-ai/cordis-plugin-group' ||
        row.group === true) &&
      Array.isArray(row.config)
        ? collectPlugins(row.config)
        : []),
    ]);
  try {
    reverse.listen(0, '127.0.0.1');
    await once(reverse, 'listening');
    const address = reverse.address();
    if (!address || typeof address === 'string') throw Error('Missing port');
    await stageAccountGuest(directory);
    const require = createRequire(import.meta.url);
    const terminal = require(
      join(directory, 'account-terminal-provider.js'),
    ) as typeof AccountTerminalProvider;
    const control = require(
      join(directory, 'account-guest-control.js'),
    ) as typeof ProductionGuest;

    await ctx.plugin(SessionData).await();
    await ctx.plugin(SessionStore).await();
    await ctx.plugin(SessionProjectionRegistry).await();
    await ctx.sessionProjections.register(agentPresetProjectionDefinition);
    const rootId = SessionId(binding.nativeSessionId);
    const agent = {
      id: rootId,
      options: {},
      session: await createFixtureSession(ctx, rootId, {
        meta: { cwd: binding.cwd, agentPreset: binding.preset.agentPreset },
      }),
    } as unknown as Agent;
    const childId = SessionId(randomUUID());
    const child = {
      id: childId,
      options: { subagentDepth: 1 },
      session: await createFixtureSession(ctx, childId, {
        meta: {
          cwd: binding.cwd,
          parentSession: rootId,
          origin: 'subagent',
          delegationDepth: 1,
        },
      }),
    } as unknown as Agent;
    const accountPrompt = require(
      join(directory, 'account-system-prompt.js'),
    ) as typeof AccountSystemPrompt;
    await ctx
      .plugin(accountPrompt, {
        cliPath: installedGuestCli,
        prompt: {},
      })
      .await();
    await ctx.plugin(SkillRegistry, {});
    await ctx.plugin(NativeTools).await();
    const services = {
      workspaceRegistry: { list: () => [] },
      agentPresets: {
        composedPreset: () => binding.preset.agentPreset,
        register: async (definition: PresetDefinition) => {
          registeredPresets.push(definition);
          return async () => {};
        },
        resolve: async (id: string) => ({ id }),
      },
      agents: {
        get: (id: string) =>
          id === agent.id ? agent : id === child.id ? child : undefined,
      },
      attachments: { publish() {} },
      connection: {
        fetch: {
          register(route: {
            path: string;
            fetch: (req: Request) => Promise<Response>;
          }) {
            routes.set(route.path, route.fetch);
          },
        },
      },
      shellEnv: { collect: () => ({}) },
      workingDirectory: { ensure: async () => binding.cwd },
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
      storageDomain: {
        async open() {
          return { table: () => new Map(), async close() {} };
        },
      },
      userQuestions: {
        ask: askUserQuestion,
        askTimed: askUserQuestion,
      },
    };
    for (const name of control.inject) {
      if (name !== 'subprocess' && name !== 'subagents' && !ctx.get(name))
        ctx.provide(name, services[name as keyof typeof services] ?? {});
    }
    await mountFixtureSubagents(ctx);
    const cliPath = installedGuestCli;
    await ctx.plugin(terminal, { cliPath });
    await ctx.plugin(control, {
      host,
      seal: { runtimeDigest: 'fixture', bwrapSha256: 'fixture' },
      employees: [],
      presets: [
        {
          ...binding.preset,
          instructions: 'Assist concisely.',
        },
      ],
      plugins: [
        { name: '@deepseek-ai/dsh-persona', config: { prefix: 'Base' } },
        { name: '@deepseek-ai/dsh-tool-bash' },
        { name: '@deepseek-ai/dsh-tool-ask-user' },
        {
          id: 'planning',
          name: 'cordis:group',
          group: true,
          isolate: { planMode: true },
          config: [
            {
              id: 'plan-mode',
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
      ],
      cliPath,
      reverseOrigin: 'http://127.0.0.1:' + address.port,
      secret,
      egressCapability: 'fixture',
      attachmentUploadMaxBytes: 1024,
      previewMaxBytes: 1024,
    });

    // Registered employee preset has both withheld packages stripped by hostControls.
    expect(registeredPresets).toHaveLength(1);
    const presetPlugins = collectPlugins(registeredPresets[0]!.plugins);
    expect(presetPlugins).not.toContain('@deepseek-ai/dsh-tool-ask-user');
    expect(presetPlugins).not.toContain('@deepseek-ai/dsh-plan-mode');
    expect(presetPlugins).toContain('@deepseek-ai/dsh-persona');

    // Neither withheld tool is registered in the live Guest ToolRuntime.
    expect(ctx.tools.get('ask_user_question')).toBeUndefined();
    expect(ctx.tools.get('exit_plan_mode')).toBeUndefined();

    // Root and child subagent model tool catalogs omit both and stay stably ordered.
    const rootFirst = (
      await ctx.systemPrompt.assemble({ scope: agent, agent, signal })
    ).tools.map(({ name }) => name);
    const rootSecond = (
      await ctx.systemPrompt.assemble({ scope: agent, agent, signal })
    ).tools.map(({ name }) => name);
    expect(rootFirst).toEqual(rootSecond);
    expect(rootFirst).toEqual(['bash', 'skill', 'todo_write']);
    expect(leaseRoots).toEqual([binding.nativeSessionId]);

    const childFirst = (
      await ctx.systemPrompt.assemble({ scope: child, agent: child, signal })
    ).tools.map(({ name }) => name);
    const childSecond = (
      await ctx.systemPrompt.assemble({ scope: child, agent: child, signal })
    ).tools.map(({ name }) => name);
    expect(childFirst).toEqual(childSecond);
    expect(childFirst).toEqual(['bash', 'skill', 'todo_write']);

    // Forced direct invocation is denied on both root and child without touching userQuestions.
    for (const target of [agent, child]) {
      expect(
        await executeNativeTool(ctx.tools, {
          name: 'ask_user_question',
          arguments: { questions: [{ id: 'q1', question: 'Proceed?' }] },
          callId: 'direct-ask' as ToolExecutionInput['callId'],
          agent: target,
          signal,
        }),
      ).toMatchObject({
        isError: true,
        error: { message: 'D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE' },
      });
      expect(
        await executeNativeTool(ctx.tools, {
          name: 'exit_plan_mode',
          arguments: { plan: '# Plan\n- step 1' },
          callId: 'direct-plan' as ToolExecutionInput['callId'],
          agent: target,
          signal,
        }),
      ).toMatchObject({
        isError: true,
        error: { message: 'D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE' },
      });
    }
    expect(askUserQuestion).not.toHaveBeenCalled();
    const controlRoute = routes.get('/api/allrice-account/control');
    expect(controlRoute).toBeDefined();
    const proveResponse = await controlRoute!(
      new Request('http://127.0.0.1/api/allrice-account/control', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-allrice-account-control': secret,
        },
        body: JSON.stringify({
          generation: host.generation,
          command: 'prove',
          args: {},
        }),
      }),
    );
    expect(proveResponse.status).toBe(200);
    await expect(proveResponse.json()).resolves.toMatchObject({
      value: { toolPrompt: 'account-employee-tool-prompt-v24' },
    });
  } finally {
    try {
      await ctx.fiber.dispose();
    } finally {
      if (reverse.listening) {
        const closed = once(reverse, 'close');
        reverse.close();
        reverse.closeAllConnections();
        await closed;
      }
      await rm(directory, { recursive: true, force: true });
    }
  }
});

it('uses the explicit pending receipt before selecting a model in prep', async () => {
  const reader = createAccountGuestTurnReader(accountReverse, z);
  const signal = new AbortController().signal;
  const send = vi.spyOn(globalThis, 'fetch');
  try {
    send.mockResolvedValueOnce(
      new Response(null, {
        status: 503,
        headers: { 'x-allrice-account-retry': 'a2-write-frozen' },
      }),
    );
    await expect(reader.readPrep('session', signal, true)).rejects.toThrow(
      'D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE',
    );
    expect(send).toHaveBeenCalledOnce();

    send.mockResolvedValueOnce(Response.json(accountTurnBindingPending));
    await expect(reader.readPrep('session', signal, true)).resolves.toEqual(
      accountTurnBindingPending,
    );
    expect(send).toHaveBeenCalledTimes(2);

    send.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(reader.readPrep('session', signal, true)).rejects.toThrow(
      'D_ENTRY_ACCOUNT_GUEST_REVOKED',
    );
    expect(send).toHaveBeenCalledTimes(3);
  } finally {
    send.mockRestore();
  }
});

it.each([
  ['prep', 'headers'],
  ['prep', 'body'],
  ['dispatch', 'headers'],
  ['dispatch', 'body'],
])(
  'bounds %s from before transmission even when its %s never arrive',
  async (command, blocked) => {
    vi.useFakeTimers();
    const send = vi.spyOn(globalThis, 'fetch');
    const reader = createAccountGuestTurnReader(
      { ...accountReverse, modelSelection: true },
      z,
    );
    const signal = new AbortController().signal;
    const waiting = (active: AbortSignal) =>
      new Promise<never>((_, reject) =>
        active.addEventListener('abort', () => reject(active.reason), {
          once: true,
        }),
      );
    send.mockImplementationOnce(async (_url, options) => {
      const active = options!.signal!;
      if (blocked === 'headers') return waiting(active);
      const reply = new Response(null);
      vi.spyOn(reply, 'json').mockImplementationOnce(() => waiting(active));
      return reply;
    });
    try {
      const read =
        command === 'prep'
          ? reader.readPrep('session', signal, true)
          : reader.readDispatch('session', signal);
      const failed = expect(read).rejects.toThrow('暂时无法确认当前模型');
      await vi.advanceTimersByTimeAsync(6_499);
      expect(send.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await failed;
      expect(send).toHaveBeenCalledOnce();
      expect(signal.aborted).toBe(false);
    } finally {
      send.mockRestore();
      vi.useRealTimers();
    }
  },
);

function connectionFailure(code: string, syscall: string) {
  return new TypeError('fetch failed', {
    cause: Object.assign(Error('connection failed'), { code, syscall }),
  });
}

it('lets a fixed-model turn wait for its binding past the model-selection budget', async () => {
  vi.useFakeTimers();
  const send = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        setTimeout(
          () => resolve(Response.json(accountTurnBindingPending)),
          3_500,
        );
      }),
  );
  try {
    const caller = new AbortController();
    const reader = createAccountGuestTurnReader(
      { ...accountReverse, modelSelection: true },
      z,
    );
    const read = reader.readDispatch('session', caller.signal, false);
    await vi.advanceTimersByTimeAsync(3_500);
    await expect(read).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledOnce();
    expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toMatchObject({
      args: { model: false },
    });
    expect(send.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
  } finally {
    send.mockRestore();
    vi.useRealTimers();
  }
});

it('retries only one confirmed TCP refusal before a dispatch was sent', async () => {
  const send = vi.spyOn(globalThis, 'fetch');
  const refused = connectionFailure('ECONNREFUSED', 'connect');
  const signal = new AbortController().signal;
  const reader = createAccountGuestTurnReader(
    { ...accountReverse, modelSelection: true },
    z,
  );
  try {
    send
      .mockRejectedValueOnce(refused)
      .mockResolvedValueOnce(Response.json(accountTurnBindingPending));
    await expect(
      reader.readDispatch('session', signal),
    ).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]?.[1]?.signal).toBe(
      send.mock.calls[1]?.[1]?.signal,
    );
    expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toMatchObject({
      args: { id: 'session', model: true },
    });

    send.mockReset().mockRejectedValue(refused);
    await expect(reader.readDispatch('session', signal)).rejects.toBe(refused);
    expect(send).toHaveBeenCalledTimes(2);

    const reset = connectionFailure('ECONNRESET', 'read');
    send.mockReset().mockRejectedValueOnce(reset);
    await expect(reader.readDispatch('session', signal)).rejects.toBe(reset);
    expect(send).toHaveBeenCalledOnce();

    const reply = new Response(null);
    vi.spyOn(reply, 'json').mockRejectedValueOnce(refused);
    send.mockReset().mockResolvedValueOnce(reply);
    await expect(reader.readDispatch('session', signal)).rejects.toBe(refused);
    expect(send).toHaveBeenCalledOnce();
  } finally {
    send.mockRestore();
  }
});

it.each(['headers', 'body'])(
  'never replays a prep when its %s could have been lost after send',
  async (phase) => {
    const failure = connectionFailure('ECONNRESET', 'read');
    const send = vi.spyOn(globalThis, 'fetch');
    if (phase === 'headers') {
      send.mockRejectedValueOnce(failure);
    } else {
      const reply = new Response(null);
      vi.spyOn(reply, 'json').mockRejectedValueOnce(failure);
      send.mockResolvedValueOnce(reply);
    }
    try {
      const reader = createAccountGuestTurnReader(accountReverse, z);
      await expect(
        reader.readPrep('session', new AbortController().signal, true),
      ).rejects.toBe(failure);
      expect(send).toHaveBeenCalledOnce();
    } finally {
      send.mockRestore();
    }
  },
);

it('distinguishes a possible old Worker from overload without replaying dispatch', async () => {
  const send = vi.spyOn(globalThis, 'fetch');
  const signal = new AbortController().signal;
  const reader = createAccountGuestTurnReader(
    { ...accountReverse, modelSelection: true },
    z,
  );
  try {
    send.mockResolvedValueOnce(
      Response.json({ code: 'UNAVAILABLE' }, { status: 502 }),
    );
    await expect(reader.readPrep('session', signal, true)).resolves.toBe(
      accountTurnProtocolUnconfirmed,
    );
    expect(send).toHaveBeenCalledOnce();
    send.mockResolvedValueOnce(
      new Response(null, {
        status: 502,
        headers: { [accountTurnProtocolHeader]: '1' },
      }),
    );
    await expect(reader.readPrep('session', signal, true)).rejects.toThrow(
      '模型服务暂时无法响应',
    );
    expect(send).toHaveBeenCalledTimes(2);
    send.mockResolvedValueOnce(
      Response.json({ code: 'LIMIT_EXCEEDED' }, { status: 502 }),
    );
    await expect(reader.readPrep('session', signal, true)).rejects.toThrow(
      '模型服务暂时无法响应',
    );
    send.mockResolvedValueOnce(new Response(null, { status: 502 }));
    await expect(reader.readDispatch('session', signal)).rejects.toThrow(
      '模型服务暂时无法响应',
    );
    expect(send).toHaveBeenCalledTimes(4);
  } finally {
    send.mockRestore();
  }
});

it('releases account read listeners and preserves the exact Guest or caller abort', async () => {
  const guest = new AbortController();
  const caller = new AbortController();
  const id = 'native-session';
  const read = (lifetime = guest.signal, request = caller.signal) =>
    readAccountGuestSessionBinding(accountReverse, lifetime, id, request);
  const send = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () =>
      Response.json({ binding: { nativeSessionId: id }, peerEmployeeIds: [] }),
    );
  try {
    for (let index = 0; index < 3; index++) {
      await expect(read()).resolves.toMatchObject({
        binding: { nativeSessionId: id },
        revoked: guest.signal,
      });
      expect(getEventListeners(guest.signal, 'abort')).toHaveLength(0);
      expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0);
    }
    const draining = () =>
      new Response(null, {
        status: 503,
        headers: { 'x-allrice-account-retry': 'a2-write-frozen' },
      });
    const attempts = send.mock.calls.length;
    send.mockResolvedValueOnce(draining());
    await expect(read()).resolves.toMatchObject({
      binding: { nativeSessionId: id },
    });
    expect(send).toHaveBeenCalledTimes(attempts + 2);
    send.mockResolvedValueOnce(new Response(null, { status: 502 }));
    await expect(read()).resolves.toMatchObject({
      binding: { nativeSessionId: id },
    });
    expect(send).toHaveBeenCalledTimes(attempts + 4);
    const socketFailure = new TypeError('fetch failed', {
      cause: Object.assign(Error('Connection closed'), {
        code: 'UND_ERR_SOCKET',
      }),
    });
    send.mockRejectedValueOnce(socketFailure);
    await expect(read()).resolves.toMatchObject({
      binding: { nativeSessionId: id },
    });
    expect(send).toHaveBeenCalledTimes(attempts + 6);
    const interruptedBody = Response.json({});
    vi.spyOn(interruptedBody, 'json').mockRejectedValueOnce(socketFailure);
    send.mockResolvedValueOnce(interruptedBody);
    await expect(read()).resolves.toMatchObject({
      binding: { nativeSessionId: id },
    });
    expect(send).toHaveBeenCalledTimes(attempts + 8);
    send.mockRejectedValueOnce(
      new TypeError('fetch failed', {
        cause: Object.assign(Error('Connection refused'), {
          code: 'ECONNREFUSED',
        }),
      }),
    );
    await expect(read()).resolves.toMatchObject({
      binding: { nativeSessionId: id },
    });
    expect(send).toHaveBeenCalledTimes(attempts + 10);
    send
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(new Response(null, { status: 502 }));
    await expect(read()).rejects.toThrow(
      'D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE',
    );
    expect(send).toHaveBeenCalledTimes(attempts + 12);
    expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0);
    expect(getEventListeners(guest.signal, 'abort')).toHaveLength(0);
    const duringDrain = new AbortController();
    const cancelled = new Error('fixture cancelled while draining');
    send.mockResolvedValueOnce(draining());
    const frozenRead = read(guest.signal, duringDrain.signal);
    await delay(5);
    duringDrain.abort(cancelled);
    await expect(frozenRead).rejects.toBe(cancelled);
    expect(getEventListeners(duringDrain.signal, 'abort')).toHaveLength(0);
    expect(getEventListeners(guest.signal, 'abort')).toHaveLength(0);
    for (const source of ['guest', 'caller'] as const) {
      const activeGuest = new AbortController();
      const activeCaller = new AbortController();
      const reason = new Error(source);
      send.mockImplementationOnce(async (...[, init]) => {
        const active = init?.signal;
        if (!active) throw Error('Missing active read signal');
        return new Promise<never>((_, reject) =>
          active.addEventListener('abort', () => reject(active.reason), {
            once: true,
          }),
        );
      });
      const pending = read(activeGuest.signal, activeCaller.signal);
      expect(getEventListeners(activeGuest.signal, 'abort')).toHaveLength(1);
      expect(getEventListeners(activeCaller.signal, 'abort')).toHaveLength(1);
      (source === 'guest' ? activeGuest : activeCaller).abort(reason);
      await expect(pending).rejects.toBe(reason);
      expect(getEventListeners(activeGuest.signal, 'abort')).toHaveLength(0);
      expect(getEventListeners(activeCaller.signal, 'abort')).toHaveLength(0);

      const headersGuest = new AbortController();
      const headersCaller = new AbortController();
      const response = Response.json({});
      const json = vi
        .spyOn(response, 'json')
        .mockRejectedValue(
          new DOMException('The operation was aborted.', 'AbortError'),
        );
      send.mockImplementationOnce(async () => {
        (source === 'guest' ? headersGuest : headersCaller).abort(reason);
        return response;
      });
      await expect(
        read(headersGuest.signal, headersCaller.signal),
      ).rejects.toBe(reason);
      expect(json).not.toHaveBeenCalled();
      expect(getEventListeners(headersGuest.signal, 'abort')).toHaveLength(0);
      expect(getEventListeners(headersCaller.signal, 'abort')).toHaveLength(0);
    }
  } finally {
    send.mockRestore();
  }
});

it('rechecks the current Team grant once after its own deadline and honors denial', async () => {
  const deadline = new AbortController();
  const caller = new AbortController();
  const lifetime = new AbortController();
  const timeout = vi
    .spyOn(AbortSignal, 'timeout')
    .mockReturnValueOnce(deadline.signal);
  const send = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementationOnce(async (...[, init]) => {
      const signal = init?.signal;
      if (!signal) throw Error('Missing plugin grant signal');
      return new Promise<never>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        }),
      );
    })
    .mockResolvedValueOnce(new Response('Denied', { status: 403 }));
  try {
    const pending = readAccountGuestTeamGrant(
      accountReverse,
      lifetime.signal,
      'native-session',
      caller.signal,
      z,
      true,
    );
    deadline.abort(new DOMException('Grant read timed out', 'TimeoutError'));
    await expect(pending).resolves.toBeNull();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[1]?.body).toBe(send.mock.calls[0]?.[1]?.body);
    expect(send.mock.calls[1]?.[1]?.signal?.aborted).toBe(false);
  } finally {
    send.mockRestore();
    timeout.mockRestore();
  }
});

it('preserves an explicit Team revocation after two unconfirmed replies', async () => {
  const send = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockRejectedValueOnce(new DOMException('Socket closed', 'AbortError'))
    .mockResolvedValueOnce(Response.json({ epoch: null }));
  try {
    const signal = new AbortController().signal;
    await expect(
      readAccountGuestTeamGrant(
        accountReverse,
        signal,
        'native-session',
        signal,
        z,
        true,
      ),
    ).resolves.toBeNull();
    expect(send).toHaveBeenCalledTimes(3);
    expect(new Set(send.mock.calls.map(([, init]) => init?.body)).size).toBe(1);
  } finally {
    send.mockRestore();
  }
});

it('lets concurrent live Team reads recover after a timed Host interruption', async () => {
  const epoch = 'caa5b2f5-7623-49c2-aa6c-5450605b7ce5';
  const unavailableUntil = performance.now() + 250;
  let lostReplies = 0;
  const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    if (performance.now() < unavailableUntil) {
      lostReplies++;
      return new Response(null, { status: 502 });
    }
    return Response.json({ epoch });
  });
  try {
    const signal = new AbortController().signal;
    const reads = ['parent', 'next-step', 'other-session'].map((id) =>
      readAccountGuestTeamGrant(accountReverse, signal, id, signal, z, true),
    );
    await expect(Promise.all(reads)).resolves.toEqual([epoch, epoch, epoch]);
    expect(lostReplies).toBeGreaterThanOrEqual(reads.length);
    expect(send.mock.calls.length).toBeLessThanOrEqual(reads.length * 3);
  } finally {
    send.mockRestore();
  }
});

it('uses the remaining Team retry time after a slow unconfirmed reply', async () => {
  const epoch = 'caa5b2f5-7623-49c2-aa6c-5450605b7ce5';
  const send = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockImplementationOnce(async () => {
      await delay(1_600);
      return new Response(null, { status: 502 });
    })
    .mockResolvedValueOnce(Response.json({ epoch }));
  try {
    const signal = new AbortController().signal;
    await expect(
      readAccountGuestTeamGrant(
        accountReverse,
        signal,
        'native-session',
        signal,
        z,
        true,
      ),
    ).resolves.toBe(epoch);
    expect(send).toHaveBeenCalledTimes(3);
  } finally {
    send.mockRestore();
  }
});

it('does not open a third Team grant read after the retry deadline', async () => {
  const retry = new AbortController();
  const expired = new DOMException('Grant read deadline', 'TimeoutError');
  const timeout = vi
    .spyOn(AbortSignal, 'timeout')
    .mockReturnValueOnce(new AbortController().signal)
    .mockReturnValueOnce(retry.signal);
  const response = new Response(null, { status: 502 });
  const send = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockImplementationOnce(async () => {
      retry.abort(expired);
      return response;
    });
  try {
    const signal = new AbortController().signal;
    await expect(
      readAccountGuestTeamGrant(
        accountReverse,
        signal,
        'native-session',
        signal,
        z,
        true,
      ),
    ).rejects.toBe(expired);
    expect(send).toHaveBeenCalledTimes(2);
    expect(timeout.mock.calls).toEqual([[2_250], [2_250]]);
  } finally {
    send.mockRestore();
    timeout.mockRestore();
  }
});

it('never retries a plugin grant read cancelled by the Guest or caller', async () => {
  const send = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (...[, init]) => {
      const signal = init?.signal;
      if (!signal) throw Error('Missing plugin grant signal');
      return new Promise<never>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        }),
      );
    });
  try {
    const guest = new AbortController();
    const team = readAccountGuestTeamGrant(
      accountReverse,
      guest.signal,
      'native-session',
      new AbortController().signal,
      z,
    );
    const stopped = Error('Guest stopped');
    guest.abort(stopped);
    await expect(team).rejects.toBe(stopped);
    expect(send).toHaveBeenCalledOnce();

    const caller = new AbortController();
    const subagent = readAccountGuestSubagentGrant(
      accountReverse,
      'native-session',
      caller.signal,
      z,
    );
    const expired = new DOMException('Caller timed out', 'TimeoutError');
    caller.abort(expired);
    await expect(subagent).rejects.toBe(expired);
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    send.mockRestore();
  }
});

it('makes a fresh subagent grant read after an unconfirmed egress reply', async () => {
  const send = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(
      Response.json({ code: 'UNAVAILABLE' }, { status: 502 }),
    )
    .mockResolvedValueOnce(Response.json({ epoch: null }));
  try {
    await expect(
      readAccountGuestSubagentGrant(
        accountReverse,
        'native-session',
        new AbortController().signal,
        z,
      ),
    ).resolves.toBeNull();
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    send.mockRestore();
  }
});

it('waits through marked A2 drain responses without treating them as a revoked grant', async () => {
  const frozen = () =>
    new Response(null, {
      status: 503,
      headers: { 'x-allrice-account-retry': 'a2-write-frozen' },
    });
  const epoch = 'caa5b2f5-7623-49c2-aa6c-5450605b7ce5';
  const send = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(frozen())
    .mockResolvedValueOnce(frozen())
    .mockResolvedValueOnce(Response.json({ epoch }));
  try {
    await expect(
      readAccountGuestSubagentGrant(
        accountReverse,
        'native-session',
        new AbortController().signal,
        z,
      ),
    ).resolves.toBe(epoch);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[0]?.[1]?.signal).toBe(
      send.mock.calls[2]?.[1]?.signal,
    );
  } finally {
    send.mockRestore();
  }
});

it('preserves caller cancellation while decoding the retried grant response', async () => {
  const caller = new AbortController();
  const cancellation = Error('Caller retired the model turn');
  const response = Response.json({ epoch: null });
  vi.spyOn(response, 'json').mockImplementationOnce(async () => {
    caller.abort(cancellation);
    throw new DOMException('Response body aborted', 'AbortError');
  });
  const send = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockResolvedValueOnce(response);
  try {
    await expect(
      readAccountGuestSubagentGrant(
        accountReverse,
        'native-session',
        caller.signal,
        z,
      ),
    ).rejects.toBe(cancellation);
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    send.mockRestore();
  }
});

it('keeps the longer subagent read deadline for assembly and a shorter deadline for execution', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const send = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.json({ epoch: null }));
  try {
    const signal = new AbortController().signal;
    await expect(
      readAccountGuestSubagentGrant(
        accountReverse,
        'native-session',
        signal,
        z,
      ),
    ).resolves.toBeNull();
    await expect(
      readAccountGuestSubagentGrant(
        accountReverse,
        'native-session',
        signal,
        z,
        true,
      ),
    ).resolves.toBeNull();
    expect(timeout.mock.calls).toEqual([[2_000], [1_000]]);
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    send.mockRestore();
    timeout.mockRestore();
  }
});

it('offers Sol High only to a current Guest that proves the staged model contract', () => {
  let current = true;
  const adapter = {
    accountModelSelection: {
      connectionId: 'codex-connection',
      openAiSolHigh: () => current,
    },
  } as NativeWebModelAdapter;
  const { provider, model, reasoningEffort } = ACCOUNT_OPENAI_SOL_HIGH;
  for (const evidence of [
    {},
    { openAiSolHigh: { provider, model, reasoningEffort: 'low' } },
  ]) {
    expect(
      accountModelAdapterForGuest(adapter, evidence)?.accountModelSelection,
    ).toEqual({ connectionId: 'codex-connection' });
  }
  const installed = accountModelAdapterForGuest(adapter, {
    openAiSolHigh: { provider, model, reasoningEffort },
  });
  expect(installed?.accountModelSelection?.openAiSolHigh?.()).toBe(true);
  current = false;
  expect(installed?.accountModelSelection?.openAiSolHigh?.()).toBe(false);
});

const prompt = createUserMessage({
  content: [{ type: 'text', text: 'original input' }],
  source: {
    kind: 'user',
    rpcId: 'issued-request' as SessionRequestId,
    principal: { kind: 'allrice-d-entry', scopeId: 'fixture-scope' },
  },
});

function log(events: readonly SessionEvent[], inherited = 0) {
  return { events, inheritedEventCount: SessionLogOffset(inherited) };
}

const insertion: SessionEvent = {
  type: 'agent/inbox/spliced',
  seq: SessionSeq(0),
  time: 0,
  data: { target: 'next-turn', start: 0, inserted: [prompt] },
};

it('attests dispatch absence only from a complete exact Guest journal', () => {
  const target = {
    source: 'prompt' as const,
    requestId: 'issued-request',
    scopeId: 'fixture-scope',
  };
  expect(nativeDispatchInboxOutcome(log([]), target)).toEqual({
    kind: 'not-accepted',
  });
  expect(nativeDispatchInboxOutcome(log([insertion]), target)).toMatchObject({
    kind: 'accepted',
    receipt: { messageId: prompt.id, cursor: 0 },
  });
  expect(
    nativeDispatchInboxOutcome(log([insertion]), {
      ...target,
      scopeId: 'other',
    }),
  ).toEqual({ kind: 'unknown' });
  expect(nativeDispatchInboxOutcome(log([insertion], 1), target)).toEqual({
    kind: 'unknown',
  });
  expect(
    nativeDispatchInboxOutcome(
      log([{ ...insertion, seq: SessionSeq(3) }]),
      target,
    ),
  ).toEqual({ kind: 'unknown' });
});
const start: SessionEvent = {
  type: 'turn/start',
  seq: SessionSeq(1),
  time: 1,
  data: { turn: 1 },
};
const used: SessionEvent = {
  type: 'user/message',
  surfaceOp: 'append',
  seq: SessionSeq(2),
  time: 2,
  data: prompt,
};
const completed: SessionEvent = {
  type: 'turn/end',
  seq: SessionSeq(3),
  time: 3,
  data: { turn: 1, reason: { kind: 'completed' } },
};
const original = {
  messageId: prompt.id,
  requestId: 'issued-request',
  source: 'prompt',
} as const;

it('acknowledges the original inbox splice before the model consumes it', () => {
  expect(nativeInboxFacts(log([insertion]), original)).toEqual({
    messageId: prompt.id,
    cursor: 0,
    observedCursor: 0,
    terminal: null,
  });
  expect(
    nativeInboxFacts(log([insertion, start, used, completed]), original),
  ).toEqual({
    messageId: prompt.id,
    cursor: 0,
    observedCursor: 3,
    terminal: 'succeeded',
  });
});

it.for(['prompt', 'delegation'] as const)(
  'removes only the retained %s before waking the next turn',
  { timeout: 20_000 },
  (source) => verifyNativeRemoval(source),
);

async function verifyNativeRemoval(source: 'prompt' | 'delegation') {
  const root = await mkdtemp(join(tmpdir(), 'allrice-uncertain-inbox-'));
  const first = new Context();
  const successor = new Context();
  const nativeSessionId = SessionId(randomUUID());
  const requestId =
    source === 'delegation' ? 'd'.repeat(64) : original.requestId;
  const retained = createUserMessage({
    content: prompt.content,
    source: {
      kind: 'user',
      rpcId: requestId as SessionRequestId,
      principal: { kind: 'allrice-d-entry', scopeId: 'fixture-scope' },
    },
  });
  const signal = AbortSignal.timeout(8_000);
  const fetchModel = vi.spyOn(globalThis, 'fetch').mockImplementation(
    async () =>
      new Response(
        [
          { type: 'block-start', index: 0, blockType: 'text' },
          { type: 'text-delta', index: 0, text: '本轮完成。' },
          {
            type: 'block-end',
            index: 0,
            block: { type: 'text', text: '本轮完成。' },
          },
          { type: 'finish', reason: { kind: 'stop' } },
        ]
          .map((frame) => JSON.stringify(frame))
          .join('\n') + '\n',
      ),
  );
  async function install(ctx: Context, path: string) {
    await ctx.plugin(AgentRegistry);
    await ctx.plugin(JsonlPersistence, { root: path, compression: 'none' });
    await ctx.plugin(SessionStore);
    await ctx.plugin(SessionData).await();
    await ctx.plugin(SessionProjectionRegistry).await();
    await ctx.plugin(SystemPrompt, {});
    await ctx.plugin(ToolRuntime, {}).await();
    await ctx.plugin(NativeTools).await();
    await ctx.plugin(LlmRuntime);
    await ctx.plugin(AgentLoop, {});
    ctx.llm.registerAdapter(
      ['fixture'],
      new GatewayLlmAdapter('http://fixture.invalid/v1/stream', 'isolated', {
        provider: 'fixture',
        model: 'model',
        modelInfo: { provider: 'fixture', id: 'model', name: 'Fixture' },
        resolveCallReference: async () => 'a'.repeat(43),
      }),
    );
  }
  try {
    const originalDisk = join(root, 'predecessor');
    const retainedDisk = join(root, 'retained');
    await install(first, originalDisk);
    const before = await first.agents.create({
      sessionId: nativeSessionId,
      meta: { cwd: root },
      agentOptions: { provider: 'fixture', model: 'model' },
    });
    before.agent.send(retained, 'next-turn', false);
    expect(await first.sessions.flush(before.agent.session)).toBe(true);
    await cp(originalDisk, retainedDisk, { recursive: true });
    await before.dispose();
    expect(fetchModel).not.toHaveBeenCalled();

    await install(successor, retainedDisk);
    const persisted = await readNativeDelegationJournal(
      successor,
      nativeSessionId,
      signal,
    );
    const acceptance = nativeInboxFacts(persisted, {
      messageId: retained.id,
      requestId,
      source,
    });
    expect(acceptance?.terminal).toBeNull();
    if (!acceptance) throw Error('Missing persisted native acceptance');
    const current = await successor.agents.resume({
      resumeSessionId: nativeSessionId,
      agentOptions: { provider: 'fixture', model: 'model' },
    });
    const { agent } = current;
    const controller = await mountFixtureSessionController(successor, root);
    expect(agent.inbox.nextTurn.map(({ id }) => id)).toEqual([retained.id]);
    const target = {
      nativeSessionId,
      requestId,
      messageId: retained.id,
      cursor: acceptance.cursor,
    };
    if (source === 'delegation') {
      expect(
        nativeDelegationReceipt(persisted, target, nativeSessionId),
      ).toMatchObject({
        claimed: false,
        recoveryCut: { kind: 'pending' },
      });
    }
    const guest = {
      sessions: successor.sessions,
      sessionPersistence: successor.sessionPersistence,
      sessionController: controller,
    };
    const discard = (messageId: string, mayRemove?: () => boolean) =>
      discardRetainedAccountInput(
        guest,
        { ...target, messageId },
        signal,
        async () => {},
        (resolved) => expect(resolved).toBe(agent),
        mayRemove,
      );
    await expect(discard(randomUUID())).resolves.toBeNull();
    await expect(discard(retained.id, () => false)).resolves.toBeNull();
    const expiredBeforeRemove = vi
      .fn()
      .mockReturnValueOnce(true)
      .mockReturnValue(false);
    await expect(discard(retained.id, expiredBeforeRemove)).resolves.toBeNull();
    expect(expiredBeforeRemove).toHaveBeenCalledTimes(2);
    expect(agent.inbox.nextTurn.map(({ id }) => id)).toEqual([retained.id]);
    const removed = await discard(retained.id);
    expect(removed).toMatchObject({
      messageId: retained.id,
      cursor: acceptance.cursor,
    });
    await expect(discard(retained.id, () => false)).resolves.toEqual(removed);
    expect(agent.inbox.nextTurn).toHaveLength(0);

    const follow = createUserMessage({
      content: [{ type: 'text', text: '继续处理本会话' }],
      source: { kind: 'user' },
    });
    agent.followup(follow);
    await agent.whenIdle();
    const terminal = await readNativeDelegationJournal(
      successor,
      nativeSessionId,
      signal,
    );
    if (source === 'delegation') {
      expect(
        nativeDelegationReceipt(terminal, target, nativeSessionId),
      ).toMatchObject({
        claimed: false,
        recoveryCut: {
          kind: 'discarded',
          checkpointId: removed?.checkpointId,
        },
      });
    }
    expect(
      terminal.events.flatMap((event) =>
        event.type === 'user/message' ? [event.data.id] : [],
      ),
    ).toEqual([follow.id]);
    expect(
      terminal.events.filter(
        (event) =>
          event.type === 'agent/inbox/spliced' &&
          event.data.outcome === 'canceled',
      ),
    ).toHaveLength(1);
    expect(fetchModel).toHaveBeenCalledOnce();
  } finally {
    fetchModel.mockRestore();
    await successor.fiber.dispose();
    await first.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  }
}

it.each([false, true])(
  'settles a claimed delegation before the first native message (team return: %s)',
  (teamReturn) => {
    const claim: SessionEvent = {
      type: 'agent/inbox/spliced',
      seq: SessionSeq(2),
      time: 2,
      data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] },
    };
    const blocked: SessionEvent = {
      ...completed,
      data: { turn: 1, reason: { kind: 'blocked' } },
    };
    const wanted = {
      ...original,
      source: 'delegation',
      teamReturn: teamReturn ? true : undefined,
    } as const;
    expect(
      nativeInboxFacts(log([insertion, start, claim]), wanted)?.terminal,
    ).toBeNull();
    expect(
      nativeInboxFacts(log([insertion, start, claim, blocked]), wanted)
        ?.terminal,
    ).toBe('failed');
    expect(
      nativeInboxFacts(
        log([
          insertion,
          start,
          claim,
          { ...insertion, seq: SessionSeq(3) },
          { ...blocked, seq: SessionSeq(4) },
        ]),
        wanted,
      )?.terminal,
    ).toBeNull();
    const cancelled: SessionEvent = {
      ...claim,
      data: { ...claim.data, outcome: 'canceled' },
    };
    expect(
      nativeInboxFacts(log([insertion, start, cancelled, blocked]), wanted)
        ?.terminal,
    ).toBeNull();
    expect(
      nativeInboxFacts(log([insertion, start, claim, blocked]), {
        ...wanted,
        messageId: 'different-accepted-input',
      })?.terminal,
    ).toBeUndefined();
  },
);

it('settles a prompt canceled while its claimed turn is compacting before the first step', () => {
  const claim: SessionEvent = {
    type: 'agent/inbox/spliced',
    seq: SessionSeq(2),
    time: 2,
    data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] },
  };
  const compaction = {
    type: 'compaction/start',
    seq: SessionSeq(3),
    time: 3,
    data: { turn: 1, compactionId: 'first-compaction' },
  } as SessionEvent;
  const aborted: SessionEvent = {
    type: 'turn/end',
    seq: SessionSeq(4),
    time: 4,
    data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } },
  };
  expect(
    nativeInboxFacts(
      log([insertion, start, claim, compaction, aborted]),
      original,
    ),
  ).toMatchObject({ messageId: prompt.id, cursor: 0, terminal: 'failed' });
  expect(
    nativeInboxFacts(log([insertion, start, claim, aborted]), original)
      ?.terminal,
  ).toBeNull();
  for (const kind of ['forked', 'max-tokens'] as const) {
    const ended = { ...aborted, data: { turn: 1, reason: { kind } } };
    expect(
      nativeInboxFacts(
        log([insertion, start, claim, compaction, ended]),
        original,
      )?.terminal,
    ).toBeNull();
  }
  const canceled: SessionEvent = {
    ...claim,
    data: { ...claim.data, outcome: 'canceled' },
  };
  expect(
    nativeInboxFacts(
      log([insertion, start, canceled, compaction, aborted]),
      original,
    )?.terminal,
  ).toBeNull();
  const seed: SessionEvent = {
    type: 'session/end-seed',
    seq: SessionSeq(1),
    time: 1,
    data: {},
  };
  const resequence = (events: SessionEvent[]) =>
    events.map((event, seq) => ({ ...event, seq: SessionSeq(seq), time: seq }));
  const resumed = resequence([
    insertion,
    seed,
    canceled,
    insertion,
    start,
    claim,
    compaction,
    aborted,
  ]);
  expect(nativeInboxFacts(log(resumed), original)).toMatchObject({
    messageId: prompt.id,
    cursor: 0,
    terminal: 'failed',
  });
  const edit: SessionEvent = {
    ...claim,
    data: {
      ...claim.data,
      inserted: [{ ...prompt, content: [{ type: 'text', text: 'edited' }] }],
    },
  };
  const editedFork = resequence([
    insertion,
    seed,
    edit,
    start,
    claim,
    compaction,
    aborted,
  ]);
  expect(nativeInboxFacts(log(editedFork, 1), original)).toBeNull();
});

it('rejects another request, a mislabeled schedule and inherited events', () => {
  const events = [insertion, start, used, completed];
  expect(
    nativeInboxFacts(log(events), {
      ...original,
      requestId: 'forged',
    }),
  ).toBeNull();
  expect(
    nativeInboxFacts(log(events), {
      ...original,
      source: 'schedule',
    }),
  ).toBeNull();
  expect(nativeInboxFacts(log(events, events.length), original)).toBeNull();
});

it.each(['prompt', 'delegation'] as const)(
  'recovers a lost %s inbox reply only from one exact local request origin',
  (source) => {
    const request = {
      source,
      requestId: original.requestId,
      scopeId: 'fixture-scope',
    } as const;
    const matching = [insertion, start, used, completed];
    const ambiguous = createUserMessage({
      content: [{ type: 'text', text: 'different native message' }],
      source: prompt.source,
    });
    expect(nativeInboxFacts(log(matching), request)).toMatchObject({
      messageId: prompt.id,
      cursor: 0,
      terminal: 'succeeded',
    });
    expect(
      nativeInboxFacts(log(matching, matching.length), request),
    ).toBeNull();
    expect(
      nativeInboxFacts(log(matching), { ...request, scopeId: 'other-scope' }),
    ).toBeNull();
    expect(nativeInboxFacts(log([used]), request)).toBeNull();
    expect(
      nativeInboxFacts(log(matching), {
        ...request,
        requestId: 'different-request',
      }),
    ).toBeNull();
    expect(
      nativeInboxFacts(
        log([
          {
            ...insertion,
            data: { ...insertion.data, inserted: [prompt, ambiguous] },
          },
        ]),
        request,
      ),
    ).toBeNull();
  },
);

it('does not attach another turn terminal to the accepted message', () => {
  const other = { ...completed, data: { ...completed.data, turn: 2 } };
  expect(
    nativeInboxFacts(log([insertion, start, used, other]), original),
  ).toMatchObject({ cursor: 0, observedCursor: 3, terminal: null });
});

it('accepts only the direct native tool call in the current human turn', () => {
  const callId = 'exact-delegation-call' as Extract<
    SessionEvent,
    { type: 'tool/call' }
  >['data']['callId'];
  const call: SessionEvent = {
    type: 'tool/call',
    seq: SessionSeq(3),
    time: 3,
    data: {
      turn: 1,
      step: 1,
      callId,
      name: 'delegate_to_colleague',
      arguments: '{}',
    },
  };
  const events = [insertion, start, used, call];
  expect(nativeDelegationIssuer(log(events), callId)).toBe(prompt.id);
  const snapshot: SessionEvent = {
    type: 'user/message',
    surfaceOp: 'append',
    seq: SessionSeq(3),
    time: 3,
    data: createUserMessage({
      content: [{ type: 'text', text: 'Current employee context' }],
      source: { kind: 'runtime-context' },
    }),
  };
  const nextCall = { ...call, seq: SessionSeq(4) };
  expect(
    nativeDelegationIssuer(
      log([insertion, start, used, snapshot, nextCall]),
      callId,
    ),
  ).toBe(prompt.id);
  expect(
    nativeDelegationIssuer(log([start, snapshot, nextCall]), callId),
  ).toBeNull();
  const timeContext: SessionEvent = {
    ...snapshot,
    data: createUserMessage({
      content: [{ type: 'text', text: 'Current time' }],
      source: {
        kind: 'time-context',
        form: 'snapshot',
        sections: [{ name: 'time-context', text: 'Current time' }],
      } as unknown as typeof snapshot.data.source,
    }),
  };
  expect(
    nativeDelegationIssuer(
      log([insertion, start, used, timeContext, nextCall]),
      callId,
    ),
  ).toBe(prompt.id);
  expect(
    nativeDelegationIssuer(log([start, timeContext, nextCall]), callId),
  ).toBeNull();
  const modelSelection: SessionEvent = {
    ...snapshot,
    seq: SessionSeq(4),
    data: createUserMessage({
      content: [{ type: 'text', text: 'The model changed' }],
      source: {
        kind: 'model-selection',
        form: 'notice',
        summary: 'Previous model → New model',
      },
    }),
  };
  const afterSelection = { ...call, seq: SessionSeq(5) };
  expect(
    nativeDelegationIssuer(
      log([
        insertion,
        start,
        used,
        timeContext,
        modelSelection,
        afterSelection,
      ]),
      callId,
    ),
  ).toBe(prompt.id);
  expect(
    nativeDelegationIssuer(
      log([start, modelSelection, afterSelection]),
      callId,
    ),
  ).toBeNull();
  const catalog: SessionEvent = {
    ...snapshot,
    data: createUserMessage({
      content: [{ type: 'text', text: 'Available skills' }],
      source: { kind: 'skill-catalog', form: 'catalog', entries: [] },
    }),
  };
  expect(
    nativeDelegationIssuer(
      log([
        insertion,
        start,
        used,
        catalog,
        { ...snapshot, seq: SessionSeq(4) },
        { ...call, seq: SessionSeq(5) },
      ]),
      callId,
    ),
  ).toBe(prompt.id);
  const repeat: SessionEvent = {
    ...snapshot,
    data: createUserMessage({
      content: [{ type: 'text', text: 'Repeated tool invocation' }],
      source: {
        kind: 'repeat-tool-reminder',
        form: 'notice',
        summary: 'schedule_list × 3',
      },
    }),
  };
  expect(
    nativeDelegationIssuer(
      log([insertion, start, used, repeat, nextCall]),
      callId,
    ),
  ).toBe(prompt.id);
  expect(
    nativeDelegationIssuer(log([start, repeat, nextCall]), callId),
  ).toBeNull();
  expect(nativeDelegationIssuer(log(events), 'forged')).toBeNull();
  expect(nativeDelegationIssuer(log(events, 4), callId)).toBeNull();
  expect(nativeDelegationIssuer(log([start, call]), callId)).toBeNull();
  expect(
    nativeDelegationIssuer(
      log([...events, { ...completed, seq: SessionSeq(4) }]),
      callId,
    ),
  ).toBeNull();

  // When a queued message is steered into the running turn, nativeDelegationIssuer
  // continues to anchor the turn to the FIRST direct user prompt (M1), not the steer (M2).
  const steeredPrompt = createUserMessage({
    content: [{ type: 'text', text: '补充插话消息' }],
    source: {
      kind: 'user',
      rpcId: 'steer-req-1' as SessionRequestId,
      principal: { kind: 'allrice-d-entry', scopeId: 'steer-scope-1' },
    } as never,
  });
  const steeredEvent: SessionEvent = {
    type: 'user/message',
    surfaceOp: 'append',
    seq: SessionSeq(3),
    time: 3,
    data: steeredPrompt,
  };
  expect(
    nativeDelegationIssuer(
      log([
        insertion,
        start,
        used,
        steeredEvent,
        { ...call, seq: SessionSeq(4) },
      ]),
      callId,
    ),
  ).toBe(prompt.id);

  // Steered inbox lookup matches ONLY target:'next-step' splices (or durable user/message),
  // never an abort-race next-turn splice + inbox.remove.
  const steerLookup = {
    source: 'prompt' as const,
    requestId: 'steer-req-1',
    scopeId: 'steer-scope-1',
    steered: true as const,
  };
  const nextTurnSplice: SessionEvent = {
    type: 'agent/inbox/spliced',
    seq: SessionSeq(0),
    time: 0,
    data: { target: 'next-turn', start: 0, inserted: [steeredPrompt] },
  };
  const nextStepSplice: SessionEvent = {
    type: 'agent/inbox/spliced',
    seq: SessionSeq(1),
    time: 1,
    data: { target: 'next-step', start: 0, inserted: [steeredPrompt] },
  };
  expect(nativeInboxFacts(log([nextTurnSplice]), steerLookup)).toBeNull();
  expect(nativeInboxFacts(log([nextStepSplice]), steerLookup)).toMatchObject({
    messageId: steeredPrompt.id,
    cursor: 1,
  });
});

it('finds one durable native input by its original delegation request without replay', async () => {
  const requestId = 'c'.repeat(64) as SessionRequestId;
  const source = {
    kind: 'user',
    rpcId: requestId,
    principal: { kind: 'allrice-d-entry', scopeId: 'dispatch-attempt' },
  } as const;
  const input = createUserMessage({ content: prompt.content, source });
  const other = createUserMessage({
    content: prompt.content,
    source,
  });
  const wanted = { requestId, scopeId: source.principal.scopeId };
  const inserted: SessionEvent = {
    ...insertion,
    data: { ...insertion.data, inserted: [input] },
  };
  expect(nativeDelegationReceipt(log([inserted]), wanted)).toMatchObject({
    messageId: input.id,
    cursor: 0,
    claimed: false,
  });
  expect(
    nativeDelegationReceipt(
      log([inserted, start, { ...used, data: input }]),
      wanted,
    ),
  ).toMatchObject({
    messageId: input.id,
    cursor: 0,
    claimed: true,
    terminal: null,
  });
  expect(
    nativeDelegationReceipt(log([inserted, start, used]), wanted),
  ).toMatchObject({ messageId: input.id, claimed: false });
  const repaired = {
    ...completed,
    data: { turn: 1, reason: { kind: 'interrupted' as const } },
  };
  expect(
    nativeDelegationReceipt(
      log([inserted, start, { ...used, data: input }, repaired]),
      wanted,
    ),
  ).toMatchObject({ claimed: true, terminal: null });
  expect(nativeDelegationReceipt(log([inserted], 1), wanted)).toBeNull();
  expect(
    nativeDelegationReceipt(log([inserted]), {
      ...wanted,
      requestId: 'a'.repeat(64),
    }),
  ).toBeNull();
  expect(
    nativeDelegationReceipt(log([inserted]), {
      ...wanted,
      scopeId: 'unrelated-attempt',
    }),
  ).toBeNull();
  const legacy = { requestId, legacy: true } as const;
  const joinOldGuest = vi.fn(async () => {});
  await expect(
    requireAccountGuestProviders(
      {
        providers:
          'account-attachment-a2-terminal-team-follow-goal-profile-v11',
      },
      joinOldGuest,
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'RUNTIME_NOT_READY' });
  expect(joinOldGuest).toHaveBeenCalledOnce();
  expect(nativeDelegationReceipt(log([inserted]), legacy)).toMatchObject({
    messageId: input.id,
    claimed: false,
  });
  const unscoped = createUserMessage({
    content: prompt.content,
    source: { kind: 'user', rpcId: requestId },
  });
  expect(
    nativeDelegationReceipt(
      log([{ ...inserted, data: { ...inserted.data, inserted: [unscoped] } }]),
      legacy,
    ),
  ).toBeNull();
  const resumed = { requestId, messageId: input.id, cursor: 0 };
  const claimed = log([inserted, start, { ...used, data: input }]);
  const claimedReceipt = nativeDelegationReceipt(
    claimed,
    resumed,
    randomUUID(),
  );
  expect(claimedReceipt).toMatchObject({
    messageId: input.id,
    claimed: true,
  });
  expect(claimedReceipt).not.toHaveProperty('recoveryCut');
  expect(
    nativeDelegationReceipt(claimed, { ...resumed, cursor: 1 }),
  ).toBeNull();
  expect(
    nativeDelegationReceipt(claimed, {
      ...resumed,
      messageId: other.id,
    }),
  ).toBeNull();
  expect(
    nativeDelegationReceipt(
      log([
        {
          ...inserted,
          data: {
            ...inserted.data,
            inserted: [input, other],
          },
        },
      ]),
      wanted,
    ),
  ).toBeNull();
});

it('projects only completed text from the accepted delegation turn', () => {
  const assistant: SessionEvent = {
    type: 'assistant/message',
    surfaceOp: 'append',
    seq: SessionSeq(3),
    time: 3,
    data: {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [
          { type: 'reasoning', text: 'Private model reasoning' },
          { type: 'text', text: 'I completed the delegated task.' },
        ],
        source: { provider: 'fixture', model: 'fixture' },
      }),
      stream: [],
    },
  };
  const events = [
    insertion,
    start,
    used,
    assistant,
    { ...completed, seq: SessionSeq(4) },
    { ...start, seq: SessionSeq(5), data: { turn: 2 } },
    {
      ...assistant,
      seq: SessionSeq(6),
      data: {
        ...assistant.data,
        turn: 2,
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'A later unrelated reply' }],
          source: { provider: 'fixture', model: 'fixture' },
        }),
      },
    },
  ];
  expect(
    nativeDelegationResult(log(events), prompt.id, original.requestId),
  ).toBe('I completed the delegated task.');
  expect(
    nativeDelegationResult(log(events), prompt.id, 'other-request', true),
  ).toBeNull();
  const protectedEvents: SessionEvent[] = [
    insertion,
    start,
    used,
    {
      type: 'step/start',
      seq: SessionSeq(3),
      time: 3,
      data: { turn: 1, step: 1 },
    },
    {
      type: accountMcpDispatchRecord,
      seq: SessionSeq(4),
      time: 4,
      data: {
        anchor: 3,
        kind: 'assistant',
        pins: [
          {
            workspaceId: randomUUID(),
            employeeInstanceId: randomUUID(),
            appKey: 'gmail',
            generation: 1,
          },
        ],
      } satisfies McpModelDispatch,
    } as unknown as SessionEvent,
    { ...assistant, seq: SessionSeq(5) },
    { ...completed, seq: SessionSeq(6) },
  ];
  for (const returning of [false, true]) {
    expect(
      projectDelegationText(
        z,
        log(events),
        prompt.id,
        original.requestId,
        returning,
      ),
    ).toBe('I completed the delegated task.');
    expect(
      projectDelegationText(
        z,
        log(protectedEvents),
        prompt.id,
        original.requestId,
        returning,
      ),
    ).toBeNull();
  }
  const evolved = events.map((event) =>
    event.type === 'user/message'
      ? {
          ...event,
          data: {
            ...event.data,
            source: { kind: 'user' as const, rpcId: randomUUID() },
          },
        }
      : event,
  );
  expect(
    nativeDelegationResult(log(evolved), prompt.id, original.requestId),
  ).toBe('I completed the delegated task.');
  expect(
    nativeDelegationResult(log(evolved), prompt.id, original.requestId, true),
  ).toBeNull();
  const duplicate = log([
    ...evolved.slice(0, 6),
    { ...used, seq: SessionSeq(6) },
    { ...completed, seq: SessionSeq(7), data: { ...completed.data, turn: 2 } },
  ]);
  expect(nativeInboxFacts(duplicate, original)?.terminal).toBe('succeeded');
  expect(
    nativeDelegationResult(duplicate, prompt.id, original.requestId, true),
  ).toBeNull();
  const toolResult: SessionEvent = {
    type: 'tool/result',
    seq: SessionSeq(4),
    time: 4,
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: ToolCallId('fixture-call'),
        content: [{ type: 'text', text: 'Private tool output' }],
        isError: false,
      }),
    },
  };
  expect(
    nativeDelegationResult(
      log([
        ...evolved.slice(0, 4),
        toolResult,
        { ...completed, seq: SessionSeq(5) },
      ]),
      prompt.id,
      original.requestId,
    ),
  ).toBe('I completed the delegated task.');
  expect(
    nativeDelegationResult(
      log(
        evolved.map((event) =>
          event.type === 'user/message'
            ? {
                ...event,
                data: {
                  ...event.data,
                  source: { kind: 'runtime-context' as const },
                },
              }
            : event,
        ),
      ),
      prompt.id,
      original.requestId,
    ),
  ).toBeNull();
  const aborted = {
    ...completed,
    seq: SessionSeq(4),
    data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } },
  } satisfies SessionEvent;
  expect(
    nativeDelegationResult(
      log([...evolved.slice(0, 4), aborted, ...events.slice(5)]),
      prompt.id,
      original.requestId,
    ),
  ).toBeNull();
  expect(
    nativeDelegationResult(
      log([
        ...events.slice(0, 6),
        { ...used, seq: SessionSeq(6) },
        { ...assistant, seq: SessionSeq(7) },
      ]),
      prompt.id,
      original.requestId,
    ),
  ).toBeNull();
  expect(
    nativeDelegationResult(
      log(events.slice(0, 4)),
      prompt.id,
      original.requestId,
    ),
  ).toBeNull();
  expect(
    nativeDelegationResult(log(events, 5), prompt.id, original.requestId),
  ).toBeNull();
  const long = [
    ...events.slice(0, 3),
    {
      ...assistant,
      data: {
        ...assistant.data,
        message: createAssistantMessage({
          content: [
            { type: 'text', text: 'Data '.repeat(3_000) + 'Result: 14' },
          ],
          source: { provider: 'fixture', model: 'fixture' },
        }),
      },
    },
    ...events.slice(4),
  ];
  expect(
    nativeDelegationResult(log(long), prompt.id, original.requestId),
  ).toHaveLength(2048);
  expect(
    nativeDelegationResult(log(long), prompt.id, original.requestId, true),
  ).toMatch(/中间内容已省略[\s\S]*Result: 14$/);
});

it('delivers the original namespace receipt after transient response loss', async () => {
  const closing = new AbortController();
  const lost = Error('receipt response lost after commit');
  const send = vi
    .fn<(signal: AbortSignal) => Promise<void>>()
    .mockRejectedValueOnce(lost)
    .mockRejectedValueOnce(Error('Worker restarting'))
    .mockResolvedValue(undefined);
  try {
    await expect(submitAccountWriteReceipt(send, closing.signal)).rejects.toBe(
      lost,
    );
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    expect(send.mock.calls.every(([signal]) => !signal.aborted)).toBe(true);
  } finally {
    closing.abort();
  }
});

it('allows one final send during retirement and leaves no retry timer active', async () => {
  const closing = new AbortController();
  const lost = Error('old Guest lost egress');
  const send = vi
    .fn<(signal: AbortSignal) => Promise<void>>()
    .mockRejectedValue(lost);
  await expect(submitAccountWriteReceipt(send, closing.signal)).rejects.toBe(
    lost,
  );
  closing.abort();
  await expect(submitAccountWriteReceipt(send, closing.signal)).rejects.toBe(
    lost,
  );
  await delay(160);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls.every(([signal]) => !signal.aborted)).toBe(true);
});

it('batches read-delegation-results over one reverse read-sessions call, rejects >64 with 400, and keeps legacy read-delegation-result', async () => {
  const ctx = new Context();
  const directory = await mkdtemp(
    join(tmpdir(), 'allrice-guest-batch-delegation-'),
  );
  const secret = 'b'.repeat(64);
  const host = {
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 1,
    generation: randomUUID(),
  };
  const reverseCalls: { command: string; args: unknown }[] = [];
  const allowedSession = SessionId('delegation-allowed');
  const deniedSession = SessionId('delegation-denied');
  const frozenSession = SessionId('delegation-frozen');
  const missingSession = SessionId('delegation-missing');
  let rejectProjection = false;
  const reverse = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        command: string;
        args: { id?: string; ids?: string[] };
      };
      reverseCalls.push({ command: body.command, args: body.args });
      if (rejectProjection) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'DENIED' }));
        return;
      }
      if (body.command === 'read-sessions') {
        const ids = body.args.ids ?? [];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            allowedIds: ids.filter(
              (id) => id !== deniedSession && id !== frozenSession,
            ),
            frozenIds: ids.filter((id) => id === frozenSession),
          }),
        );
        return;
      }
      if (body.command === 'read-session') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            binding: {
              ...host,
              workspaceId: randomUUID(),
              nativeWorkspaceId: randomUUID(),
              employeeInstanceId: randomUUID(),
              threadId: randomUUID(),
              nativeSessionId: body.args.id,
              parentNativeSessionId: null,
              cwd: '/tmp',
              preset: {
                agentPreset: 'fixture',
                employeeRevision: 1,
                employeeVersionId: randomUUID(),
              },
            },
            peerEmployeeIds: [],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
  });
  reverse.listen(0, '127.0.0.1');
  await once(reverse, 'listening');
  try {
    const address = reverse.address();
    if (!address || typeof address === 'string') throw Error('Missing port');
    await stageAccountGuest(directory);
    const require = createRequire(import.meta.url);
    const terminal = require(
      join(directory, 'account-terminal-provider.js'),
    ) as typeof AccountTerminalProvider;
    const control = require(
      join(directory, 'account-guest-control.js'),
    ) as typeof ProductionGuest;
    const routes = new Map<string, (req: Request) => Promise<Response>>();
    const assistant: SessionEvent = {
      type: 'assistant/message',
      surfaceOp: 'append',
      seq: SessionSeq(3),
      time: 3,
      data: {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'Batch delegation reply' }],
          source: { provider: 'fixture', model: 'fixture' },
        }),
        stream: [],
      },
    };
    const sampleEvents: SessionEvent[] = [
      insertion,
      start,
      used,
      assistant,
      { ...completed, seq: SessionSeq(4) },
    ];
    await ctx.plugin(SystemPrompt, {});
    await ctx.plugin(SessionData).await();
    await ctx.plugin(SessionProjectionRegistry).await();
    await ctx.plugin(SkillRegistry, {});
    await ctx.plugin(ToolRuntime, {}).await();
    await ctx.plugin(NativeTools).await();
    const services = {
      workspaceRegistry: { list: () => [] },
      agentPresets: { composedPreset: () => 'fixture' },
      agents: { get: () => undefined },
      attachments: { publish() {} },
      connection: {
        fetch: {
          register(route: {
            path: string;
            fetch: (req: Request) => Promise<Response>;
          }) {
            routes.set(route.path, route.fetch);
          },
        },
      },
      sessionQuery: {
        async observeSession(id: SessionId) {
          if (id === missingSession)
            throw new SessionQueryError(
              'Missing session',
              'SESSION_QUERY_SESSION_NOT_FOUND',
            );
          expect(id).toBe(allowedSession);
          return {
            ...log(sampleEvents),
            header: { id },
            [Symbol.dispose]() {},
          };
        },
      },
      shellEnv: { collect: () => ({}) },
      workingDirectory: { ensure: async () => '/tmp' },
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
      storageDomain: {
        async open() {
          return { table: () => new Map(), async close() {} };
        },
      },
      subagents: {
        getProvider: () => ({
          name: 'spawn',
          capabilities: { depthLimit: true },
        }),
        resolveMaxDepth: () => 1,
      },
    };
    for (const name of control.inject) {
      if (name !== 'subprocess' && !ctx.get(name))
        ctx.provide(name, services[name as keyof typeof services] ?? {});
    }
    const cliPath = installedGuestCli;
    await ctx.plugin(terminal, { cliPath });
    await ctx.plugin(control, {
      host,
      seal: { runtimeDigest: 'fixture', bwrapSha256: 'fixture' },
      employees: [],
      presets: [],
      plugins: [
        { name: '@deepseek-ai/dsh-tool-bash' },
        { name: '@deepseek-ai/dsh-tool-ask-user' },
        {
          name: '@deepseek-ai/dsh-tool-todo',
          config: { allowParallelInProgress: true },
        },
        { name: '@deepseek-ai/dsh-tool-skill' },
      ],
      cliPath,
      reverseOrigin: 'http://127.0.0.1:' + address.port,
      secret,
      egressCapability: 'fixture',
      attachmentUploadMaxBytes: 1024,
      previewMaxBytes: 1024,
    });

    const controlFetch = routes.get('/api/allrice-account/control')!;
    expect(controlFetch).toBeDefined();
    const callControl = (command: string, args: unknown) =>
      controlFetch(
        new Request('http://127.0.0.1/api/allrice-account/control', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-allrice-account-control': secret,
          },
          body: JSON.stringify({
            generation: host.generation,
            command,
            args,
          }),
        }),
      );

    // 1. Batch of 4 (allowed + denied + A2-frozen + missing) makes exactly ONE reverse read-sessions call.
    const batchRes = await callControl('read-delegation-results', {
      items: [
        {
          id: allowedSession,
          messageId: prompt.id,
          requestId: original.requestId,
        },
        {
          id: deniedSession,
          messageId: prompt.id,
          requestId: original.requestId,
        },
        {
          id: frozenSession,
          messageId: prompt.id,
          requestId: original.requestId,
        },
        {
          id: missingSession,
          messageId: prompt.id,
          requestId: original.requestId,
        },
      ],
    });
    expect(batchRes.status).toBe(200);
    expect(await batchRes.json()).toEqual({
      value: {
        results: [
          { ok: true, result: 'Batch delegation reply' },
          { ok: false, error: 'D_ENTRY_DELEGATION_DENIED' },
          { ok: false, error: 'unavailable' },
          { ok: false, error: 'session/not-found' },
        ],
      },
    });
    expect(reverseCalls).toHaveLength(1);
    expect(reverseCalls[0]?.command).toBe('read-sessions');

    // 2. Out-of-range batch (>64 or empty) returns HTTP 400 gateway/arguments-invalid without touching reverse!
    const tooLarge = await callControl('read-delegation-results', {
      items: Array.from({ length: 65 }, (_, i) => ({
        id: `s-${i}`,
        messageId: prompt.id,
        requestId: original.requestId,
      })),
    });
    expect(tooLarge.status).toBe(400);
    expect(await tooLarge.json()).toMatchObject({
      code: 'gateway/arguments-invalid',
    });
    const emptyBatch = await callControl('read-delegation-results', {
      items: [],
    });
    expect(emptyBatch.status).toBe(400);
    expect(reverseCalls).toHaveLength(1);

    // 3. Legacy read-delegation-result command remains intact.
    const legacy = await callControl('read-delegation-result', {
      id: allowedSession,
      messageId: prompt.id,
      requestId: original.requestId,
    });
    expect(legacy.status).toBe(200);
    expect(await legacy.json()).toEqual({ value: 'Batch delegation reply' });
    expect(reverseCalls.at(-1)?.command).toBe('read-session');
    const item = {
      id: allowedSession,
      messageId: prompt.id,
      requestId: 'historical-request',
    };
    const strict = { ...item, forTeamReturn: true };
    const history = await callControl('read-delegation-result', item);
    expect(await history.json()).toEqual({ value: 'Batch delegation reply' });
    const strictSingle = await callControl('read-delegation-result', strict);
    expect(await strictSingle.json()).toEqual({ value: null });
    const modes = await callControl('read-delegation-results', {
      items: [item, strict],
    });
    expect(await modes.json()).toEqual({
      value: {
        results: [
          { ok: true, result: 'Batch delegation reply' },
          { ok: true, result: null },
        ],
      },
    });
    rejectProjection = true;
    for (const [command, args] of [
      ['read-delegation-result', item],
      ['read-delegation-results', { items: [item] }],
    ] as const) {
      const rejected = await callControl(command, args);
      expect(rejected.status).toBe(200);
      expect(await rejected.json()).toEqual({ guestRead: 'DENIED' });
    }
  } finally {
    await ctx.fiber.dispose();
    reverse.closeAllConnections();
    await new Promise<void>((resolve) => reverse.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

it('bypasses non-projection vocational refresh on delegation-fenced teamReturnToLead while keeping normal-turn revocation fail-closed', async () => {
  const directory = await mkdtemp(
    join(tmpdir(), 'allrice-account-guest-team-return-vocational-'),
  );
  const ctx = new Context();
  const host = {
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    generation: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 1,
  };
  const binding = {
    organizationId: host.organizationId,
    personId: host.personId,
    vmId: host.vmId,
    employeeInstanceId: randomUUID(),
    workspaceId: randomUUID(),
    threadId: randomUUID(),
    nativeSessionId: randomUUID(),
    nativeWorkspaceId: randomUUID(),
    cwd: '/work/employees/lead',
    parentNativeSessionId: null,
    preset: {
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
      agentPreset: 'fixture-preset',
    },
  } satisfies DEntryEmployeeSessionBinding;
  const vocationalRef = 'market.quote';
  const vocationalToolName = 'mcp__allrice__vocational_market_quote';
  const vocationalDefinition = {
    ref: vocationalRef,
    name: vocationalToolName,
    description: 'Fetch market quote',
    parameters: {
      type: 'object',
      properties: { symbol: { type: 'string' } },
      required: ['symbol'],
    },
    version: 'sha256:' + 'c'.repeat(64),
  };
  let headerTools: GenerateOptions['tools'];
  const session = await createDetachedFixtureSession(
    buildSessionHeader(SessionId(binding.nativeSessionId), {
      cwd: binding.cwd,
    }),
  );
  session.append('turn/start', { turn: 1 });
  vi.spyOn(session, 'requestHeader').mockImplementation(
    () =>
      (headerTools ? { tools: headerTools } : undefined) as ReturnType<
        typeof session.requestHeader
      >,
  );
  const runMaintenance = vi.fn(async () => {});
  const agent = {
    id: SessionId(binding.nativeSessionId),
    options: {},
    session,
    status: 'idle',
    runMaintenance,
  } as unknown as Agent;
  const secret = 'd'.repeat(64);
  let skillEnabled = true;
  let activeTeamReturnDelegation = false;
  const vocationalReads: Array<boolean | 'projection'> = [];
  let currentToolTurn: 'human' | 'schedule' | 'mixed' | 'goal' | 'other' =
    'human';
  const childAgent = {
    id: SessionId(randomUUID()),
    options: { subagentDepth: 1 },
    session: {
      id: SessionId(randomUUID()),
      seq: SessionSeq(1),
      inheritedEventCount: 0,
      header: {
        id: SessionId(randomUUID()),
        cwd: binding.cwd,
        parentSession: agent.id,
      },
      requestHeader: () => undefined,
      snapshotEvents: () => [],
    },
  } as unknown as Agent;
  const reverse = createServer(async (request, reply) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = AccountGuestReadSessionRequestSchema.parse(
        JSON.parse(Buffer.concat(chunks).toString()),
      );
      expect(request.url).toBe('/v1/account-control');
      expect(request.headers['x-allrice-account-control']).toBe(secret);
      expect(body.generation).toBe(host.generation);
      const mode = body.args.vocational;
      if (mode) vocationalReads.push(mode);
      // Mirror Worker account-host/sessions.ts:250-252:
      // non-projection reads return [] during active delegation;
      // projection reads return live enabled tools during teamReturnOnly.
      const allowed =
        !mode || !skillEnabled
          ? []
          : activeTeamReturnDelegation && mode !== 'projection'
            ? []
            : [vocationalRef];
      reply.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          binding,
          peerEmployeeIds: [],
          ...(mode && { vocational: allowed }),
        }),
      );
    } catch {
      reply.writeHead(403).end();
    }
  });
  const routes = new Map<string, (req: Request) => Promise<Response>>();
  try {
    reverse.listen(0, '127.0.0.1');
    await once(reverse, 'listening');
    const address = reverse.address();
    if (!address || typeof address === 'string')
      throw Error('Missing TCP port');
    await stageAccountGuest(directory);
    const require = createRequire(import.meta.url);
    const terminal = require(
      join(directory, 'account-terminal-provider.js'),
    ) as typeof AccountTerminalProvider;
    const control = require(
      join(directory, 'account-guest-control.js'),
    ) as typeof ProductionGuest;

    await ctx.plugin(SessionData).await();
    await ctx.plugin(SessionProjectionRegistry).await();
    const accountPrompt = require(
      join(directory, 'account-system-prompt.js'),
    ) as typeof AccountSystemPrompt;
    await ctx
      .plugin(accountPrompt, {
        cliPath: installedGuestCli,
        prompt: {},
      })
      .await();
    await ctx.plugin(SkillRegistry, {});
    await ctx.plugin(NativeTools).await();
    vi.spyOn(ctx.sessionProjections, 'stateOf').mockReturnValue(
      binding.preset.agentPreset,
    );
    const services = {
      workspaceRegistry: { list: () => [] },
      agentPresets: { composedPreset: () => binding.preset.agentPreset },
      agents: {
        get: (id: string) =>
          id === agent.id
            ? agent
            : id === childAgent.id
              ? childAgent
              : undefined,
      },
      attachments: { publish() {} },
      connection: {
        fetch: {
          register(route: {
            path: string;
            fetch: (req: Request) => Promise<Response>;
          }) {
            routes.set(route.path, route.fetch);
          },
        },
      },
      shellEnv: { collect: () => ({}) },
      workingDirectory: { ensure: async () => binding.cwd },
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
      storageDomain: {
        async open() {
          return { table: () => new Map(), async close() {} };
        },
      },
      sessionController: {
        async inspect() {
          return { meta: {}, inheritedEventCount: 0, events: [] };
        },
      },
    };
    for (const name of control.inject) {
      if (name !== 'subprocess' && name !== 'subagents' && !ctx.get(name))
        ctx.provide(name, services[name as keyof typeof services] ?? {});
    }
    await mountFixtureSubagents(ctx);
    const cliPath = installedGuestCli;
    await ctx.plugin(terminal, { cliPath });
    await ctx.plugin(control, {
      host,
      seal: { runtimeDigest: 'fixture', bwrapSha256: 'fixture' },
      employees: [],
      presets: [],
      plugins: [
        { name: '@deepseek-ai/dsh-tool-bash' },
        {
          name: '@deepseek-ai/dsh-tool-todo',
          config: { allowParallelInProgress: true },
        },
        { name: '@deepseek-ai/dsh-tool-skill' },
      ],
      cliPath,
      reverseOrigin: 'http://127.0.0.1:' + address.port,
      secret,
      egressCapability: 'fixture',
      attachmentUploadMaxBytes: 1024,
      previewMaxBytes: 1024,
    });
    const ready = ctx.get('allriceAccountGuestReady') as {
      allowsVocationalClaim(id: string): boolean;
      setAntProof(...args: unknown[]): () => void;
    } & ReturnType<typeof createAccountVocationalTools>['tools'];
    const releaseAntProof = ready.setAntProof(
      () => null,
      () => ({ busy: false, revision: 0 }),
      undefined,
      undefined,
      () => null,
      () => currentToolTurn,
    );
    const releaseVocational = await ready.setVocationalTools(
      [vocationalDefinition],
      (tool) => tool,
    );
    const controlFetch = routes.get('/api/allrice-account/control')!;
    const signal = new AbortController().signal;
    const makeRequest = (
      tools: NonNullable<typeof headerTools>,
      sessionId: string = agent.id,
    ) => ({
      provider: 'openai-codex',
      model: 'gpt-6.2-sol',
      sessionId: SessionId(sessionId),
      signal,
      messages: [
        createUserMessage({
          content: [{ type: 'text', text: '团队任务的结果已返回。' }],
          source: { kind: 'user' },
        }),
      ],
      tools,
    });
    try {
      // Turn 1: ordinary human turn enables and verifies vocational tools strictly.
      expect(ready.allowsVocationalClaim(agent.id)).toBe(true);
      const turn1Tools = (
        await ctx.systemPrompt.assemble({ scope: agent, agent, signal })
      ).tools;
      headerTools = turn1Tools;
      expect(turn1Tools.map(({ name }) => name)).toContain(vocationalToolName);
      vocationalReads.length = 0;
      const humanPrepared = await ready.prepareVocationalModelRequest(
        makeRequest(turn1Tools),
        true,
        signal,
      );
      expect(vocationalReads).toEqual([true]);
      expect(humanPrepared.tools?.map(({ name }) => name)).toContain(
        vocationalToolName,
      );

      // Negative gate on ordinary human turn: genuine revocation MUST throw D_ENTRY_ACCOUNT_GUEST_REVOKED.
      skillEnabled = false;
      vocationalReads.length = 0;
      await expect(
        ready.prepareVocationalModelRequest(
          makeRequest(turn1Tools),
          true,
          signal,
        ),
      ).rejects.toThrow('D_ENTRY_ACCOUNT_GUEST_REVOKED');
      expect(vocationalReads).toEqual([true]);

      // Re-enable before Turn 2.
      skillEnabled = true;
      headerTools = (
        await ctx.systemPrompt.assemble({ scope: agent, agent, signal })
      ).tools;
      expect(headerTools.map(({ name }) => name)).toContain(vocationalToolName);

      // Turn 2: real prepare-delegated-tool-prompt + inbox claim activates delegationFence.
      activeTeamReturnDelegation = true;
      const returnScope = randomUUID();
      const returnReqId = randomUUID() as SessionRequestId;
      const prepResponse = await controlFetch(
        new Request('http://127.0.0.1/api/allrice-account/control', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-allrice-account-control': secret,
          },
          body: JSON.stringify({
            generation: host.generation,
            command: 'prepare-delegated-tool-prompt',
            args: {
              binding: {
                nativeSessionId: binding.nativeSessionId,
                parentNativeSessionId: binding.parentNativeSessionId,
                cwd: binding.cwd,
                preset: binding.preset,
              },
              scopeId: returnScope,
              requestId: returnReqId,
              teamReturn: {
                teamEpoch: randomUUID(),
                runId: randomUUID(),
                preferenceRevision: 1,
                memberIds: [randomUUID()],
              },
            },
          }),
        }),
      );
      expect(prepResponse.status).toBe(200);
      const returnMessage = createUserMessage({
        content: [{ type: 'text', text: '团队任务的结果已返回。' }],
        source: {
          kind: 'user',
          rpcId: returnReqId,
          principal: { kind: 'allrice-d-entry', scopeId: returnScope },
        } as never,
      });
      ctx.emit('agent/inbox/inserted', {
        agent,
        message: returnMessage,
      });
      expect(runMaintenance).not.toHaveBeenCalled();
      ctx.emit('agent/inbox/inserted', {
        agent,
        message: createUserMessage({
          content: returnMessage.content,
          source: { kind: 'user', rpcId: randomUUID() as SessionRequestId },
        }),
      });
      expect(runMaintenance).toHaveBeenCalledOnce();
      ctx.emit('agent/inbox/claimed', {
        agent,
        message: returnMessage,
        turn: 2,
      });

      expect(ready.allowsVocationalClaim(agent.id)).toBe(false);
      vocationalReads.length = 0;
      const turn2Tools = (
        await ctx.systemPrompt.assemble({ scope: agent, agent, signal })
      ).tools;
      expect(vocationalReads).toEqual(['projection']);
      const byName = (tools: NonNullable<GenerateOptions['tools']>) =>
        [...tools].sort((a, b) => a.name.localeCompare(b.name));
      expect(byName(turn2Tools)).toEqual(byName(headerTools));

      // Even if a caller passes eligible=true, delegationFence forces eligible=false:
      // zero non-projection refresh, zero D_ENTRY_ACCOUNT_GUEST_REVOKED, tools stripped, mounted tool retained.
      vocationalReads.length = 0;
      const teamReturnPrepared = await ready.prepareVocationalModelRequest(
        makeRequest(turn2Tools),
        true,
        signal,
      );
      expect(vocationalReads).toEqual([]);
      expect(teamReturnPrepared.tools?.map(({ name }) => name)).not.toContain(
        vocationalToolName,
      );
      expect(ctx.tools.get(vocationalToolName, agent)).toBeDefined();

      // Execution guard still blocks vocational tool execution during teamReturnToLead.
      expect(
        await executeNativeTool(ctx.tools, {
          name: vocationalToolName,
          arguments: { symbol: 'AAPL' },
          callId: 'blocked-return-vocational' as ToolExecutionInput['callId'],
          agent,
          signal,
        }),
      ).toMatchObject({
        isError: true,
        error: { message: 'D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE' },
      });

      // Turn 3: turn/end releases delegationFence; normal human revocation check is strict again.
      ctx.emit(
        'session/event',
        agent.session,
        session.append('turn/end', { turn: 2, reason: { kind: 'completed' } }),
      );
      activeTeamReturnDelegation = false;
      // Non-human tool turns (schedule/goal/mixed) and child subagents also fence vocational claims.
      for (const nonHuman of ['schedule', 'goal', 'mixed', 'other'] as const) {
        currentToolTurn = nonHuman;
        expect(ready.allowsVocationalClaim(agent.id)).toBe(false);
        vocationalReads.length = 0;
        const fenced = await ready.prepareVocationalModelRequest(
          makeRequest(turn2Tools),
          true,
          signal,
        );
        expect(vocationalReads).toEqual([]);
        expect(fenced.tools?.map(({ name }) => name)).not.toContain(
          vocationalToolName,
        );
      }
      currentToolTurn = 'human';
      expect(ready.allowsVocationalClaim(childAgent.id)).toBe(false);

      // Genuine vocational disable during teamReturnToLead crops immediately via projection without crashing.
      skillEnabled = false;
      const cropScope = randomUUID();
      const cropReqId = randomUUID() as SessionRequestId;
      const cropPrep = await controlFetch(
        new Request('http://127.0.0.1/api/allrice-account/control', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-allrice-account-control': secret,
          },
          body: JSON.stringify({
            generation: host.generation,
            command: 'prepare-delegated-tool-prompt',
            args: {
              binding: {
                nativeSessionId: binding.nativeSessionId,
                parentNativeSessionId: binding.parentNativeSessionId,
                cwd: binding.cwd,
                preset: binding.preset,
              },
              scopeId: cropScope,
              requestId: cropReqId,
              teamReturn: {
                teamEpoch: randomUUID(),
                runId: randomUUID(),
                preferenceRevision: 1,
                memberIds: [randomUUID()],
              },
            },
          }),
        }),
      );
      expect(cropPrep.status).toBe(200);
      ctx.emit('agent/inbox/claimed', {
        agent,
        message: createUserMessage({
          content: [{ type: 'text', text: '团队任务的结果已返回。' }],
          source: {
            kind: 'user',
            rpcId: cropReqId,
            principal: { kind: 'allrice-d-entry', scopeId: cropScope },
          } as never,
        }),
        turn: 3,
      });
      activeTeamReturnDelegation = true;
      vocationalReads.length = 0;
      const croppedTurnTools = (
        await ctx.systemPrompt.assemble({ scope: agent, agent, signal })
      ).tools;
      expect(vocationalReads).toEqual(['projection']);
      expect(croppedTurnTools.map(({ name }) => name)).not.toContain(
        vocationalToolName,
      );
      expect(ctx.tools.get(vocationalToolName, agent)).toBeUndefined();
      ctx.emit(
        'session/event',
        agent.session,
        session.append('turn/end', { turn: 3, reason: { kind: 'completed' } }),
      );
      activeTeamReturnDelegation = false;
      skillEnabled = true;
      headerTools = (
        await ctx.systemPrompt.assemble({ scope: agent, agent, signal })
      ).tools;
      expect(headerTools.map(({ name }) => name)).toContain(vocationalToolName);

      // Turn 4: after turn/end releases delegationFence, normal human revocation check is strict again.
      expect(ready.allowsVocationalClaim(agent.id)).toBe(true);
      skillEnabled = false;
      vocationalReads.length = 0;
      await expect(
        ready.prepareVocationalModelRequest(
          makeRequest(turn2Tools),
          true,
          signal,
        ),
      ).rejects.toThrow('D_ENTRY_ACCOUNT_GUEST_REVOKED');
      expect(vocationalReads).toEqual([true]);

      // Missing agent with eligible=true stays fail-closed.
      await expect(
        ready.prepareVocationalModelRequest(
          makeRequest(turn2Tools, randomUUID()),
          true,
          signal,
        ),
      ).rejects.toThrow('D_ENTRY_ACCOUNT_GUEST_REVOKED');

      // Unset readToolTurn (after releasing ant proof) fails closed on allowsVocationalClaim.
      releaseAntProof();
      expect(ready.allowsVocationalClaim(agent.id)).toBe(false);
    } finally {
      await releaseVocational();
      releaseAntProof();
    }
  } finally {
    await ctx.fiber.dispose();
    reverse.closeAllConnections();
    await new Promise<void>((resolve) => reverse.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

it('steers a queued prompt into nextStep synchronously, cleans up abort-race nextTurn fallback, and validates attachments in the staged Guest bundle', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'allrice-guest-steer-'));
  const ctx = new Context();
  const host = {
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    generation: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 1,
  };
  const binding = {
    organizationId: host.organizationId,
    personId: host.personId,
    vmId: host.vmId,
    employeeInstanceId: randomUUID(),
    workspaceId: randomUUID(),
    threadId: randomUUID(),
    nativeSessionId: randomUUID(),
    nativeWorkspaceId: randomUUID(),
    cwd: '/work',
    parentNativeSessionId: null,
    preset: {
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
      agentPreset: 'fixture-preset',
    },
  } satisfies DEntryEmployeeSessionBinding;
  const rootOccurrence = createUserMessage({
    content: [{ type: 'text', text: '根运行回合' }],
    source: { kind: 'user', rpcId: 'root-req-1' as SessionRequestId },
  });
  let currentStatus: 'running' | 'idle' = 'running';
  let steerFallsIntoNextTurn = false;
  let imageSupported = true;
  let stagedReceipts = new Set<string>(['receipt-ok']);
  const fileRef = {
    attachmentId: 'sha256:' + 'a'.repeat(64),
    name: 'doc.pdf',
    bytes: 128,
  };
  const nextStep: Array<{ id: string; source: unknown }> = [];
  const nextTurn: Array<{ id: string; source: unknown }> = [];
  const events: SessionEvent[] = [
    {
      type: 'turn/start',
      seq: SessionSeq(0),
      time: 1,
      data: { turn: 1 },
    },
    {
      type: 'user/message',
      surfaceOp: 'append',
      seq: SessionSeq(1),
      time: 2,
      data: rootOccurrence,
    },
  ];
  const session = {
    id: binding.nativeSessionId,
    header: {
      id: binding.nativeSessionId,
      cwd: binding.cwd,
      workspaceId: binding.nativeWorkspaceId,
    },
    inheritedEventCount: 0,
    get seq() {
      return events.length;
    },
    snapshotEvents: () => [...events],
  };
  const agent = {
    id: binding.nativeSessionId,
    get status() {
      return currentStatus;
    },
    options: { preset: binding.preset.agentPreset },
    model: { current: () => ({ provider: 'openai-codex', model: 'gpt-5' }) },
    session,
    inbox: {
      nextStep,
      nextTurn,
      remove(messageId: string) {
        const idx = nextTurn.findIndex((item) => item.id === messageId);
        if (idx >= 0) nextTurn.splice(idx, 1);
      },
    },
    steer(message: { id: string; source: unknown }) {
      if (steerFallsIntoNextTurn) {
        nextTurn.push(message);
        events.push({
          type: 'agent/inbox/spliced',
          seq: SessionSeq(events.length),
          time: Date.now(),
          data: {
            target: 'next-turn',
            start: 0,
            inserted: [message as never],
          },
        });
      } else {
        nextStep.push(message);
        events.push({
          type: 'agent/inbox/spliced',
          seq: SessionSeq(events.length),
          time: Date.now(),
          data: {
            target: 'next-step',
            start: 0,
            inserted: [message as never],
          },
        });
      }
    },
  } as unknown as Agent;

  const secret = 'c'.repeat(64);
  const routes = new Map<string, (request: Request) => Promise<Response>>();
  const callControl = async (
    command: string,
    args: Record<string, unknown>,
  ) => {
    const route = routes.get('/api/allrice-account/control')!;
    const response = await route(
      new Request('http://127.0.0.1/api/allrice-account/control', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-allrice-account-control': secret,
        },
        body: JSON.stringify({ generation: host.generation, command, args }),
      }),
    );
    expect(response.status).toBe(200);
    return (await response.json()) as { value: unknown };
  };

  try {
    await stageAccountGuest(directory);
    const require = createRequire(import.meta.url);
    const terminal = require(
      join(directory, 'account-terminal-provider.js'),
    ) as typeof AccountTerminalProvider;
    const control = require(
      join(directory, 'account-guest-control.js'),
    ) as typeof ProductionGuest;

    await ctx.plugin(SystemPrompt, {});
    await ctx.plugin(SessionData).await();
    await ctx.plugin(SessionProjectionRegistry).await();
    await ctx.plugin(SkillRegistry, {});
    await ctx.plugin(ToolRuntime, {}).await();
    await ctx.plugin(NativeTools).await();
    vi.spyOn(ctx.sessionProjections, 'stateOf').mockImplementation(((
      _session: unknown,
      key: string,
    ) =>
      key === 'agentPreset' ? binding.preset.agentPreset : undefined) as never);
    const services = {
      agentPresets: {
        composedPreset: () => binding.preset.agentPreset,
        register: async () => async () => {},
        resolve: async (id: string) => ({ id }),
      },
      agents: {
        get: (id: string) =>
          id === binding.nativeSessionId ? agent : undefined,
      },
      sessions: {
        get: (id: string) =>
          id === binding.nativeSessionId ? session : undefined,
        flush: async () => true,
      },
      llm: {
        resolveModelInfo: async () => ({
          inputModalities: imageSupported ? ['text', 'image'] : ['text'],
        }),
      },
      workspaceRegistry: { archivedSessionIds: [], list: () => [] },
      attachments: {
        publish() {},
        imageLimits: { mediaTypes: ['image/png'] },
        admitPromptContent: async (parts: unknown[]) => parts,
      },
      fileUploads: {
        resolve: (_agent: unknown, receipt: string) =>
          stagedReceipts.has(receipt)
            ? { type: 'file', attachment: fileRef }
            : undefined,
        bindPrompt: () => ({
          commit() {},
          [Symbol.dispose]() {},
        }),
      },
      connection: {
        fetch: {
          register(route: {
            path: string;
            fetch: (req: Request) => Promise<Response>;
          }) {
            routes.set(route.path, route.fetch);
          },
        },
      },
      shellEnv: { collect: () => ({}) },
      workingDirectory: { ensure: async () => binding.cwd },
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
      storageDomain: {
        async open() {
          return { table: () => new Map(), async close() {} };
        },
      },
      subagents: {
        getProvider: () => ({
          name: 'spawn',
          capabilities: { depthLimit: true },
        }),
        resolveMaxDepth: () => 1,
      },
      userQuestions: { ask: vi.fn(), askTimed: vi.fn() },
    };
    for (const name of control.inject) {
      if (name !== 'subprocess' && !ctx.get(name))
        ctx.provide(name, services[name as keyof typeof services] ?? {});
    }
    if (!ctx.get('llm')) ctx.provide('llm', services.llm);
    const cliPath = installedGuestCli;
    await ctx.plugin(terminal, { cliPath });
    await ctx.plugin(control, {
      host,
      seal: { runtimeDigest: 'fixture', bwrapSha256: 'fixture' },
      employees: [],
      presets: [{ ...binding.preset, instructions: 'Assist.' }],
      plugins: [
        { name: '@deepseek-ai/dsh-tool-bash' },
        {
          name: '@deepseek-ai/dsh-tool-todo',
          config: { allowParallelInProgress: true },
        },
        { name: '@deepseek-ai/dsh-tool-skill' },
      ],
      cliPath,
      reverseOrigin: 'http://127.0.0.1:1',
      secret,
      egressCapability: 'fixture',
      attachmentUploadMaxBytes: 1024,
      previewMaxBytes: 1024,
    });

    // 1. Happy path: lands in nextStep & returns durable messageId + cursor.
    const scope1 = randomUUID();
    const ok = await callControl('steer-running-turn', {
      binding,
      sessionId: binding.nativeSessionId,
      requestId: 'steer-req-ok',
      scopeId: scope1,
      allriceOccurrence: rootOccurrence.id,
      content: [
        { type: 'text', text: '先跳过第二章' },
        { type: 'file', receiptId: 'receipt-ok' },
      ],
    });
    expect(ok.value).toMatchObject({
      kind: 'steered',
      cursor: 2,
    });
    expect(nextStep).toHaveLength(1);
    expect(nextStep[0]).toMatchObject({
      content: [
        { type: 'text', text: '先跳过第二章' },
        { type: 'file', attachment: fileRef },
      ],
      source: {
        principal: { scopeId: scope1, steerTargetMessageId: rootOccurrence.id },
      },
    });
    expect(nextTurn).toHaveLength(0);

    // 2. Abort-race fallback: agent.steer routes into nextTurn -> synchronously removed
    // and returns not-steered(steer_unavailable) with zero leaked nextTurn entry.
    steerFallsIntoNextTurn = true;
    const scopeRace = randomUUID();
    const race = await callControl('steer-running-turn', {
      binding,
      sessionId: binding.nativeSessionId,
      requestId: 'steer-req-race',
      scopeId: scopeRace,
      allriceOccurrence: rootOccurrence.id,
      content: [{ type: 'text', text: '竞态插话' }],
    });
    expect(race.value).toEqual({
      kind: 'not-steered',
      reason: 'steer_unavailable',
    });
    expect(nextTurn).toHaveLength(0);
    steerFallsIntoNextTurn = false;

    // 3. Missing file receipt or unsupported image modality -> attachment_invalid.
    stagedReceipts = new Set();
    const badFile = await callControl('steer-running-turn', {
      binding,
      sessionId: binding.nativeSessionId,
      requestId: 'steer-req-bad-file',
      scopeId: randomUUID(),
      allriceOccurrence: rootOccurrence.id,
      content: [{ type: 'file', receiptId: 'missing-receipt' }],
    });
    expect(badFile.value).toEqual({
      kind: 'not-steered',
      reason: 'attachment_invalid',
    });

    imageSupported = false;
    const badImg = await callControl('steer-running-turn', {
      binding,
      sessionId: binding.nativeSessionId,
      requestId: 'steer-req-bad-img',
      scopeId: randomUUID(),
      allriceOccurrence: rootOccurrence.id,
      content: [
        { type: 'image', mediaType: 'image/png', data: 'AAAA', name: 'x.png' },
      ],
    });
    expect(badImg.value).toEqual({
      kind: 'not-steered',
      reason: 'attachment_invalid',
    });
    imageSupported = true;

    // 4. Wrong allriceOccurrence or idle agent -> steer_unavailable.
    const wrongOcc = await callControl('steer-running-turn', {
      binding,
      sessionId: binding.nativeSessionId,
      requestId: 'steer-req-wrong-occ',
      scopeId: randomUUID(),
      allriceOccurrence: 'other-message-id',
      content: [{ type: 'text', text: '旧回合消息' }],
    });
    expect(wrongOcc.value).toEqual({
      kind: 'not-steered',
      reason: 'steer_unavailable',
    });

    currentStatus = 'idle';
    const idleRes = await callControl('steer-running-turn', {
      binding,
      sessionId: binding.nativeSessionId,
      requestId: 'steer-req-idle',
      scopeId: randomUUID(),
      allriceOccurrence: rootOccurrence.id,
      content: [{ type: 'text', text: '空闲插话' }],
    });
    expect(idleRes.value).toEqual({
      kind: 'not-steered',
      reason: 'steer_unavailable',
    });
  } finally {
    await ctx.fiber.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

describe.each(['read-session', 'read-sessions'] as const)(
  '%s error contract',
  (command) => {
    it.each([
      [401, undefined, 'INVALID_RESPONSE'],
      [403, undefined, 'INVALID_RESPONSE'],
      [403, 'DENIED', 'DENIED'],
      [404, undefined, 'INVALID_RESPONSE'],
      [409, undefined, 'UNAVAILABLE'],
      [429, undefined, 'UNAVAILABLE'],
      [502, 'UNAVAILABLE', 'UNAVAILABLE'],
    ])(
      'classifies HTTP %s with domain code %s',
      async (status, code, expected) => {
        const send = vi
          .spyOn(globalThis, 'fetch')
          .mockImplementation(async () =>
            code
              ? Response.json({ code }, { status })
              : new Response(null, { status }),
          );
        const signal = new AbortController().signal;
        try {
          await expect(
            readAccountGuestSessionProjection(
              accountReverse,
              command,
              {},
              signal,
              signal,
              (value) => value,
            ),
          ).rejects.toMatchObject({ code: expected });
          expect(send).toHaveBeenCalledTimes(status === 502 ? 2 : 1);
        } finally {
          send.mockRestore();
        }
      },
    );

    it('recovers one connection reset and preserves later transport and cancellation failures', async () => {
      const reset = Object.assign(new Error('reset'), { code: 'ECONNRESET' });
      const send = vi
        .spyOn(globalThis, 'fetch')
        .mockRejectedValueOnce(reset)
        .mockResolvedValueOnce(Response.json({ valid: true }))
        .mockRejectedValue(reset);
      const caller = new AbortController();
      const lifetime = new AbortController();
      const read = () =>
        readAccountGuestSessionProjection(
          accountReverse,
          command,
          {},
          caller.signal,
          lifetime.signal,
          (value) => value,
        );
      try {
        await expect(read()).resolves.toMatchObject({ value: { valid: true } });
        await expect(read()).rejects.toMatchObject({
          code: 'UNAVAILABLE',
          cause: reset,
        });
        expect(send).toHaveBeenCalledTimes(4);
        caller.abort();
        await expect(read()).rejects.toBe(caller.signal.reason);
        expect(send).toHaveBeenCalledTimes(4);
      } finally {
        send.mockRestore();
      }
    });
  },
);
