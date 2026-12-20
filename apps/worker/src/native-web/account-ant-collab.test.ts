import { provideFixtureSessionQuery } from '../../test/native-session.fixture.js';
import {
  executeNativeTool,
  loadFixtureToolRuntime,
} from '../../test/native-tool-call.fixture.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types';
import {
  DEntryDelegationToolInputSchema,
  DEntryDelegationToolName,
  employeeSkillAuthorRef,
  employeeSkillAuthorTool,
  type BuiltInDelegationEvidence,
} from '@allrice/contracts';
import { createScope } from '@deepseek-ai/dsh-scope';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import BasicCompaction from '@deepseek-ai/dsh-compaction-basic';
import TokenMeter from '@deepseek-ai/dsh-token-meter';
import LlmRuntime, {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  LlmAdapter,
  ToolCallId,
} from '@deepseek-ai/dsh-llm';
import SessionStore, {
  appendPluginRecord,
  pluginRecordOf,
} from '@deepseek-ai/dsh-session-store';
import {
  buildForkSeed,
  SessionId,
  SessionLogOffset,
  type SessionSeq,
} from '@deepseek-ai/dsh-session';
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl';
import SessionQuery from '@deepseek-ai/dsh-session-query';
import { joinContextSections } from '@deepseek-ai/dsh-system-prompt';
import { SubagentRunId } from '@deepseek-ai/dsh-subagent';
import {
  GatewayLlmAdapter,
  type GatewayModelInput,
} from '@allrice/model-gateway';
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { TeamService, TeamTaskView } from '@deepseek-ai/dsh-agent-team';
import Storage from '@deepseek-ai/dsh-storage';
import * as domainPlugin from '@deepseek-ai/dsh-storage-domain';
import { z } from 'zod';
import { z as storageZod } from 'zod-dsh';
import { describe, expect, it, vi } from 'vitest';
import { deferred } from '../../../../packages/model-gateway/src/gateway.fixture.ts';
import { employeeMemoryPersonaGuidance } from '@allrice/contracts/native-runtime';
import { apply as applyAccountPrompt } from './account-system-prompt.js';
import {
  accountDelegationRolledBack,
  createAccountGuestDelegationTool,
  createAccountGuestTurnReader,
  readAccountGuestTeamGrantReceipt,
} from './account-capabilities/guest-control.js';
import { installAccountToolFailureBudget } from './account-tool-failure-budget.js';
import { accountModelReadFailureHeader } from './account-capabilities/model-wire.js';
import {
  createGuestTurnContext,
  readAccountTurnClaimBinding,
} from './account-capabilities/turn-context.js';
import {
  accountTurnContextCommands,
  accountTurnPreparationWire,
  accountTurnProtocolHeader,
} from './account-capabilities/turn-context-wire.js';
import { installModelDisclosureHistory } from './account-capabilities/model-disclosure.js';
import {
  AccountToolLeaseUnconfirmedError,
  createAccountDelegationToolFence,
  createAccountToolLeases,
  prepareAccountTeamTools,
} from './account-capabilities/team-lease.js';
import {
  accountSubagentGrantRevoked,
  accountToolLeaseClock,
  accountToolLeaseContent,
  accountToolLeaseMs,
  type AccountTeamHistoryExclusion,
} from './account-capabilities/team-lease-wire.js';
import { teamReturnInstruction } from './account-capabilities/native-proof.js';
import {
  accountHistoryRecord,
  accountTeamResultMeta,
  isRetainedSessionReference,
} from './account-capabilities/team-history.js';
import {
  createAccountAntCollab,
  createAccountAntCollabPreferenceStore,
  isAccountAntCollabTool,
  openAccountAntCollabPreferences,
  type AntCollabPreference,
  type AntCollabStore,
} from './account-ant-collab.js';
import {
  createAccountSubagentAuthority,
  installAccountEmployeeToolGuard,
} from './account-employee-tool-guard.js';
import {
  createAccountVocationalTools,
  nativeDelegationIssuer,
  setAccountAntCollabStatus,
} from './account-guest-control.js';
import { vocationalTools } from '../person-vm/production-vocational-tools.js';
import { AsyncLocalStorage } from 'node:async_hooks';

it('isolates restored preferences, CAS and lost write acknowledgements by native root', async () => {
  const composition = createRequire(
    new URL(
      '../../../../packages/dsh-web-composition/package.json',
      import.meta.url,
    ),
  );
  const dsh = createRequire(
    composition.resolve('@deepseek-ai/dsh/package.json'),
  );
  const jsonPlugin = await import(
    pathToFileURL(dsh.resolve('@deepseek-ai/dsh-storage-json')).href
  );
  const directory = await mkdtemp(
    join(tmpdir(), 'allrice-account-team-store-'),
  );
  const ctx = new Context();
  const epoch = randomUUID();
  const rotated = randomUUID();
  try {
    await ctx.plugin(Storage);
    await ctx.plugin(jsonPlugin, { root: directory });
    await ctx.plugin(domainPlugin, { backend: 'json' });
    const sessionIds = ['a', 'sibling', 'c'];
    ctx.provide('workspaceRegistry', {
      list: () => [{ id: 'employee', sessionIds }],
    });
    ctx.provide('agents', { get: () => undefined });
    const legacy = await openAccountAntCollabPreferences(ctx, storageZod);
    await legacy
      .table('sessions')
      .put('a', { enabled: true, revision: 8, grantEpoch: epoch });
    await legacy.table('employees').put(epoch, {
      enabled: true,
      revision: 10,
      nativeWorkspaceId: 'employee',
      imported: true,
    });
    await legacy.close();

    const store = createAccountAntCollabPreferenceStore(ctx, storageZod);
    vi.spyOn(ctx.storageDomain, 'open').mockRejectedValueOnce(
      Error('startup offline'),
    );
    await expect(store.ensureAvailable()).rejects.toThrow('startup offline');
    expect(store.available()).toBe(false);
    sessionIds.push('new-root');
    await store.ensureAvailable();
    expect(store.get('a', epoch)).toEqual({ enabled: true, revision: 10 });
    expect(store.legacyRevision('a', epoch)).toBe(8);
    expect(store.get('sibling', epoch)).toEqual({
      enabled: true,
      revision: 10,
    });
    expect(store.get('foreign', epoch)).toEqual({
      enabled: false,
      revision: 0,
    });
    expect(store.get('new-root', epoch)).toEqual({
      enabled: false,
      revision: 0,
    });
    expect(store.get('a', rotated)?.enabled).toBe(false);

    const table = ctx.storageDomain.get('allrice_ant_collab')!.table('roots');
    const lostWrite = vi
      .spyOn(table, 'put')
      .mockImplementationOnce(async (key, record) => {
        const file = join(directory, 'allrice_ant_collab.json');
        const document = JSON.parse(await readFile(file, 'utf8'));
        document.tables.roots[key] = record;
        await writeFile(file, JSON.stringify(document));
        throw Error('write acknowledgement lost');
      });
    try {
      await expect(
        store.compareAndSet('a', epoch, 10, { enabled: false, revision: 11 }),
      ).rejects.toThrow('write acknowledgement lost');
    } finally {
      lostWrite.mockRestore();
    }
    expect(store.isUnconfirmed('a')).toBe(true);
    expect(store.get('a', epoch)).toBeUndefined();
    expect(store.isUnconfirmed('sibling')).toBe(false);
    vi.spyOn(ctx.storageDomain, 'open').mockRejectedValueOnce(
      Error('temporary storage fault'),
    );
    await expect(store.reconcile('a')).rejects.toThrow(
      'temporary storage fault',
    );
    await store.compareAndSet('sibling', epoch, 10, {
      enabled: true,
      revision: 11,
    });
    await store.reconcile('a');
    expect(store.get('a', epoch)).toEqual({ enabled: false, revision: 11 });
    expect(store.get('sibling', epoch)).toEqual({
      enabled: true,
      revision: 11,
    });
    await expect(
      store.compareAndSet('a', epoch, 10, { enabled: true, revision: 11 }),
    ).rejects.toThrow('ANT_COLLAB_REVISION_CHANGED');
    await store.close();
    const reopened = createAccountAntCollabPreferenceStore(ctx, storageZod);
    try {
      await reopened.ensureAvailable();
      expect(reopened.get('a', epoch)).toEqual({
        enabled: false,
        revision: 11,
      });
      expect(reopened.get('sibling', rotated)).toEqual({
        enabled: false,
        revision: 11,
      });
      expect(reopened.get('c', epoch)).toEqual({ enabled: true, revision: 10 });
      expect(reopened.get('new-root', epoch)).toEqual({
        enabled: false,
        revision: 0,
      });
    } finally {
      await reopened.close();
    }
  } finally {
    vi.restoreAllMocks();
    await ctx.fiber.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

async function loadAccountTeamLoop(ctx: Context, path: string) {
  await ctx.plugin(jsonl, { root: path, compression: 'none' }).await();
  await loadFixtureToolRuntime(ctx);
  await ctx.plugin(SessionStore).await();
  await ctx.plugin(AgentRegistry).await();
  await ctx.plugin(LlmRuntime).await();
  await ctx.plugin(AgentLoop, {}).await();
}

it('reuses a prepared disclosure index and rejects a page from a replaced JSONL revision', async () => {
  const path = await mkdtemp(join(tmpdir(), 'allrice-prepared-disclosure-'));
  const ctx = new Context();
  const id = SessionId(randomUUID());
  const active = new AbortController().signal;
  try {
    await loadAccountTeamLoop(ctx, path);
    await ctx.plugin(SessionQuery, []).await();
    const readRecord = vi.fn(pluginRecordOf) as typeof pluginRecordOf;
    const disclosure = installModelDisclosureHistory(ctx, z, {
      appendPluginRecord,
      pluginRecordOf: readRecord,
    });
    const proofs = [randomUUID(), randomUUID()] as const;
    const teamGrantEpoch = randomUUID();
    const source = { provider: 'deepseek', model: 'fixture' };
    async function appendReply(turn: number) {
      const data =
        turn === 1
          ? await ctx.sessionData.create(id)
          : await ctx.sessionData.open(id, { mode: 'write' });
      const session = ctx.sessions.prepare(data, {
        mode: turn === 1 ? 'create' : 'restore',
      });
      await data.flush();
      const leave = ctx.sessions.enter(session);
      try {
        ctx.sessions.announce(session);
        session.append('turn/start', { turn });
        const start = session.append('step/start', { turn, step: 1 });
        disclosure.record(
          id,
          { teamGrantEpoch, teamHistorySubjects: [proofs[turn - 1]] },
          'assistant',
          { id: randomUUID(), cursor: start.seq },
        );
        const reply = session.append(
          'assistant/message',
          {
            turn,
            step: 1,
            message: createAssistantMessage({
              source,
              content: [{ type: 'text', text: 'authorized reply ' + turn }],
            }),
            stream: [],
          },
          { surfaceOp: 'append' },
        );
        const page = {
          cursor: reply.seq,
          hasMore: reply.seq > 0,
          records: [{ type: 'event', event: reply }],
        };
        session.append('step/end', { turn, step: 1 });
        session.append('turn/end', { turn, reason: { kind: 'completed' } });
        const liveHistory = await disclosure.read(id, page, active);
        expect(JSON.stringify(liveHistory)).toContain(proofs[turn - 1]);
        const liveCalls = vi.mocked(readRecord).mock.calls.length;
        expect(await disclosure.read(id, page, active)).toEqual(liveHistory);
        expect(readRecord).toHaveBeenCalledTimes(liveCalls);
        expect(await ctx.sessions.flush(session)).toBe(true);
        return reply.seq;
      } finally {
        leave();
        await data.close();
      }
    }
    const first = await appendReply(1);
    expect(ctx.sessions.get(id)).toBeUndefined();
    async function nativePage(seq: number) {
      using cut = await ctx.sessionQuery.observeSession(id, {
        projectionMode: 'none',
      });
      expect(cut.source).toBe('prepared');
      return {
        cursor: cut.cursor,
        hasMore: seq > 0,
        records: [{ type: 'event', event: cut.events[seq] }] as const,
      };
    }
    const readPage = (page: Awaited<ReturnType<typeof nativePage>>) =>
      disclosure.read(id, page, active);
    const firstPage = await nativePage(first);
    const original = await readPage(firstPage);
    expect(JSON.stringify(original)).toContain(proofs[0]);
    expect(readRecord).toHaveBeenCalled();
    const calls = vi.mocked(readRecord).mock.calls.length;
    expect(await readPage(await nativePage(first))).toEqual(original);
    expect(readRecord).toHaveBeenCalledTimes(calls);

    const second = await appendReply(2);
    expect(JSON.stringify(await readPage(await nativePage(second)))).toContain(
      proofs[1],
    );
    const oldPage = await nativePage(first);
    expect(await readPage(oldPage)).toEqual(original);
    const callsAfterAppend = vi.mocked(readRecord).mock.calls.length;
    expect(callsAfterAppend).toBeGreaterThan(calls);

    // Replace only the proof outside this page, keeping its body and cursor
    // byte-for-byte equal. Rename changes the persistence revision atomically.
    const stored = await ctx.sessionPersistence.stat(id);
    const location = stored?.location;
    if (location?.kind !== 'jsonl') throw Error('Missing native Session log');
    const replacementProof = randomUUID();
    const log = await readFile(location.path, 'utf8');
    expect(log).toContain(proofs[0]);
    const replacement = location.path + '.replacement';
    await writeFile(replacement, log.replace(proofs[0], replacementProof));
    await rename(replacement, location.path);
    expect((await ctx.sessionPersistence.stat(id))?.revision).not.toBe(
      stored?.revision,
    );
    const currentPage = await nativePage(first);
    expect(currentPage).toEqual(oldPage);
    expect(currentPage.records[0].event).not.toBe(oldPage.records[0].event);
    await expect(readPage(oldPage)).rejects.toThrow(
      'Native Session history source changed during disclosure',
    );
    expect(readRecord).toHaveBeenCalledTimes(callsAfterAppend);
    const current = JSON.stringify(await readPage(currentPage));
    expect(current).toContain(replacementProof);
    expect(current).not.toContain(proofs[0]);
  } finally {
    await ctx.fiber.dispose();
    await rm(path, { recursive: true, force: true });
  }
});

it('uses the same disclosure cut before and after the Session becomes cold', async () => {
  const path = await mkdtemp(join(tmpdir(), 'allrice-page-disclosure-cut-'));
  const ctx = new Context();
  const id = SessionId(randomUUID());
  const active = new AbortController().signal;
  try {
    await loadAccountTeamLoop(ctx, path);
    await ctx.plugin(SessionQuery, []).await();
    const readRecord = vi.fn(pluginRecordOf) as typeof pluginRecordOf;
    const disclosure = installModelDisclosureHistory(ctx, z, {
      appendPluginRecord,
      pluginRecordOf: readRecord,
    });
    const data = await ctx.sessionData.create(id);
    const session = ctx.sessions.prepare(data, { mode: 'create' });
    const leave = ctx.sessions.enter(session);
    const teamEpoch = randomUUID();
    const teamSubject = randomUUID();
    const relay = createUserMessage({
      source: {
        kind: 'agent-message',
        form: 'relay',
        senderSessionId: SessionId(randomUUID()),
      },
      content: [{ type: 'text', text: 'Protected relay' }],
    });
    const page = (
      cursor: number,
      event: Awaited<ReturnType<typeof session.readEvents>>[number],
    ) => ({
      cursor,
      hasMore: event.seq > 0,
      records: [{ type: 'event', event }],
    });
    let original: Awaited<ReturnType<typeof disclosure.read>>;
    let firstSeq: number;
    try {
      await data.flush();
      ctx.sessions.announce(session);
      const queued = session.append('agent/inbox/spliced', {
        target: 'next-turn',
        start: 0,
        removedCount: 0,
        inserted: [relay],
      });
      firstSeq = queued.seq;
      appendPluginRecord(session, accountHistoryRecord, {
        phase: 'relay',
        anchor: queued.seq,
        messageId: relay.id,
        claims: { teamEpoch, teamSubjects: [teamSubject] },
        modelDisclosure: null,
      });
      original = await disclosure.read(id, page(queued.seq, queued), active);
      expect(original?.proofs).toMatchObject([{ unconfirmed: true }]);
      expect(
        (await disclosure.read(id, page(session.seq - 1, queued), active))
          ?.proofs,
      ).toMatchObject([
        { teamGrantEpoch: teamEpoch, teamHistorySubjects: [teamSubject] },
      ]);
      expect(await ctx.sessions.flush(session)).toBe(true);
    } finally {
      leave();
      await data.close();
    }
    expect(ctx.sessions.get(id)).toBeUndefined();
    using cut = await ctx.sessionQuery.observeSession(id, {
      projectionMode: 'none',
    });
    expect(cut.source).toBe('prepared');
    const current = cut.events[firstSeq];
    if (!current) throw Error('Missing persisted relay');
    expect(
      (await disclosure.read(id, page(cut.cursor, current), active))?.proofs,
    ).toMatchObject([
      { teamGrantEpoch: teamEpoch, teamHistorySubjects: [teamSubject] },
    ]);
    expect(await disclosure.read(id, page(firstSeq, current), active)).toEqual(
      original,
    );
    const calls = vi.mocked(readRecord).mock.calls.length;
    expect(await disclosure.read(id, page(firstSeq, current), active)).toEqual(
      original,
    );
    expect(readRecord).toHaveBeenCalledTimes(calls);
  } finally {
    await ctx.fiber.dispose();
    await rm(path, { recursive: true, force: true });
  }
});

it.each([
  { fault: 'repeated rollback', successAt: 0, unknown: false, steps: 12 },
  {
    fault: 'one success between rollback streaks',
    successAt: 12,
    unknown: false,
    steps: 24,
  },
  { fault: 'unknown outcome', successAt: 0, unknown: true, steps: 1 },
])(
  'enforces the native Team failure budget for $fault',
  async ({ successAt, unknown, steps }) => {
    const path = await mkdtemp(join(tmpdir(), 'allrice-delegate-failure-'));
    const ctx = new Context();
    const lifetime = new AbortController();
    const id = SessionId(randomUUID());
    const epoch = randomUUID();
    const rpcId = randomUUID() as SessionRequestId;
    const human = createUserMessage({
      source: { kind: 'user', rpcId },
      content: [{ type: 'text', text: 'Delegate this briefing' }],
    });
    let modelRequests = 0;
    let delegationRequests = 0;
    try {
      await loadAccountTeamLoop(ctx, path);
      provideFixtureSessionQuery(ctx);
      const budget = installAccountToolFailureBudget(ctx);
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: unknown, init?: RequestInit) => {
          const { command } = JSON.parse(String(init?.body));
          if (command === 'read-session')
            return Response.json({
              binding: { nativeSessionId: id, parentNativeSessionId: null },
              peerEmployeeIds: [],
            });
          expect(command).toBe('delegate');
          delegationRequests++;
          if (unknown) return new Response(null, { status: 502 });
          if (delegationRequests === successAt)
            return Response.json({
              delegationId: randomUUID(),
              state: 'queued',
            });
          return new Response(null, {
            status: 503,
            headers: { 'x-allrice-account-retry': accountDelegationRolledBack },
          });
        }),
      );
      const tool = createAccountGuestDelegationTool(
        ctx,
        {
          host: {
            personId: randomUUID(),
            organizationId: randomUUID(),
            vmId: randomUUID(),
            instanceId: randomUUID(),
            leaseEpoch: 1,
            generation: randomUUID(),
          },
          reverseOrigin: 'http://fixture.invalid',
          secret: 'fixture',
          egressCapability: 'fixture',
        },
        lifetime.signal,
        z,
        {
          readOrigin: (root) =>
            root === id
              ? {
                  signal: lifetime.signal,
                  rootSessionId: id,
                  requestId: rpcId,
                  messageId: human.id,
                  cursor: 0,
                }
              : null,
          assertAgent(agent, binding) {
            expect(agent.id).toBe(binding.nativeSessionId);
          },
        },
      )(epoch, 1);
      ctx.tools.register(tool);
      const args = JSON.stringify({
        operation: 'delegate',
        employeeInstanceId: randomUUID(),
        instructions: 'Prepare a short briefing',
      });
      class RepeatingDelegate extends LlmAdapter {
        override async resolveModel(provider: string, model: string) {
          return { provider, id: model, name: model };
        }
        override async *stream(request: Parameters<LlmAdapter['stream']>[0]) {
          expect(++modelRequests).toBeLessThanOrEqual(steps);
          const agent = ctx.agents.get(id)!;
          const outbound = budget.projectRequest(agent, request, [epoch]);
          if (modelRequests > 1)
            expect(outbound.messages.some(({ role }) => role === 'tool')).toBe(
              true,
            );
          const call = ToolCallId(randomUUID());
          yield {
            type: 'block-start' as const,
            index: 0,
            blockType: 'tool-call' as const,
          };
          yield {
            type: 'tool-call-delta' as const,
            index: 0,
            id: call,
            name: tool.name,
            argumentsDelta: args,
          };
          yield {
            type: 'block-end' as const,
            index: 0,
            block: {
              type: 'tool-call' as const,
              id: call,
              name: tool.name,
              arguments: args,
            },
          };
          yield {
            type: 'finish' as const,
            reason: { kind: 'tool-calls' as const },
          };
        }
      }
      ctx.llm.registerAdapter(['fixture'], new RepeatingDelegate());
      const owner = await ctx.agents.create({
        sessionId: id,
        agentOptions: { provider: 'fixture', model: 'model' },
      });
      try {
        owner.agent.send(human, 'next-turn', true);
        await owner.agent.whenIdle();
        const events = owner.agent.session.snapshotEvents();
        expect(modelRequests).toBe(steps);
        expect(delegationRequests).toBe(unknown ? 2 : steps);
        expect(events.filter(({ type }) => type === 'step/end')).toHaveLength(
          steps,
        );
        expect(
          events.flatMap((event) =>
            event.type === 'tool/result' ? [event.data.message.isError] : [],
          ),
        ).toEqual(
          Array.from(
            { length: steps },
            (_, index) => !unknown && index + 1 !== successAt,
          ),
        );
        expect(events.at(-1)).toMatchObject({
          type: 'turn/end',
          data: {
            reason: {
              kind: 'aborted',
              reason: {
                reason: unknown
                  ? 'TOOL_OUTCOME_UNKNOWN'
                  : 'ACCOUNT_STEP_NO_PROGRESS',
              },
            },
          },
        });
      } finally {
        await owner.dispose();
      }
    } finally {
      vi.unstubAllGlobals();
      lifetime.abort();
      await ctx.fiber.dispose();
      await rm(path, { recursive: true, force: true });
    }
  },
);

function fixture(admittedTurns?: true) {
  const { ctx, control } = teamFixture(admittedTurns);
  return control(ctx);
}

function teamFixture(admittedTurns?: true) {
  const ctx = new Context();
  const a = { id: 'lead-a', session: { header: {} } } as Agent;
  const b = { id: 'lead-b', session: { header: {} } } as Agent;
  const sibling = { id: 'lead-a-sibling', session: { header: {} } } as Agent;
  const live = new Set([a, b, sibling]);
  const views: TeamService[] = [];
  const scopes: Context[] = [];
  const findAgent = (id: SessionId) =>
    [...live].find((agent) => agent.id === id);
  const rootOf = vi.fn((agent: Agent) => {
    if (findAgent(agent.id) !== agent) throw Error('Unowned fixture agent');
    return agent;
  });
  ctx.provide('agents', { get: findAgent, list: () => [...live] });
  ctx.provide('subagents', { rootOf });
  const byAgent = new Map<Agent, object>();
  ctx.provide('tools', {
    get: (name: string, agent: Agent) =>
      name === 'team_task_create' ? byAgent.get(agent) : undefined,
  });
  const finish = vi.fn(async () => {});
  const assertExecution = vi.fn(
    async (_agent: Agent, _lead: Agent, signal: AbortSignal) => ({
      signal,
      finish,
    }),
  );
  const task: TeamTaskView = {
    id: randomUUID() as TeamTaskView['id'],
    revision: 1,
    subject: 'Fixture task',
    description: 'Fixture detail',
    status: 'pending',
    blockedBy: [],
    writeScopes: [],
    ready: true,
    writeScopeWarnings: [],
  };
  const createTask = vi.fn<TeamService['createTask']>(async () => task);
  const updateTask = vi.fn<TeamService['updateTask']>(async () => task);
  const waitForAbort: TeamService['updateTask'] = async (
    _agent,
    _request,
    signal,
  ) => {
    if (!signal) throw Error('Missing scoped Team signal');
    signal.throwIfAborted();
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), {
        once: true,
      });
    });
  };
  ctx.provide('agentTeams', {
    isEnabled: (agent: Agent) => live.has(agent),
    async setEnabled() {},
    createTask,
    updateTask,
    listTasks: () => [task],
  });
  function control(owner: Context) {
    const records = new Map<
      string,
      NonNullable<ReturnType<AntCollabStore['get']>>
    >();
    const compareAndSet = vi.fn(
      async (
        rootId: string,
        epoch: string,
        expected: number,
        value: AntCollabPreference,
      ) => {
        const key = JSON.stringify([rootId, epoch]);
        if ((records.get(key)?.revision ?? 0) !== expected) throw Error('CAS');
        records.set(key, value);
      },
    );
    const reconcile = vi.fn<(rootId: string, epoch: string) => Promise<void>>(
      async () => {},
    );
    const ensureAvailable = vi.fn(async () => {});
    const generation = new AbortController();
    const epoch = randomUUID();
    const otherEpoch = randomUUID();
    const readGrant = vi.fn<
      (id: string, signal: AbortSignal) => Promise<string | null>
    >(async (id) => (id === b.id ? otherEpoch : epoch));
    const teamAvailable = vi.fn(() => true);
    const service = createAccountAntCollab(
      owner,
      {
        inject: ['agentTeams'],
        apply(scope: Context) {
          views.push(scope.agentTeams);
          scopes.push(scope);
          const registered = new Map<Agent, object>();
          for (const agent of live) {
            if (!scope.agentTeams.isEnabled(agent)) continue;
            const definition = {};
            registered.set(agent, definition);
            byAgent.set(agent, definition);
          }
          return () => {
            for (const [agent, definition] of registered) {
              if (byAgent.get(agent) === definition) byAgent.delete(agent);
            }
          };
        },
      },
      {
        get: (root, epoch) => records.get(JSON.stringify([root, epoch])),
        hasEnabled: (root, except) =>
          [...records].some(([key, value]) => {
            const [id, epoch] = JSON.parse(key);
            return id === root && epoch !== except && value.enabled;
          }),
        available: () => true,
        ensureAvailable,
        isUnconfirmed: () => false,
        compareAndSet,
        reconcile,
      },
      {
        assertExecution,
        readGrant,
        signal: generation.signal,
        admittedTurns,
        teamAvailable,
      },
    );
    const signals = {
      create: new AbortController().signal,
      update: new AbortController().signal,
    };
    return {
      a,
      b,
      sibling,
      assertExecution,
      readGrant,
      teamAvailable,
      epoch,
      otherEpoch,
      finish,
      byAgent,
      compareAndSet,
      reconcile,
      ensureAvailable,
      records,
      generation,
      service,
      createTask,
      updateTask,
      rootOf,
      task,
      waitForAbort,
      create: { subject: task.subject, description: task.description },
      update: {
        taskId: task.id,
        expectedRevision: task.revision,
        action: 'edit' as const,
        subject: 'New subject',
      },
      views,
      scopes,
      signals,
      live,
    };
  }
  return { ctx, control };
}

describe('scoped native Ant Collaboration composition', () => {
  it('keeps required Host services intact while independent team mounts are removed', async () => {
    const { ctx, control } = teamFixture();
    const originalTeams = ctx.agentTeams;
    let owner!: Context;
    await ctx.plugin({
      inject: ['agentTeams', 'agents', 'tools'],
      apply(scope) {
        owner = scope;
      },
    });
    const f = control(owner);
    try {
      await f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch);
      await f.service.set(f.b.id, { enabled: true, revision: 0 }, f.otherEpoch);
      expect(f.views).toHaveLength(2);
      expect(f.views[0]!.isEnabled(f.b)).toBe(false);
      expect(f.views[1]!.isEnabled(f.a)).toBe(false);
      const toolsA = f.scopes[0]!.fiber;
      const toolsB = f.scopes[1]!.fiber;
      const providerA = toolsA.parent.fiber;
      const providerB = toolsB.parent.fiber;

      await f.service.set(f.a.id, { enabled: false, revision: 1 }, f.epoch);
      expect(owner.agentTeams.isEnabled(f.a)).toBe(true);
      expect(owner.tools.get).toBeTypeOf('function');
      expect(toolsA.uid).toBeNull();
      expect(providerA.uid).toBeNull();
      expect(toolsB.uid).not.toBeNull();
      expect(providerB.uid).not.toBeNull();
      expect(f.byAgent.has(f.a)).toBe(false);
      expect(f.service.definition(f.b, 'team_task_create')).toBeDefined();

      await f.service.set(
        f.b.id,
        { enabled: false, revision: 1 },
        f.otherEpoch,
      );
      expect(owner.agentTeams.listTasks(f.b)).toEqual(
        originalTeams.listTasks(f.b),
      );
      await f.service.set(f.a.id, { enabled: true, revision: 2 }, f.epoch);
      expect(f.service.definition(f.a, 'team_task_create')).toBeDefined();
    } finally {
      await f.service.close();
      await ctx.fiber.dispose();
    }
  });

  it('withdraws tools from the old root and starts disabled in the new grant', async () => {
    const f = fixture();
    try {
      await f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch);
      const restored = await f.service.liveDefinitions(
        f.a,
        f.generation.signal,
      );
      expect(restored?.has('team_task_create')).toBe(true);

      // A pending native task edit joins as soon as the model-side permission check
      // sees withdrawal. A missing grant must not affect another employee.
      await f.service.set(f.b.id, { enabled: true, revision: 0 }, f.otherEpoch);
      f.updateTask.mockImplementationOnce(f.waitForAbort);
      const wait = f.views[0]!.updateTask(f.a, f.update, f.generation.signal);
      const outcome = expect(wait).rejects.toMatchObject({
        name: 'AbortError',
      });
      f.readGrant.mockImplementation(async (id) =>
        id === f.a.id ? null : f.otherEpoch,
      );
      await expect(
        f.service.liveDefinitions(f.a, f.generation.signal),
      ).resolves.toBeUndefined();
      expect(f.service.definition(f.a, 'team_task_create')).toBeUndefined();
      expect(f.service.definition(f.b, 'team_task_create')).toBeDefined();
      await outcome;

      const fresh = randomUUID();
      f.readGrant.mockResolvedValue(fresh);
      await f.service.restore(f.a.id);
      expect(f.service.read(f.a.id, fresh, true)).toEqual({
        enabled: false,
        revision: 0,
      });
      await expect(
        f.service.set(f.a.id, { enabled: true, revision: 1 }, f.epoch),
      ).rejects.toThrow();
      expect(f.service.definition(f.a, 'team_task_create')).toBeUndefined();
      await f.service.set(f.a.id, { enabled: true, revision: 0 }, fresh);
      expect(f.service.read(f.a.id)).toEqual({ enabled: true, revision: 1 });
    } finally {
      await f.service.close();
    }
  });

  it('leaves the normal prompt usable after a manual enable during cold-restore recovery', async () => {
    const f = fixture();
    try {
      f.records.set(JSON.stringify([f.a.id, f.epoch]), {
        enabled: true,
        revision: 1,
      });
      expect(f.service.read(f.a.id, f.epoch)).toEqual({
        enabled: false,
        revision: 1,
      });
      expect(f.service.read(f.a.id, f.epoch, true)).toEqual({
        enabled: true,
        revision: 1,
      });
      expect(f.service.read(f.a.id, randomUUID(), true)).toEqual({
        enabled: false,
        revision: 0,
      });
      f.readGrant.mockRejectedValueOnce(Error('Authority unavailable'));
      await f.service.restore(f.a.id);
      await f.service.set(f.a.id, { enabled: true, revision: 1 }, f.epoch);
      f.readGrant.mockRejectedValue(Error('Authority unavailable'));
      await expect(
        f.service.restoreAfterReadFailure(f.a, f.generation.signal),
      ).resolves.toBe(false);
      await expect(
        f.service.liveDefinitions(f.a, f.generation.signal),
      ).resolves.toBeUndefined();
    } finally {
      await f.service.close();
    }
  });

  it('defaults off, delegates only the exact enabled root and restores ordinary composition on close', async () => {
    const f = fixture();
    try {
      expect(f.service.read(f.a.id)).toEqual({ enabled: false, revision: 0 });
      expect(f.views).toHaveLength(0);
      await expect(
        f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch),
      ).resolves.toEqual({ enabled: true, revision: 1 });
      const [scope] = f.views;
      expect(scope!.isEnabled(f.a)).toBe(true);
      expect(scope!.isEnabled(f.b)).toBe(false);
      expect(() =>
        scope!.createTask(f.b, f.create, f.signals.create),
      ).toThrow();
      await expect(
        f.service.executeTool(
          f.b,
          'team_task_create',
          f.signals.create,
          async () => {},
        ),
      ).rejects.toThrow();
      expect(f.assertExecution).not.toHaveBeenCalled();
      await f.service.executeTool(
        f.a,
        'team_task_create',
        f.signals.create,
        async () => {},
      );
      await expect(
        scope!.createTask(f.a, f.create, f.signals.create),
      ).resolves.toEqual(f.task);
      expect(f.assertExecution).toHaveBeenCalledWith(
        f.a,
        f.a,
        expect.any(AbortSignal),
        'team_task_create',
        f.epoch,
      );
      await expect(
        f.service.set(f.a.id, { enabled: false, revision: 1 }, f.epoch),
      ).resolves.toEqual({ enabled: false, revision: 2 });
      expect(() =>
        scope!.updateTask(f.a, f.update, f.signals.update),
      ).toThrow();
      expect(f.updateTask).not.toHaveBeenCalled();
      expect(f.service.read(f.b.id)).toEqual({ enabled: false, revision: 0 });
    } finally {
      await f.service.close();
    }
  });

  it('uses a separate CAS revision per root and fences only the affected legacy mount', async () => {
    const f = fixture();
    try {
      await f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch);
      expect(f.service.read(f.sibling.id, f.epoch, true)).toEqual({
        enabled: false,
        revision: 0,
      });
      await f.service.set(
        f.sibling.id,
        { enabled: true, revision: 0 },
        f.epoch,
      );
      const first = f.service.mountSignal(f.a)!;
      const second = f.service.mountSignal(f.sibling)!;
      await expect(
        f.service.set(f.sibling.id, { enabled: false, revision: 0 }, f.epoch),
      ).rejects.toThrow();
      await f.service.set(
        f.sibling.id,
        { enabled: false, revision: 1 },
        f.epoch,
      );
      expect(first.aborted).toBe(false);
      expect(second.aborted).toBe(true);
      expect(f.service.read(f.a.id, f.epoch, true)).toEqual({
        enabled: true,
        revision: 1,
      });
      const renewed = randomUUID();
      f.readGrant.mockResolvedValue(renewed);
      await f.service.restore(f.a.id);
      expect(first.aborted).toBe(true);
      expect(f.service.mountGrant(f.a)).toBeUndefined();
      await f.service.set(f.a.id, { enabled: true, revision: 0 }, renewed);
      expect(f.service.mountGrant(f.a)?.epoch).toBe(renewed);
    } finally {
      await f.service.close();
    }
  });

  it('keeps an admitted Team turn and sibling grant through OFF, including lost acknowledgement', async () => {
    const f = fixture(true);
    try {
      await f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch);
      await f.service.restore(f.a.id);
      await f.service.restore(f.sibling.id);
      const root = f.service.mountSignal(f.a)!;
      const sibling = f.service.mountSignal(f.sibling)!;
      f.service.setTurnIntent(f.a, {
        enabled: true,
        rootSessionId: f.a.id,
        grantEpoch: f.epoch,
        preferenceRevision: 1,
      });
      f.compareAndSet.mockRejectedValueOnce(Error('lost acknowledgement'));
      await expect(
        f.service.set(f.a.id, { enabled: false, revision: 1 }, f.epoch),
      ).rejects.toThrow();
      expect(f.service.permitsTurnTools(f.a, f.epoch)).toBe(true);
      f.teamAvailable.mockReturnValueOnce(false);
      expect(f.service.permitsTurnTools(f.a, f.epoch)).toBe(false);
      expect(root.aborted).toBe(false);
      expect(sibling.aborted).toBe(false);
      f.reconcile.mockImplementationOnce(async () => {
        f.records.set(JSON.stringify([f.a.id, f.epoch]), {
          enabled: false,
          revision: 2,
        });
      });
      expect(
        await f.service.readReturnPreference(
          f.a.id,
          f.epoch,
          f.generation.signal,
        ),
      ).toEqual({ enabled: false, revision: 2 });
      expect(f.service.permitsTurnTools(f.a, f.epoch)).toBe(true);
      f.service.setTurnIntent(f.a, {
        enabled: false,
        rootSessionId: f.a.id,
        grantEpoch: f.epoch,
        preferenceRevision: 2,
      });
      expect(f.service.permitsTurnTools(f.a, f.epoch)).toBe(false);
      expect(root.aborted).toBe(false);
      f.readGrant.mockResolvedValue(null);
      await f.service.restore(f.a.id);
      await f.service.restore(f.sibling.id);
      expect(root.aborted && sibling.aborted).toBe(true);
    } finally {
      await f.service.close();
    }
  });

  it('uses the exact live root grant before accepting the Guest preference command', async () => {
    const f = fixture();
    const state = { enabled: true, revision: 0 };
    const set = (id: string) =>
      setAccountAntCollabStatus(
        { id, grantEpoch: f.epoch, state },
        f.generation.signal,
        f.service,
        z,
      );
    try {
      await expect(set(f.b.id)).rejects.toThrow('ANT_COLLAB_UNAVAILABLE');
      expect(f.readGrant).toHaveBeenLastCalledWith(
        f.b.id,
        expect.any(AbortSignal),
        undefined,
      );
      f.readGrant.mockResolvedValueOnce(null);
      await expect(set(f.a.id)).rejects.toThrow('ANT_COLLAB_UNAVAILABLE');
      expect(f.compareAndSet).not.toHaveBeenCalled();
      await expect(set(f.a.id)).resolves.toEqual({
        enabled: true,
        revision: 1,
      });
      expect(f.compareAndSet).toHaveBeenCalledOnce();
      expect(f.service.definition(f.a, 'team_task_create')).toBeDefined();
    } finally {
      await f.service.close();
    }
  });

  it('rejects a stale revision, a cloned Agent and a stale Agent or generation before native dispatch', async () => {
    const f = fixture();
    try {
      await f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch);
      const [scope] = f.views;
      await expect(
        f.service.set(f.a.id, { enabled: false, revision: 0 }, f.epoch),
      ).rejects.toThrow();
      expect(() =>
        scope!.createTask({ ...f.a } as Agent, f.create, f.signals.create),
      ).toThrow();
      f.byAgent.set(f.a, {});
      await expect(
        f.service.executeTool(
          f.a,
          'team_task_create',
          f.signals.create,
          async () => {},
        ),
      ).rejects.toThrow();
      f.live.delete(f.a);
      expect(() =>
        scope!.updateTask(f.a, f.update, f.signals.update),
      ).toThrow();
      f.live.add(f.a);
      f.generation.abort();
      expect(() =>
        scope!.updateTask(f.a, f.update, f.signals.update),
      ).toThrow();
      expect(f.createTask).not.toHaveBeenCalled();
      expect(f.updateTask).not.toHaveBeenCalled();
    } finally {
      await f.service.close();
    }
  });

  it('joins protected Team output before committing a Guest preference change', async () => {
    const f = fixture();
    try {
      await f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch);
      const pin = f.service.pinWritePreference(f.a.id, f.epoch, 1, false);
      if (!pin) throw Error('Missing current preference pin');
      const joined = f.service.set(
        f.a.id,
        { enabled: false, revision: 1 },
        f.epoch,
      );
      try {
        await vi.waitFor(() =>
          expect(
            f.service.checkReadyReturnPreference(
              f.a.id,
              f.epoch,
              f.generation.signal,
            ),
          ).toBeNull(),
        );
        expect(f.compareAndSet).toHaveBeenCalledOnce();
        expect(
          f.service.pinWritePreference(f.a.id, f.epoch, 1, false),
        ).toBeNull();
      } finally {
        pin();
      }
      await expect(joined).resolves.toEqual({ enabled: false, revision: 2 });
      expect(f.service.pinWritePreference(f.a.id, f.epoch, 1, false)).toBe(
        false,
      );
    } finally {
      await f.service.close();
    }
  });

  it('does not mount a second tool scope on concurrent enables, and joins a native write on disable', async () => {
    const f = fixture();
    try {
      const results = await Promise.allSettled([
        f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch),
        f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch),
      ]);
      expect(results.map(({ status }) => status)).toEqual([
        'fulfilled',
        'rejected',
      ]);
      expect(f.views).toHaveLength(1);
      let resolve!: (value: TeamTaskView) => void;
      f.updateTask.mockImplementationOnce(
        () =>
          new Promise((settle) => {
            resolve = settle;
          }),
      );
      const inFlight = f.views[0]!.updateTask(f.a, f.update, f.signals.update);
      await vi.waitFor(() => expect(f.updateTask).toHaveBeenCalledTimes(1));
      const off = f.service.set(
        f.a.id,
        { enabled: false, revision: 1 },
        f.epoch,
      );
      const joined = vi.fn();
      void off.then(joined);
      await vi.waitFor(() =>
        expect(f.service.read(f.a.id).enabled).toBe(false),
      );
      expect(joined).not.toHaveBeenCalled();
      expect(() =>
        f.views[0]!.updateTask(f.a, f.update, f.signals.update),
      ).toThrow();
      resolve(f.task);
      await inFlight;
      await expect(off).resolves.toEqual({ enabled: false, revision: 2 });
    } finally {
      await f.service.close();
    }
  });
  it('reads native membership once to obtain the authoritatively mounted tool definitions', async () => {
    const f = fixture();
    try {
      expect(f.service.definitions(f.a)).toBeUndefined();
      expect(f.rootOf).not.toHaveBeenCalled();
      await f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch);
      f.rootOf.mockClear();
      expect(f.service.definitions(f.a)?.get('team_task_create')).toBe(
        f.byAgent.get(f.a),
      );
      expect(f.rootOf).toHaveBeenCalledExactlyOnceWith(f.a);
      f.rootOf.mockClear();
      expect(f.service.definitions(f.b)).toBeUndefined();
      expect(f.rootOf).toHaveBeenCalledExactlyOnceWith(f.b);
      f.live.delete(f.a);
      expect(f.service.definitions(f.a)).toBeUndefined();
    } finally {
      await f.service.close();
    }
  });
  it('cancels the native Team task edit before joining a disabled scope', async () => {
    const f = fixture();
    try {
      await f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch);
      f.updateTask.mockImplementationOnce(f.waitForAbort);
      const wait = f.views[0]!.updateTask(f.a, f.update, f.signals.update);
      const outcome = expect(wait).rejects.toMatchObject({
        name: 'AbortError',
      });
      await expect(
        f.service.set(f.a.id, { enabled: false, revision: 1 }, f.epoch),
      ).resolves.toEqual({ enabled: false, revision: 2 });
      await outcome;
    } finally {
      await f.service.close();
    }
  });
  it('fences a lost disable acknowledgement until durable readback of the native preference', async () => {
    const f = fixture();
    try {
      await f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch);
      f.compareAndSet.mockRejectedValueOnce(Error('commit was not confirmed'));
      await expect(
        f.service.set(f.a.id, { enabled: false, revision: 1 }, f.epoch),
      ).rejects.toThrow();
      expect(() => f.service.read(f.a.id, f.epoch, true)).toThrow();
      expect(f.service.definition(f.a, 'team_task_create')).toBeUndefined();
      f.records.set(JSON.stringify([f.b.id, f.otherEpoch]), {
        enabled: true,
        revision: 1,
      });
      f.ensureAvailable.mockRejectedValueOnce(Error('shared storage offline'));
      await expect(
        f.service.restoreAfterReadFailure(f.b, f.generation.signal),
      ).resolves.toBe(true);
      expect(f.service.definition(f.b, 'team_task_create')).toBeDefined();
      await expect(
        f.service.executeTool(
          f.a,
          'team_task_create',
          f.signals.create,
          async () => {},
        ),
      ).rejects.toThrow();
      f.reconcile.mockImplementationOnce(async (id, epoch) => {
        f.records.set(JSON.stringify([id, epoch]), {
          enabled: false,
          revision: 2,
        });
      });
      await f.service.restore(f.a.id);
      expect(f.service.read(f.a.id, f.epoch, true)).toEqual({
        enabled: false,
        revision: 2,
      });
      expect(f.service.definition(f.a, 'team_task_create')).toBeUndefined();
    } finally {
      await f.service.close();
    }
  });

  it('refuses a stored receipt until a disconnected write finishes committing', async () => {
    const f = fixture();
    const started = deferred();
    const release = deferred();
    const caller = new AbortController();
    f.compareAndSet.mockImplementationOnce(async (root, epoch, _, value) => {
      started.resolve();
      await release.promise;
      f.records.set(JSON.stringify([root, epoch]), value);
    });
    const write = expect(
      f.service.set(
        f.a.id,
        { enabled: true, revision: 0 },
        f.epoch,
        caller.signal,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    const receipt = () =>
      f.service.readReturnPreference(f.a.id, f.epoch, f.generation.signal);
    try {
      await started.promise;
      caller.abort();
      expect(
        f.service.checkReadyReturnPreference(
          f.a.id,
          f.epoch,
          f.generation.signal,
        ),
      ).toBeNull();
      await expect(receipt()).rejects.toThrow('ANT_COLLAB_UNAVAILABLE');
      expect(f.records.get(JSON.stringify([f.a.id, f.epoch]))).toBeUndefined();
      release.resolve();
      await write;
      await expect(receipt()).resolves.toEqual({ enabled: true, revision: 1 });
      await expect(
        f.service.set(f.a.id, { enabled: false, revision: 1 }, f.epoch),
      ).resolves.toEqual({ enabled: false, revision: 2 });
      expect(
        f.service.checkReadyReturnPreference(
          f.a.id,
          f.epoch,
          f.generation.signal,
        ),
      ).toEqual({ enabled: false, revision: 2 });
    } finally {
      release.resolve();
      await write.catch(() => {});
      await f.service.close();
    }
  });

  it('holds disable until the admitted tool and its original write receipt are joined', async () => {
    const f = fixture();
    try {
      await f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch);
      let release!: () => void;
      f.finish.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      const invoked = vi.fn(async () => {});
      const tool = f.service.executeTool(
        f.a,
        'team_task_create',
        f.signals.create,
        invoked,
      );
      await vi.waitFor(() => expect(f.finish).toHaveBeenCalledOnce());
      const completed = vi.fn();
      const off = f.service
        .set(f.a.id, { enabled: false, revision: 1 }, f.epoch)
        .then(completed);
      await vi.waitFor(() =>
        expect(f.service.read(f.a.id).enabled).toBe(false),
      );
      expect(completed).not.toHaveBeenCalled();
      expect(invoked).toHaveBeenCalledOnce();
      release();
      await tool;
      await off;
      expect(completed).toHaveBeenCalledOnce();
    } finally {
      await f.service.close();
    }
  });
});

it('revokes Team from a continuing rc.4 agent loop at the actual model request boundary', async () => {
  const composition = createRequire(
    new URL(
      '../../../../packages/dsh-web-composition/package.json',
      import.meta.url,
    ),
  );
  const web = createRequire(
    composition.resolve('@deepseek-ai/dsh-web-app/package.json'),
  );
  const teamTools = await import(
    pathToFileURL(web.resolve('@deepseek-ai/dsh-tool-agent-team')).href
  );
  const ctx = new Context();
  const path = await mkdtemp(join(tmpdir(), 'allrice-account-team-loop-'));
  const lifetime = new AbortController();
  try {
    await loadAccountTeamLoop(ctx, path);
    provideFixtureSessionQuery(ctx);
    const memberId = SessionId(randomUUID());
    const listTasks = vi.fn(() => []);
    ctx.provide('subagents', { rootOf: (agent: Agent) => agent });
    ctx.provide('agentTeams', {
      listTasks,
      isEnabled: (agent: Agent) => agent.id === memberId,
      async setEnabled() {},
    });
    const records = new Map<string, ReturnType<AntCollabStore['get']>>();
    const epoch = randomUUID();
    let grant: string | null = epoch;
    let failRead = false;
    const team = createAccountAntCollab(
      ctx,
      teamTools,
      {
        get: (_root, id) => records.get(id),
        hasEnabled: (_root, except) =>
          [...records].some(
            ([epoch, value]) => epoch !== except && value?.enabled,
          ),
        available: () => true,
        async ensureAvailable() {},
        isUnconfirmed: () => false,
        async reconcile() {},
        async compareAndSet(_root, id, revision, state) {
          expect(records.get(id)?.revision ?? 0).toBe(revision);
          records.set(id, state);
        },
      },
      {
        signal: lifetime.signal,
        async readGrant() {
          if (failRead) {
            failRead = false;
            throw Error('Authority unavailable');
          }
          return grant;
        },
        assertExecution: async (_member, _lead, signal) => ({
          signal,
          async finish() {},
        }),
      },
    );
    const teamPolicy = 'Agent Teams is available in this session';
    const teamToolNames = [
      'team_task_create',
      'team_task_get',
      'team_task_list',
      'team_task_update',
    ];
    const offeredTeamTools = (request?: GatewayModelInput) =>
      request?.tools
        ?.map(({ name }) => name)
        .filter(isAccountAntCollabTool)
        .sort() ?? [];
    const employeeInstanceId = randomUUID();
    const binding = {
      organizationId: randomUUID(),
      personId: randomUUID(),
      vmId: randomUUID(),
      threadId: randomUUID(),
      workspaceId: randomUUID(),
      employeeInstanceId,
      nativeWorkspaceId: randomUUID(),
      nativeSessionId: memberId,
      parentNativeSessionId: null,
      cwd: '/work/employees/' + employeeInstanceId,
      preset: {
        employeeRevision: 1,
        employeeVersionId: randomUUID(),
        agentPreset: 'fixture-preset',
      },
    };
    const readCurrent = vi.fn(async () => ({
      binding,
      revoked: lifetime.signal,
    }));
    let goalRound = false;
    const goalTool = 'get_goal';
    const ordinary = new Map<string, ToolDefinition>();
    const prepareTeamModelRequest = installAccountEmployeeToolGuard(ctx, {
      admitted: () => ordinary,
      goalDefinition: (agent, name) =>
        goalRound && name === goalTool
          ? ctx.tools.get(goalTool, agent)
          : undefined,
      delegationDepthOf: () => 0,
      antCollab: team,
      joinContextSections,
      readCurrent,
      current: new AsyncLocalStorage(),
      lifetime: lifetime.signal,
    });
    if (!prepareTeamModelRequest) throw Error('Missing Team model projection');
    let startReference!: () => void;
    const referenceStarted = new Promise<void>((resolve) => {
      startReference = resolve;
    });
    let releaseReference!: () => void;
    const heldReference = new Promise<void>((resolve) => {
      releaseReference = resolve;
    });
    let holdReference = false;
    let onModelDispatch: (() => Promise<void>) | undefined;
    let teamCompaction = false;
    const epochs: (string | undefined)[] = [];
    const calls: GatewayModelInput[] = [];
    const fetchLoopback = globalThis.fetch;
    let turnOrigin: string | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        if (turnOrigin && String(_url).startsWith(turnOrigin + '/'))
          return fetchLoopback(_url, init);
        calls.push(JSON.parse(init.body));
        const onDispatch = onModelDispatch;
        onModelDispatch = undefined;
        await onDispatch?.();
        const blocks = [
          { type: 'block-start', index: 0, blockType: 'text' },
          { type: 'text-delta', index: 0, text: '本轮完成。' },
          {
            type: 'block-end',
            index: 0,
            block: { type: 'text', text: '本轮完成。' },
          },
          { type: 'finish', reason: { kind: 'stop' } },
        ];
        return new Response(
          blocks.map((item) => JSON.stringify(item)).join('\n') + '\n',
        );
      }),
    );
    const adapter = new GatewayLlmAdapter(
      'http://fixture.invalid/v1/stream',
      'test',
      {
        provider: 'fixture',
        model: 'model',
        modelInfo: {
          provider: 'fixture',
          id: 'model',
          name: 'Fixture',
          toolUpdate: 'in-history',
          systemPromptUpdate: 'in-history',
        },
        prepareTeamModelRequest: (request) =>
          prepareTeamModelRequest(request, async () => teamCompaction),
        async resolveCallReference(wanted) {
          epochs.push(wanted.teamGrantEpoch);
          if (holdReference) {
            startReference();
            await heldReference;
          }
          return 'a'.repeat(43);
        },
      },
    );
    ctx.llm.registerAdapter(['fixture'], adapter);
    const handle = await ctx.agents.create({
      sessionId: memberId,
      agentOptions: { provider: 'fixture', model: 'model' },
      setup(agentCtx) {
        agentCtx.systemPrompt.context({
          name: 'fixture:context',
          order: 0,
          text: '这段普通上下文需要继续提供给模型。',
        });
      },
    });
    const { agent } = handle;
    function send(text: string) {
      agent.send(
        createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: 'user' },
        }),
        'next-turn',
        true,
      );
      return agent.whenIdle();
    }
    try {
      records.set(epoch, { enabled: true, revision: 1 });
      failRead = true;
      await team.restore(memberId);
      expect(team.read(memberId).enabled).toBe(false);
      await send('请团队帮我整理调研材料。');
      expect(calls).toHaveLength(1);
      expect(offeredTeamTools(calls[0])).toEqual(teamToolNames);
      expect(epochs).toEqual([epoch]);
      expect(JSON.stringify(calls[0]?.messages)).toContain(teamPolicy);
      const prior = agent.session.requestHeader()!;
      const oldTools = [...prior.tools!];
      expect(oldTools.map(({ name }) => name).sort()).toEqual(teamToolNames);
      async function compact() {
        for await (const chunk of ctx.llm.stream({
          ...prior.config,
          messages: [...agent.session.deriveMessages()],
          tools: oldTools,
          toolHistory: agent.session.toolHistory(),
          sessionId: memberId,
          signal: lifetime.signal,
          purpose: 'compaction',
        })) {
          if (chunk.type === 'finish') expect(chunk.reason.kind).toBe('stop');
        }
        const summary = calls.pop()!;
        expect(summary.purpose).toBe('compaction');
        expect(summary.tools).toEqual([]);
        expect(JSON.stringify(summary.messages)).not.toContain(teamPolicy);
        return epochs.pop();
      }
      const renewed = randomUUID();
      grant = renewed;
      failRead = true;
      await team.restore(memberId);
      expect(team.read(memberId, renewed)).toEqual({
        enabled: false,
        revision: 0,
      });
      // A plain summary can still run while the revoked mount is resident.
      expect(await compact()).toBeUndefined();
      grant = epoch;
      teamCompaction = true;
      expect(await compact()).toBe(epoch);

      failRead = true;
      await send('继续说明材料的来源。');
      expect(calls).toHaveLength(2);
      expect(
        calls[1]?.tools?.filter(({ name }) => isAccountAntCollabTool(name)) ??
          [],
      ).toEqual([]);
      expect(JSON.stringify(calls[1]?.messages)).not.toContain(teamPolicy);
      await send('再核对一次。');
      expect(offeredTeamTools(calls[2])).toEqual(teamToolNames);

      const oldStep = new AbortController().signal;
      await ctx.systemPrompt.assemble({ scope: agent, agent, signal: oldStep });
      holdReference = true;
      const pending = send('请继续同样的工作。');
      await referenceStarted;
      await team.set(memberId, { enabled: false, revision: 1 }, epoch);
      await team.set(memberId, { enabled: true, revision: 2 }, epoch);
      releaseReference();
      await pending;
      expect(calls).toHaveLength(3);
      holdReference = false;

      const list = (signal: AbortSignal) =>
        executeNativeTool(ctx.tools, {
          agent,
          signal,
          name: 'team_task_list',
          callId: ToolCallId(randomUUID()),
          arguments: {},
        });
      await expect(list(oldStep)).resolves.toMatchObject({ isError: true });
      expect(readCurrent).not.toHaveBeenCalled();
      const freshStep = new AbortController().signal;
      await ctx.systemPrompt.assemble({
        scope: agent,
        agent,
        signal: freshStep,
      });
      await expect(list(freshStep)).resolves.not.toMatchObject({
        isError: true,
      });
      expect(listTasks).toHaveBeenCalledExactlyOnceWith(agent);
      expect(readCurrent).toHaveBeenCalledTimes(2);

      grant = null;
      await send('现在只总结已经收到的材料。');
      expect(calls).toHaveLength(4);
      const last = calls[3]!;
      expect(epochs.at(-1)).toBeUndefined();
      expect(
        last.tools?.filter(({ name }) => isAccountAntCollabTool(name)) ?? [],
      ).toEqual([]);
      expect(JSON.stringify(last.toolHistory)).not.toMatch(/team_task_/u);
      expect(JSON.stringify(last.messages)).not.toContain(teamPolicy);
      expect(JSON.stringify(last.messages)).not.toContain(
        'Agent Teams is available',
      );
      expect(JSON.stringify(last.messages)).not.toMatch(/team_task_/u);
      expect(JSON.stringify(last.messages)).toContain(
        '请团队帮我整理调研材料。',
      );
      expect(JSON.stringify(last.messages)).toContain(
        '这段普通上下文需要继续提供给模型。',
      );
      expect(JSON.stringify(agent.session.deriveMessages())).toContain(
        teamPolicy,
      );

      grant = epoch;
      await team.restore(memberId);
      expect(team.read(memberId, epoch).enabled).toBe(true);
      const removeGoal = ctx.tools.register(
        defineTool({
          name: goalTool,
          description: 'Read the current Goal.',
          parameters: {},
          output: {
            schema: { type: 'string' },
            render: (_args, text) => [{ type: 'text', text }],
          },
          execute: async () => 'active goal',
        }),
      );
      try {
        goalRound = true;
        onModelDispatch = async () => {
          const { revision } = team.read(memberId, epoch);
          await team.set(memberId, { enabled: false, revision }, epoch);
        };
        await send('继续当前目标。');
        expect(team.read(memberId, epoch).enabled).toBe(false);
        expect(agent.session.deriveMessages().at(-1)).toMatchObject({
          role: 'assistant',
          content: [{ type: 'text', text: '本轮完成。' }],
        });
        expect(epochs.at(-1)).toBeUndefined();
        const goal = calls.at(-1)!;
        expect(goal.tools?.map(({ name }) => name)).toEqual([goalTool]);
        expect(JSON.stringify(goal.messages)).not.toContain(teamPolicy);
        expect(JSON.stringify(goal.messages)).not.toContain(
          'Agent Teams is available',
        );
        await expect(list(new AbortController().signal)).resolves.toMatchObject(
          { isError: true },
        );
      } finally {
        goalRound = false;
        removeGoal();
      }
      const { revision } = team.read(memberId, epoch);
      await team.set(memberId, { enabled: true, revision }, epoch);
      const webSearch = defineTool({
        name: 'web_search',
        description: 'Search public sources.',
        parameters: {},
        output: {
          schema: { type: 'string' },
          render: (_args, text) => [{ type: 'text', text }],
        },
        execute: async () => 'fixture sources',
      });
      const removeSearch = ctx.tools.register(webSearch);
      ordinary.set(webSearch.name, webSearch);
      try {
        await send('请团队继续整理已经核对过的资料。');
        expect(epochs.at(-1)).toBe(epoch);
        const tools = calls.at(-1)?.tools ?? [];
        expect(offeredTeamTools(calls.at(-1))).toEqual(teamToolNames);
        expect(tools.find(({ name }) => name === 'web_search')).toBeDefined();

        grant = null;
        await send('请独立查证公开来源。');
        expect(epochs.at(-1)).toBeUndefined();
        const afterRevocation = calls.at(-1)?.tools ?? [];
        expect(
          afterRevocation.filter(({ name }) => isAccountAntCollabTool(name)),
        ).toEqual([]);
        expect(
          afterRevocation.find(({ name }) => name === 'web_search'),
        ).toBeDefined();
        expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(
          teamPolicy,
        );
      } finally {
        ordinary.delete(webSearch.name);
        removeSearch();
      }
      const rejectedSteer = createUserMessage({
        content: [{ type: 'text', text: '入队后被拒收的第二步输入。' }],
        source: { kind: 'user' },
      });
      const disposePreStep = ctx.on(
        'agent/pre-step',
        async ({ agent: target, step, signal }, next) => {
          if (target === agent && step === 2)
            await readAccountTurnClaimBinding(
              Response.json({ code: 'STALE_BINDING' }, { status: 403 }),
              signal,
              z,
            );
          return next();
        },
        { global: true, prepend: true },
      );
      try {
        const before = calls.length;
        onModelDispatch = async () => {
          agent.steer(rejectedSteer);
          expect(
            agent.inbox.nextStep.some(({ id }) => id === rejectedSteer.id),
          ).toBe(true);
        };
        await send('第一步已交付。');
        expect(calls).toHaveLength(before + 1);
        expect(
          agent.inbox.nextTurn.some(({ id }) => id === rejectedSteer.id),
        ).toBe(false);
        expect(JSON.stringify(agent.session.deriveMessages())).toContain(
          '第一步已交付。',
        );
      } finally {
        disposePreStep();
      }
      await send('另发一次新请求。');
      expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(
        '入队后被拒收的第二步输入。',
      );

      const commands = z.discriminatedUnion(
        'command',
        accountTurnContextCommands(z),
      );
      const host = {
        personId: binding.personId,
        organizationId: binding.organizationId,
        vmId: binding.vmId,
        generation: randomUUID(),
        instanceId: randomUUID(),
        leaseEpoch: 1,
      };
      const reads: { command: string; denied: boolean }[] = [];
      let refusePreparation: 403 | 503 | undefined;
      let refuseClaim = false;
      const claimReads: string[] = [];
      const reverse = createServer(async (request, response) => {
        try {
          const chunks: Buffer[] = [];
          for await (const part of request) chunks.push(Buffer.from(part));
          const body = commands.parse(
            JSON.parse(Buffer.concat(chunks).toString()),
          );
          expect(body.generation).toBe(host.generation);
          expect(request.url).toBe('/v1/account-control');
          if (body.command === 'read-turn-dispatch') {
            expect(body.args).toMatchObject({ id: memberId, model: false });
            expect(body.args.claim).toBeDefined();
            claimReads.push(body.args.claim!.requestId);
            response.writeHead(refuseClaim ? 503 : 200, {
              'content-type': 'application/json',
            });
            response.end(
              refuseClaim
                ? '{}'
                : JSON.stringify({
                    sessionBinding: { binding, peerEmployeeIds: [] },
                    modelRoute: null,
                  }),
            );
            return;
          }
          expect(body.args).toMatchObject({ id: memberId, model: true });
          expect(body.command).toBe('read-turn-prep');
          reads.push({
            command: body.command,
            denied: refusePreparation !== undefined,
          });
          response.setHeader(accountTurnProtocolHeader, '1');
          if (refusePreparation) {
            response.writeHead(refusePreparation, {
              [accountModelReadFailureHeader]: 'denied',
            });
            response.end();
          } else {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(
              JSON.stringify({
                sessionBinding: { binding, peerEmployeeIds: [] },
                modelRoute: null,
                brandMediaGrant: null,
              }),
            );
          }
        } catch {
          response.writeHead(500).end();
        }
      });
      await once(reverse.listen(0, '127.0.0.1'), 'listening');
      const address = reverse.address();
      if (!address || typeof address === 'string') throw Error('Missing port');
      turnOrigin = 'http://127.0.0.1:' + address.port;
      const reader = createAccountGuestTurnReader(
        {
          host,
          reverseOrigin: turnOrigin,
          secret: 'fixture',
          egressCapability: 'fixture',
          modelSelection: true,
        },
        z,
      );
      const context = createGuestTurnContext({
        lifetime: lifetime.signal,
        modelSelection: true,
        eligible: (target) => target === agent,
        assertBinding(target, current) {
          expect(target).toBe(agent);
          expect(current).toEqual(binding);
        },
        readPrep: (id, signal, model, picker) =>
          reader.readPrep(id, signal, false, model, picker),
        readDispatch: reader.readDispatch,
        async readLegacyBinding() {
          throw Error('Unexpected legacy read');
        },
        async readClaimBinding({ requestId, scopeId, sessionId }, signal) {
          const response = await fetch(turnOrigin + '/v1/account-control', {
            method: 'POST',
            signal,
            body: JSON.stringify({
              generation: host.generation,
              command: 'read-turn-dispatch',
              args: {
                id: sessionId,
                model: false,
                picker: true,
                claim: { requestId, scopeId },
              },
            }),
          });
          return readAccountTurnClaimBinding(response, signal, z);
        },
      });
      const stopPrep = ctx.on(
        'system-prompt/assemble',
        (_assembly, source, next) => context.withPrep(source, next),
        { global: true, prepend: true },
      );
      const stopInsert = ctx.on(
        'agent/inbox/inserted',
        ({ agent, message }) => context.inserted(agent, message),
        { global: true },
      );
      const stopClaim = ctx.on(
        'agent/inbox/claimed',
        ({ agent, message, turn }) => context.claim(agent, message, turn),
        { global: true },
      );
      try {
        const rejected = createUserMessage({
          content: [{ type: 'text', text: '准备阶段被拒的第二步。' }],
          source: { kind: 'user' },
        });
        const before = calls.length;
        onModelDispatch = async () => {
          agent.steer(rejected);
          expect(
            agent.inbox.nextStep.some(({ id }) => id === rejected.id),
          ).toBe(true);
          refusePreparation = 403;
        };
        await send('首步已进入模型。');
        expect(reads).toEqual([
          { command: 'read-turn-prep', denied: false },
          { command: 'read-turn-prep', denied: true },
        ]);
        expect(calls).toHaveLength(before + 1);
        expect(agent.inbox.nextTurn.some(({ id }) => id === rejected.id)).toBe(
          false,
        );
        refusePreparation = undefined;
        await send('准备拒收后的新请求。');
        expect(calls).toHaveLength(before + 2);
        expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(
          '准备阶段被拒的第二步。',
        );

        refusePreparation = 503;
        await send('准备服务暂不可用时的输入。');
        expect(calls).toHaveLength(before + 2);
        expect(agent.inbox.nextTurn).toEqual([]);
        refusePreparation = undefined;
        await send('准备服务恢复后的新输入。');
        expect(calls).toHaveLength(before + 3);
        expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(
          '准备服务暂不可用时的输入。',
        );

        const requestId = randomUUID() as SessionRequestId;
        const scopeId = randomUUID();
        const managed = accountTurnPreparationWire(z).candidate.parse({
          locator: { sessionId: memberId, requestId, scopeId },
          preparation: {
            sessionBinding: { binding, peerEmployeeIds: [] },
            modelRoute: null,
            brandMediaGrant: null,
          },
          authority: {
            carrier: {
              version: 2,
              host,
              jobId: 'fixture',
              worker: randomUUID(),
              adapterId: 'a'.repeat(64),
              carrier: randomUUID(),
              offer: 'a'.repeat(43),
            },
            taskId: randomUUID(),
            loginSessionId: randomUUID(),
            employeeRevision: binding.preset.employeeRevision,
            employeeVersionId: binding.preset.employeeVersionId,
            route: null,
          },
        });
        const managedInput = createUserMessage({
          content: [{ type: 'text', text: '受管首步复核失败的输入。' }],
          source: {
            kind: 'user',
            rpcId: requestId,
            principal: { kind: 'allrice-d-entry', scopeId, managedTurn: 2 },
          },
        });
        expect(context.stage(agent, managed, lifetime.signal)).toBe(true);
        refuseClaim = true;
        agent.followup(managedInput);
        await agent.whenIdle();
        expect(claimReads).toEqual([requestId]);
        expect(calls).toHaveLength(before + 3);
        expect(agent.inbox.nextTurn).toEqual([]);
        refuseClaim = false;
        await send('受管首步复核恢复后的新输入。');
        expect(calls).toHaveLength(before + 4);
        expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(
          '受管首步复核失败的输入。',
        );
      } finally {
        stopInsert();
        stopClaim();
        stopPrep();
        const closed = once(reverse, 'close');
        reverse.close();
        reverse.closeAllConnections();
        await closed;
      }
    } finally {
      releaseReference();
      await team.close();
      await handle.dispose();
    }
  } finally {
    vi.unstubAllGlobals();
    lifetime.abort();
    await ctx.fiber.dispose();
    await rm(path, { recursive: true, force: true });
  }
}, 15_000);

it('publishes native delegation and Skill authoring and revokes grants independently', () =>
  verifyNativeDelegationGrants(false));
it('uses leases for ordinary prompts and reads fresh authority for native tool dispatch', () =>
  verifyNativeDelegationGrants(true));

it('adds no Team tools, context, or model epoch for a sole employee through the native turn', () =>
  verifyNativeDelegationGrants(true, true));

async function verifyNativeDelegationGrants(leased: boolean, builtIn = false) {
  const ctx = new Context();
  const path = await mkdtemp(
    join(tmpdir(), 'allrice-account-delegation-loop-'),
  );
  const lifetime = new AbortController();
  try {
    await loadAccountTeamLoop(ctx, path);
    let omitToolResultCitations = false;
    if (leased) {
      await ctx.plugin(TokenMeter).await();
      await ctx.plugin(BasicCompaction).await();
      provideFixtureSessionQuery(ctx, (events) =>
        events.map((event) =>
          omitToolResultCitations && event.type === 'tool/result'
            ? { ...event, sourceEventSeqs: undefined }
            : event,
        ),
      );
    }
    const delegationFence = createAccountDelegationToolFence();
    ctx.on(
      'agent/inbox/claimed',
      ({ agent, message, turn }) =>
        delegationFence.claimed(agent, message, turn),
      { global: true },
    );
    let epoch = randomUUID();
    let grant: string | null = null;
    let receivingDelegation = false;
    let leaseAvailable = true;
    let loseLeaseAtReference = false;
    let referenceGrants:
      | {
          teamGrantEpoch?: string;
          teamHistorySubjects?: readonly string[];
          subagentGrantEpoch?: string;
          teamHistoryReturns?: readonly unknown[];
        }
      | undefined;
    let teamLeaseAvailable = true;
    let loseLeaseAfterTeamTool = false;
    const privateName = 'TEAM_PRIVATE_FIXTURE_NAME';
    const colleagueId = randomUUID();
    let replyText: string | undefined;
    let partialReply: string | undefined;
    let responseVersion = 0;
    let truncateNextTools = false;
    let omitPriorRoster = false;
    const records = new Map<string, ReturnType<AntCollabStore['get']>>();
    const called = vi.fn();
    const nativeCall = ToolCallId('delegate-native-list');
    type FixtureCall = { id: ToolCallId; name: string; arguments: string };
    let nextTool: FixtureCall | FixtureCall[] | undefined;
    let nativeIssuer: string | null = null;
    let toolContext: Context | undefined;
    const releaseToolContext = ctx.inject(['tools', 'agents'], (scope) => {
      toolContext = scope;
    });
    await releaseToolContext.await();
    if (!toolContext) throw Error('Missing native scope for delegation tools');
    let hasColleague = false;
    let builtInEvidence: BuiltInDelegationEvidence | undefined;
    const readTeamGrant = vi.fn(
      async (rootId: string, _signal: AbortSignal, forExecution?: true) => {
        if (rootId !== id) return null;
        return forExecution && receivingDelegation ? undefined : grant;
      },
    );
    const ant = createAccountAntCollab(
      toolContext,
      {
        createScope,
        delegationTool: (installedEpoch, revision) => ({
          name: DEntryDelegationToolName,
          description: 'List colleagues before delegating.',
          parameters: { type: 'object', additionalProperties: true },
          output: {
            schema: { type: 'object' },
            render: (_args, value) => [
              { type: 'text', text: JSON.stringify(value) },
            ],
            presentationMeta: (_args, value) =>
              accountTeamResultMeta(value, installedEpoch, [colleagueId], true),
          },
          async execute(args, { agent, callId }) {
            if (agent && callId === nativeCall)
              nativeIssuer = nativeDelegationIssuer(
                {
                  inheritedEventCount: agent.session.inheritedEventCount,
                  events: agent.session.snapshotEvents(),
                },
                callId,
              );
            called({
              installedEpoch,
              revision,
              request: DEntryDelegationToolInputSchema.parse(args),
            });
            if (loseLeaseAfterTeamTool) teamLeaseAvailable = false;
            return {
              colleagues: [
                {
                  id: colleagueId,
                  name: privateName + '-' + ++responseVersion,
                },
              ],
            };
          },
        }),
      },
      {
        get: (_root, id) => records.get(id),
        hasEnabled: (_root, except) =>
          [...records].some(
            ([epoch, value]) => epoch !== except && value?.enabled,
          ),
        available: () => true,
        async ensureAvailable() {},
        isUnconfirmed: () => false,
        async reconcile() {},
        async compareAndSet(_root, id, expected, value) {
          expect(records.get(id)?.revision ?? 0).toBe(expected);
          records.set(id, value);
        },
      },
      {
        signal: lifetime.signal,
        ...(builtIn && {
          admittedTurns: true as const,
          teamAvailable: () => hasColleague,
        }),
        readGrant: readTeamGrant,
      },
    );
    const id = SessionId(randomUUID());
    const composition = createRequire(
      new URL(
        '../../../../packages/dsh-web-composition/package.json',
        import.meta.url,
      ),
    );
    let authorAllowed = true;
    let nextVocationalRead: Promise<unknown> | undefined;
    let waitForVocationalRead:
      ((signal: AbortSignal) => Promise<never>) | undefined;
    const authored = vi.fn();
    const vocational = createAccountVocationalTools(
      toolContext,
      composition.resolve('@deepseek-ai/dsh/package.json'),
      lifetime.signal,
      async (agent, signal) => {
        if (waitForVocationalRead) return waitForVocationalRead(signal);
        const delayed = nextVocationalRead;
        nextVocationalRead = undefined;
        return (
          delayed ??
          (authorAllowed && agent.id === id ? [employeeSkillAuthorRef] : [])
        );
      },
    );
    const releaseVocational = await vocational.tools.setVocationalTools(
      vocationalTools.filter(({ ref }) => ref === employeeSkillAuthorRef),
      (definition) => ({
        ...definition,
        async execute(args, { agent, callId }) {
          authored({ args, sessionId: agent?.id, callId });
          return '{"kind":"fixture-skill-preview"}';
        },
      }),
    );
    let lastNativeRequest:
      | Parameters<typeof vocational.tools.prepareVocationalModelRequest>[0]
      | undefined;
    const employeeInstanceId = randomUUID();
    const draftBinding = {
      organizationId: randomUUID(),
      personId: randomUUID(),
      vmId: randomUUID(),
      threadId: randomUUID(),
      workspaceId: randomUUID(),
      employeeInstanceId,
      nativeWorkspaceId: randomUUID(),
      nativeSessionId: id,
      parentNativeSessionId: null,
      cwd: '/work/employees/' + employeeInstanceId,
      preset: {
        employeeRevision: 1,
        employeeVersionId: randomUUID(),
        agentPreset: 'fixture',
      },
    };
    const subagentEpoch = randomUUID();
    let subagentGrant: string | null = null;
    let subagentEpochDuringPreparation: string | null | undefined;
    let subagentRevocation: AbortController | undefined;
    let loseLeaseAtBrand = false;
    let restoreLeaseForHistory = false;
    let revokeSubagentAt: 'brand' | 'reference' | undefined;
    let forkedAgent: SessionId | undefined;
    ctx.provide('subagents', {
      rootOf(agent: Agent) {
        if (agent.id === forkedAgent) {
          const parent = ctx.agents.get(id);
          if (!parent) throw Error('Missing live fixture root');
          return parent;
        }
        return agent;
      },
      async listDescendants() {
        return [];
      },
    });
    let subagentOnlyRoot: SessionId | undefined;
    let restrictedModelRoot: SessionId | undefined;
    let scheduledModelRoot: SessionId | undefined;
    let mixedScheduledInput = false;
    let retryTransport = false;
    let receivingSettlement = false;
    let recordHistory = true;
    let excludedTeamHistory: AccountTeamHistoryExclusion | undefined;
    let failNextList = false;
    const readSubagentGrant = vi.fn(async (sessionId: string) =>
      sessionId === id ||
      sessionId === forkedAgent ||
      sessionId === subagentOnlyRoot
        ? subagentGrant
        : null,
    );
    const emptyCatalog = { running: 0, limit: 4, agents: [] };
    const includesEmptyCatalog = (request?: GatewayModelInput) =>
      request?.messages.some(
        (message) =>
          message.role === 'tool' &&
          message.content.some(
            (block) =>
              block.type === 'text' &&
              block.text === JSON.stringify(emptyCatalog),
          ),
      );
    let catalogLabel: string | undefined;
    let publishCatalog = false;
    const catalogId = SessionId(randomUUID());
    const nativeList = defineTool({
      name: 'list_agents',
      description: 'List ordinary native subagents.',
      parameters: {},
      output: {
        schema: {
          oneOf: [
            { type: 'object', additionalProperties: true },
            {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  kind: { type: 'string', required: true },
                  id: { type: 'string', required: true },
                  label: { type: 'string', required: true },
                },
              },
            },
          ],
        },
        render: (_args, value) => [
          {
            type: 'text',
            text: JSON.stringify(value),
          },
        ],
      },
      async execute(_args, exec) {
        if (failNextList) {
          failNextList = false;
          throw Error('PRIVATE_NATIVE_TOOL_ERROR');
        }
        if (!catalogLabel) return emptyCatalog;
        if (publishCatalog) {
          publishCatalog = false;
          exec.agent!.session.append('subagent/catalog', {
            version: 0,
            mode: 'continuable',
            childId: catalogId,
            childCreatedAt: Date.now(),
            label: catalogLabel,
          });
        }
        return [{ kind: 'child', id: catalogId, label: catalogLabel }];
      },
    });
    const removeNativeList = ctx.tools.register(nativeList);
    const subagentAuthority = createAccountSubagentAuthority(
      ctx,
      z,
      readSubagentGrant,
    );
    const prepareTeamModelRequest = installAccountEmployeeToolGuard(ctx, {
      admitted: () => new Map(),
      delegationDepthOf: (agent) => agent.session.header.delegationDepth ?? 0,
      antCollab: ant,
      ...(builtIn && { preparedTeamIntent: () => builtInEvidence ?? null }),
      joinContextSections,
      readToolTurn: (sessionId) =>
        sessionId === scheduledModelRoot
          ? mixedScheduledInput
            ? 'mixed'
            : 'schedule'
          : 'human',
      vocational: vocational.registration,
      ...(leased && {
        appendAccountHistory(session, record) {
          if (recordHistory)
            appendPluginRecord(session, accountHistoryRecord, record);
        },
        teamReturnHistory: delegationFence.returnHistory,
        readToolLease(agent, kind) {
          if (
            !leaseAvailable ||
            (kind === 'team' && !teamLeaseAvailable) ||
            (agent.id !== id &&
              !(kind === 'subagent' && agent.id === subagentOnlyRoot)) ||
            delegationFence.blocks(agent)
          )
            return;
          return {
            epoch: kind === 'team' ? grant : subagentGrant,
            blocked: receivingDelegation && kind === 'team',
            signal: lifetime.signal,
            ...(kind === 'subagent' && {
              revocation: subagentRevocation?.signal,
            }),
            ...(kind === 'team' && { teamHistory: excludedTeamHistory }),
          };
        },
        readReturnToolLease(agent, kind) {
          if (
            !leaseAvailable ||
            (kind === 'team' && !teamLeaseAvailable) ||
            (agent.id !== id &&
              !(kind === 'subagent' && agent.id === subagentOnlyRoot)) ||
            !delegationFence.returnHistory(agent)
          )
            return;
          return {
            epoch: kind === 'team' ? grant : subagentGrant,
            blocked: receivingDelegation && kind === 'team',
            signal: lifetime.signal,
            ...(kind === 'subagent' && {
              revocation: subagentRevocation?.signal,
            }),
            ...(kind === 'team' && { teamHistory: excludedTeamHistory }),
          };
        },
      }),
      subagents: {
        authority: subagentAuthority,
        definitions: new Map([[nativeList.name, nativeList]]),
      },
      readCurrent: async () => ({
        binding: draftBinding,
        revoked: lifetime.signal,
      }),
      current: new AsyncLocalStorage(),
      lifetime: lifetime.signal,
    });
    let partialToolIds = false;
    const calls: GatewayModelInput[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        calls.push(JSON.parse(init.body));
        if (retryTransport) {
          retryTransport = false;
          return new Response(
            JSON.stringify({
              type: 'finish',
              reason: {
                kind: 'error',
                failure: { code: 'TRANSPORT', message: 'retry' },
              },
            }) + '\n',
          );
        }
        if (nextTool) {
          const tools = Array.isArray(nextTool) ? nextTool : [nextTool];
          nextTool = undefined;
          const truncated = truncateNextTools;
          truncateNextTools = false;
          return new Response(
            [
              ...(truncated
                ? [
                    {
                      type: 'block-end',
                      index: 0,
                      block: { type: 'text', text: 'PRESERVED_TRUNCATED_TEXT' },
                    },
                  ]
                : []),
              ...tools.flatMap((call, i) => {
                const index = i + Number(truncated);
                return [
                  { type: 'block-start', index, blockType: 'tool-call' },
                  {
                    type: 'tool-call-delta',
                    index,
                    id: partialToolIds ? '' : call.id,
                    name: call.name,
                    argumentsDelta: call.arguments,
                  },
                  {
                    type: 'block-end',
                    index,
                    block: { type: 'tool-call', ...call },
                  },
                ];
              }),
              {
                type: 'finish',
                reason: { kind: truncated ? 'max-tokens' : 'tool-calls' },
              },
            ]
              .map((item) => JSON.stringify(item))
              .join('\n') + '\n',
          );
        }
        if (partialReply) {
          const text = partialReply;
          partialReply = undefined;
          const signal = init.signal as AbortSignal;
          return new Response(
            new ReadableStream({
              start(controller) {
                const chunks = [
                  { type: 'block-start', index: 0, blockType: 'text' },
                  { type: 'text-delta', index: 0, text },
                ];
                controller.enqueue(
                  new TextEncoder().encode(
                    chunks.map((chunk) => JSON.stringify(chunk)).join('\n') +
                      '\n',
                  ),
                );
                signal.addEventListener(
                  'abort',
                  () => controller.error(signal.reason),
                  {
                    once: true,
                  },
                );
              },
            }),
          );
        }
        const text = replyText ?? 'done';
        replyText = undefined;
        return new Response(
          [
            { type: 'block-start', index: 0, blockType: 'text' },
            { type: 'text-delta', index: 0, text },
            {
              type: 'block-end',
              index: 0,
              block: { type: 'text', text },
            },
            { type: 'finish', reason: { kind: 'stop' } },
          ]
            .map((item) => JSON.stringify(item))
            .join('\n') + '\n',
        );
      }),
    );
    ctx.llm.registerAdapter(
      ['fixture'],
      new GatewayLlmAdapter('http://fixture.invalid/v1/stream', 'test', {
        provider: 'fixture',
        model: 'model',
        modelInfo: {
          provider: 'fixture',
          id: 'model',
          name: 'Fixture',
          toolUpdate: 'in-history',
        },
        async prepareTeamModelRequest(request) {
          lastNativeRequest = request;
          if (restoreLeaseForHistory) {
            leaseAvailable = true;
            restoreLeaseForHistory = false;
          }
          if (subagentEpochDuringPreparation !== undefined) {
            subagentGrant = subagentEpochDuringPreparation;
            subagentEpochDuringPreparation = undefined;
          }
          const projected =
            await vocational.tools.prepareVocationalModelRequest(request, true);
          const prepared = await prepareTeamModelRequest?.(
            projected,
            undefined,
            {
              tools: request.sessionId !== scheduledModelRoot,
              ...((receivingSettlement ||
                request.sessionId === forkedAgent) && {
                epoch: subagentEpoch,
              }),
            },
          );
          return prepared ?? { request: projected };
        },
        async prepareAccountModelHistory(request) {
          if (loseLeaseAtBrand || revokeSubagentAt === 'brand') {
            leaseAvailable = false;
            if (revokeSubagentAt === 'brand')
              subagentRevocation?.abort(Error(accountSubagentGrantRevoked));
          }
          if (restrictedModelRoot === request.sessionId) {
            const input = request.messages.findLast(
              (message) =>
                message.role === 'user' && message.source?.kind === 'user',
            );
            return {
              request: {
                ...request,
                messages: input ? [input] : [],
                tools: [],
                toolHistory: undefined,
              },
            };
          }
          if (!omitPriorRoster) return { request };
          // Model the downstream removal of a BrandMedia-derived history
          // segment, including the Team roster returned during that turn.
          let omitting = false;
          const messages = request.messages.filter((message) => {
            if (message.role === 'user' && message.source?.kind === 'user')
              omitting = false;
            if (
              message.role === 'assistant' &&
              message.content.some(
                (block) =>
                  block.type === 'tool-call' && block.id === nativeCall,
              )
            )
              omitting = true;
            return !omitting;
          });
          return { request: { ...request, messages } };
        },
        resolveCallReference: async (selection) => {
          referenceGrants = selection;
          if (revokeSubagentAt === 'reference') {
            subagentRevocation?.abort(Error(accountSubagentGrantRevoked));
            leaseAvailable = false;
          }
          if (loseLeaseAtReference) {
            loseLeaseAtReference = false;
            leaseAvailable = false;
          }
          return 'a'.repeat(43);
        },
      }),
    );
    let owner = await ctx.agents.create({
      sessionId: id,
      agentOptions: { provider: 'fixture', model: 'model' },
    });
    const colleague = await ctx.agents.create({
      sessionId: SessionId(randomUUID()),
      agentOptions: { provider: 'fixture', model: 'model' },
    });
    async function sendInput(
      ownerAgent: Agent,
      delegation?: {
        scopeId: string;
        requestId: SessionRequestId;
        text?: string;
      },
      text = '继续处理资料。',
    ) {
      ownerAgent.send(
        createUserMessage({
          content: [{ type: 'text', text: delegation?.text ?? text }],
          source: delegation
            ? {
                kind: 'user',
                rpcId: delegation.requestId,
                principal: {
                  kind: 'allrice-d-entry',
                  scopeId: delegation.scopeId,
                },
              }
            : { kind: 'user' },
        }),
        'next-turn',
        true,
      );
      await ownerAgent.whenIdle();
    }
    async function send(
      ownerAgent: Agent,
      expected: string[],
      delegation?: Parameters<typeof sendInput>[1],
      text?: string,
    ) {
      const prior = calls.length;
      const withSubagent =
        ownerAgent.id === id &&
        subagentGrant &&
        (!leased || leaseAvailable) &&
        !delegation;
      await sendInput(ownerAgent, delegation, text);
      expect(calls.length).toBeGreaterThan(prior);
      expect(
        (calls.at(-1)?.tools ?? []).map(({ name }) => name).sort(),
        JSON.stringify(
          ownerAgent.session
            .snapshotEvents()
            .findLast(({ type }) => type === 'turn/end')?.data,
        ),
      ).toEqual(
        [...expected, ...(withSubagent ? [nativeList.name] : [])].sort(),
      );
      expect(JSON.stringify(calls.at(-1)?.toolHistory)).not.toContain(
        'spawn_teammate',
      );
    }
    try {
      if (builtIn) {
        builtInEvidence = {
          kind: 'built-in',
          taskId: randomUUID(),
          requestId: randomUUID(),
          loginSessionId: randomUUID(),
          binding: {
            ...draftBinding,
            nativeSessionId: id,
            parentNativeSessionId: null,
          },
        };
        const soleEmployee = async () => {
          await send(owner.agent, [employeeSkillAuthorTool]);
          expect(referenceGrants?.teamGrantEpoch).toBeUndefined();
          const outbound = JSON.stringify(calls.at(-1));
          expect(outbound).not.toContain('List colleagues before delegating.');
          expect(outbound).not.toContain(DEntryDelegationToolName);
          expect(readTeamGrant).not.toHaveBeenCalled();
        };
        await soleEmployee();
        hasColleague = true;
        grant = epoch;
        await ant.restoreFromLease(owner.agent, () => grant);
        await send(owner.agent, [
          DEntryDelegationToolName,
          employeeSkillAuthorTool,
        ]);
        expect(referenceGrants?.teamGrantEpoch).toBe(epoch);
        hasColleague = false;
        grant = null;
        await ant.restoreFromLease(owner.agent, () => grant);
        // Use a new root to measure a turn that does not consume Team history.
        await send(colleague.agent, []);
        expect(referenceGrants?.teamGrantEpoch).toBeUndefined();
        return;
      }
      await expect(
        ant.set(id, { enabled: true, revision: 0 }, epoch),
      ).rejects.toThrow();
      await send(owner.agent, [employeeSkillAuthorTool]);
      grant = epoch;
      await send(owner.agent, [employeeSkillAuthorTool]);
      subagentGrant = subagentEpoch;
      if (leased) {
        const waitingForVocational = deferred<string[]>();
        nextVocationalRead = waitingForVocational.promise;
        const assembling = ctx.systemPrompt.assemble({
          scope: owner.agent,
          agent: owner.agent,
          signal: lifetime.signal,
        });
        try {
          await vi.waitFor(() => expect(nextVocationalRead).toBeUndefined());
          await ant.set(id, { enabled: true, revision: 0 }, epoch);
        } finally {
          waitingForVocational.resolve([employeeSkillAuthorRef]);
        }
        expect((await assembling).tools.map(({ name }) => name)).toContain(
          DEntryDelegationToolName,
        );
      } else {
        await ant.set(id, { enabled: true, revision: 0 }, epoch);
      }
      readTeamGrant.mockClear();
      readSubagentGrant.mockClear();
      await send(owner.agent, [
        DEntryDelegationToolName,
        employeeSkillAuthorTool,
      ]);
      if (leased) {
        expect(readTeamGrant).not.toHaveBeenCalled();
        expect(readSubagentGrant).not.toHaveBeenCalled();
        scheduledModelRoot = owner.agent.id;
        const beforeSchedule = calls.length;
        try {
          for (let delivery = 1; delivery <= 2; delivery++) {
            await sendInput(owner.agent);
            expect(calls).toHaveLength(beforeSchedule + delivery);
            expect(calls.at(-1)?.tools).toEqual([]);
            expect(referenceGrants?.teamGrantEpoch).toBeUndefined();
            expect(referenceGrants?.subagentGrantEpoch).toBeUndefined();
          }
        } finally {
          scheduledModelRoot = undefined;
        }
        expect(readTeamGrant).not.toHaveBeenCalled();
        expect(readSubagentGrant).not.toHaveBeenCalled();
        scheduledModelRoot = owner.agent.id;
        mixedScheduledInput = true;
        try {
          await sendInput(owner.agent);
          expect(calls.at(-1)?.tools?.map(({ name }) => name)).toEqual([
            DEntryDelegationToolName,
          ]);
          expect(readTeamGrant).toHaveBeenCalled();
          expect(referenceGrants?.teamGrantEpoch).toBe(epoch);
        } finally {
          scheduledModelRoot = undefined;
          mixedScheduledInput = false;
          readTeamGrant.mockClear();
          readSubagentGrant.mockClear();
        }
        leaseAvailable = false;
        await send(owner.agent, [employeeSkillAuthorTool]);
        expect(readTeamGrant).not.toHaveBeenCalled();
        expect(readSubagentGrant).not.toHaveBeenCalled();
        leaseAvailable = true;
        loseLeaseAtReference = true;
        await send(owner.agent, [
          DEntryDelegationToolName,
          employeeSkillAuthorTool,
        ]);
        expect(readTeamGrant).not.toHaveBeenCalled();
        expect(readSubagentGrant).not.toHaveBeenCalled();
        expect(referenceGrants).toMatchObject({
          teamGrantEpoch: epoch,
          subagentGrantEpoch: subagentEpoch,
        });
        leaseAvailable = true;
        readTeamGrant.mockClear();
        const duplicate = ToolCallId(randomUUID());
        const duplicateCalls = [
          {
            id: duplicate,
            name: DEntryDelegationToolName,
            arguments: '{"operation":"list"}',
          },
          {
            id: duplicate,
            name: employeeSkillAuthorTool,
            arguments: '{"operation":"create","skillMd":"never dispatched"}',
          },
        ];
        nextTool = duplicateCalls;
        owner.agent.send(
          createUserMessage({
            content: [{ type: 'text', text: '请并行处理两个请求。' }],
            source: { kind: 'user' },
          }),
          'next-turn',
          true,
        );
        await owner.agent.whenIdle();
        expect(
          owner.agent.session
            .snapshotEvents()
            .findLast(({ type }) => type === 'turn/end')?.data,
        ).toMatchObject({
          reason: {
            kind: 'error',
            error: { message: 'D_ENTRY_ACCOUNT_DUPLICATE_TOOL_CALL_ID' },
          },
        });
        expect(called).not.toHaveBeenCalled();
        expect(authored).not.toHaveBeenCalled();

        truncateNextTools = true;
        nextTool = duplicateCalls;
        await send(owner.agent, [
          DEntryDelegationToolName,
          employeeSkillAuthorTool,
        ]);
        const truncated = owner.agent.session.snapshotEvents();
        expect(
          truncated.findLast(({ type }) => type === 'turn/end')?.data,
        ).toMatchObject({ reason: { kind: 'max-tokens' } });
        expect(
          truncated.findLast(({ type }) => type === 'assistant/message')?.data,
        ).toMatchObject({
          message: {
            content: [{ type: 'text', text: 'PRESERVED_TRUNCATED_TEXT' }],
          },
        });
        expect(called).not.toHaveBeenCalled();
        expect(authored).not.toHaveBeenCalled();

        partialToolIds = true;
        nextTool = [1, 2].map(() => ({
          id: ToolCallId(randomUUID()),
          name: nativeList.name,
          arguments: '{}',
        }));
        await send(owner.agent, [
          DEntryDelegationToolName,
          employeeSkillAuthorTool,
        ]);
        partialToolIds = false;
        expect(
          calls.at(-1)?.messages.filter(({ role }) => role === 'tool'),
        ).toHaveLength(2);
      }
      const human = createUserMessage({
        content: [
          {
            type: 'text',
            text:
              '先查看我有哪些同事。' +
              '我们要整理本周的资料，确认负责产品、设计和交付的人，再讨论分工。'.repeat(
                4,
              ),
          },
        ],
        source: { kind: 'user', rpcId: randomUUID() as SessionRequestId },
      });
      nextTool = {
        id: nativeCall,
        name: DEntryDelegationToolName,
        arguments: JSON.stringify({
          operation: 'list',
          employeeInstanceId: null,
        }),
      };
      owner.agent.send(human, 'next-turn', true);
      await owner.agent.whenIdle();
      expect(nativeIssuer).toBe(human.id);
      expect(called).toHaveBeenCalledOnce();
      if (leased) {
        expect(readTeamGrant).toHaveBeenCalledWith(
          id,
          expect.any(AbortSignal),
          true,
        );
        expect(JSON.stringify(calls.at(-1)?.messages)).toContain(
          privateName + '-1',
        );
        expect(referenceGrants?.teamHistorySubjects).toHaveLength(1);
        omitPriorRoster = true;
        await send(owner.agent, [
          DEntryDelegationToolName,
          employeeSkillAuthorTool,
        ]);
        omitPriorRoster = false;
        expect(referenceGrants?.teamHistorySubjects).toBeUndefined();
        expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(
          privateName,
        );
        const retelling = 'PARAPHRASED_TEAM_ROSTER';
        replyText = retelling;
        await send(owner.agent, [
          DEntryDelegationToolName,
          employeeSkillAuthorTool,
        ]);
        const events = owner.agent.session.snapshotEvents();
        const start = events.find(
          (event) =>
            event.type === 'user/message' && event.data.id === human.id,
        )?.seq;
        const end = events.findLast(
          ({ type }) => type === 'assistant/message',
        )?.seq;
        if (start === undefined || end === undefined)
          throw Error('Missing Team span');

        expect(await ctx.sessions.flush(owner.agent.session)).toBe(true);
        await owner.dispose();
        owner = await ctx.agents.resume({
          resumeSessionId: id,
          agentOptions: { provider: 'fixture', model: 'model' },
        });
        omitToolResultCitations = true;
        try {
          await send(owner.agent, [
            DEntryDelegationToolName,
            employeeSkillAuthorTool,
          ]);
        } finally {
          omitToolResultCitations = false;
        }
        expect(JSON.stringify(calls.at(-1)?.messages)).toContain(
          privateName + '-1',
        );
        expect(JSON.stringify(calls.at(-1)?.messages)).toContain(retelling);
        expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(
          'allriceAccountTeamReplay',
        );

        const delegation = {
          scopeId: randomUUID(),
          requestId: randomUUID() as SessionRequestId,
        };
        delegationFence.prepare(id, delegation.scopeId, delegation.requestId);
        readTeamGrant.mockClear();
        readSubagentGrant.mockClear();
        replyText = 'CLEAN_DELEGATED_REPLY';
        await send(owner.agent, [employeeSkillAuthorTool], delegation);
        expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(
          privateName,
        );
        expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(retelling);
        expect(referenceGrants?.teamGrantEpoch).toBeUndefined();
        expect(referenceGrants?.subagentGrantEpoch).toBeUndefined();
        expect(readTeamGrant).not.toHaveBeenCalled();
        expect(readSubagentGrant).not.toHaveBeenCalled();
        await send(owner.agent, [
          DEntryDelegationToolName,
          employeeSkillAuthorTool,
        ]);
        expect(JSON.stringify(calls.at(-1)?.messages)).toContain(
          privateName + '-1',
        );
        async function compact(
          first: SessionSeq,
          last: SessionSeq,
          summary: string,
          expectedTeamEpoch?: string,
        ) {
          const before = calls.length;
          const unhook = ctx.on(
            'agent/pre-step',
            async ({ agent, signal }, next) => {
              unhook();
              replyText = summary;
              await ctx.compaction.compactRegion(first, last, agent, signal);
              expect(referenceGrants?.teamGrantEpoch).toBe(expectedTeamEpoch);
              return next();
            },
            { global: true },
          );
          try {
            await send(owner.agent, [
              DEntryDelegationToolName,
              employeeSkillAuthorTool,
            ]);
          } finally {
            unhook();
          }
          return calls
            .slice(before)
            .find(({ purpose }) => purpose === 'compaction');
        }
        const summary = 'COMPACTED_TEAM_ROSTER';
        const compaction = await compact(start, end, summary, epoch);
        expect(JSON.stringify(compaction?.messages)).toContain(
          privateName + '-1',
        );
        expect(JSON.stringify(compaction?.messages)).toContain(retelling);
        expect(JSON.stringify(calls.at(-1)?.messages)).toContain(summary);

        const rootEvents = owner.agent.session.snapshotEvents();
        const boundary = rootEvents.findLast(
          ({ type }) => type === 'turn/end',
        )?.seq;
        if (boundary === undefined) throw Error('Missing fork boundary');
        forkedAgent = SessionId(randomUUID());
        const child = await ctx.agents.create({
          sessionId: forkedAgent,
          meta: {
            origin: 'subagent',
            parentSession: id,
            delegationDepth: 1,
            isSeeded: true,
          },
          inheritedEventCount: SessionLogOffset(boundary + 1),
          seed: buildForkSeed(rootEvents, boundary),
          agentOptions: { provider: 'fixture', model: 'model' },
        });
        const activation = {
          parentSessionId: id,
          id: forkedAgent,
          runId: SubagentRunId(randomUUID()),
          local: true,
          provider: 'fixture',
        };
        let disposed = false;
        const relayed = 'AUTHORIZED_NATIVE_RELAY';
        const settled = 'AUTHORIZED_NATIVE_SETTLEMENT';
        const initial = 'PRIVATE_NATIVE_SPAWN_INPUT';
        try {
          await subagentAuthority.execute(
            owner.agent,
            subagentEpoch,
            'subagent',
            async () => {
              const completed = send(
                child.agent,
                [nativeList.name],
                undefined,
                initial,
              );
              ctx.emit('subagent/start', activation);
              await completed;
            },
          );
          expect(JSON.stringify(calls.at(-1)?.messages)).toContain(summary);
          expect(JSON.stringify(calls.at(-1)?.messages)).toContain(initial);
          expect(referenceGrants).toMatchObject({
            teamGrantEpoch: epoch,
            subagentGrantEpoch: subagentEpoch,
          });
          const resumedActivation = {
            ...activation,
            runId: SubagentRunId(randomUUID()),
          };
          ctx.emit('subagent/end', { ...activation, stopReason: 'completed' });
          const followup = 'NATIVE_INBOX_BEFORE_COLD_START';
          await subagentAuthority.execute(
            owner.agent,
            subagentEpoch,
            'send_message',
            async () => {
              child.agent.send(
                createUserMessage({
                  content: [{ type: 'text', text: followup }],
                  source: {
                    kind: 'agent-message',
                    form: 'relay',
                    senderSessionId: owner.agent.id,
                  },
                }),
                'next-turn',
                true,
              );
              ctx.emit('subagent/start', resumedActivation);
              await child.agent.whenIdle();
            },
          );
          expect(JSON.stringify(calls.at(-1)?.messages)).toContain(followup);
          receivingSettlement = true;
          owner.agent.send(
            createUserMessage({
              content: [{ type: 'text', text: relayed }],
              source: {
                kind: 'agent-message',
                form: 'relay',
                senderSessionId: activation.id,
              },
            }),
            'next-turn',
            true,
          );
          await owner.agent.whenIdle();
          expect(JSON.stringify(calls.at(-1)?.messages)).toContain(relayed);
          receivingSettlement = false;
          teamLeaseAvailable = false;
          await send(child.agent, [nativeList.name]);
          expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(summary);
          expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(initial);
          expect(referenceGrants?.teamGrantEpoch).toBeUndefined();
          expect(referenceGrants?.subagentGrantEpoch).toBe(subagentEpoch);
          teamLeaseAvailable = true;
          await send(child.agent, [nativeList.name]);
          await child.dispose();
          disposed = true;
          receivingSettlement = true;
          owner.agent.send(
            createUserMessage({
              content: [{ type: 'text', text: settled }],
              source: {
                kind: 'subagent-settled',
                form: 'notice',
                summary: 'Native fixture settled',
                senderSessionId: activation.id,
              },
            }),
            'next-turn',
            true,
          );
          ctx.emit('subagent/end', {
            ...resumedActivation,
            stopReason: 'completed',
          });
          await owner.agent.whenIdle();
          expect(JSON.stringify(calls.at(-1)?.messages)).toContain(settled);
          receivingSettlement = false;
          teamLeaseAvailable = false;
          await send(owner.agent, [employeeSkillAuthorTool]);
          expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(relayed);
          expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(settled);
        } finally {
          receivingSettlement = false;
          teamLeaseAvailable = true;
          if (!disposed) await child.dispose();
          forkedAgent = undefined;
        }

        const report = {
          scopeId: randomUUID(),
          requestId: randomUUID() as SessionRequestId,
          text: teamReturnInstruction,
        };
        const returnOrigin = {
          runId: randomUUID(),
          preferenceRevision: ant.read(id).revision,
          memberIds: [randomUUID()],
        };
        delegationFence.prepare(id, report.scopeId, report.requestId, {
          teamEpoch: epoch,
          ...returnOrigin,
        });
        const reported = 'TEAM_RETURN_ASSISTANT_OUTPUT';
        replyText = reported;
        nextTool = {
          id: ToolCallId(randomUUID()),
          name: employeeSkillAuthorTool,
          arguments: JSON.stringify({ operation: 'create', skillMd: 'report' }),
        };
        await send(owner.agent, [employeeSkillAuthorTool], report);
        expect(referenceGrants?.teamHistoryReturns).toBeUndefined();
        expect(JSON.stringify(calls.at(-1)?.messages)).toContain(
          'fixture-skill-preview',
        );
        expect(authored).toHaveBeenCalledOnce();
        authored.mockClear();
        await send(owner.agent, [
          DEntryDelegationToolName,
          employeeSkillAuthorTool,
        ]);
        expect(JSON.stringify(calls.at(-1)?.messages)).toContain(reported);
        expect(referenceGrants?.teamHistoryReturns).toEqual([returnOrigin]);

        const label = 'PROTECTED_CATALOG_LABEL';
        function listCatalog() {
          nextTool = {
            id: ToolCallId(randomUUID()),
            name: nativeList.name,
            arguments: '{}',
          };
        }
        catalogLabel = label;
        publishCatalog = true;
        listCatalog();
        await send(owner.agent, [
          DEntryDelegationToolName,
          employeeSkillAuthorTool,
        ]);
        expect(JSON.stringify(calls.at(-1)?.messages)).toContain(label);

        subagentGrant = randomUUID();
        listCatalog();
        await send(owner.agent, [
          DEntryDelegationToolName,
          employeeSkillAuthorTool,
        ]);
        const reopenedCatalog = JSON.stringify(calls.at(-1)?.messages);
        expect(reopenedCatalog).toContain(catalogId);
        expect(reopenedCatalog).not.toContain(label);
        subagentGrant = subagentEpoch;

        teamLeaseAvailable = false;
        listCatalog();
        await send(owner.agent, [employeeSkillAuthorTool]);
        const directory = JSON.stringify(calls.at(-1)?.messages);
        expect(directory).toContain(catalogId);
        expect(directory).not.toContain(label);
        teamLeaseAvailable = true;
        catalogLabel = undefined;

        excludedTeamHistory = { subjects: [], returns: [returnOrigin.runId] };
        await send(owner.agent, [
          DEntryDelegationToolName,
          employeeSkillAuthorTool,
        ]);
        expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(reported);
        expect(JSON.stringify(calls.at(-1)?.messages)).toContain(summary);
        expect(referenceGrants?.teamHistoryReturns).toBeUndefined();
        excludedTeamHistory = {
          subjects: [],
          returns: [],
          allReturns: true,
          verifiedReturns: [returnOrigin.runId],
        };
        await send(owner.agent, [
          DEntryDelegationToolName,
          employeeSkillAuthorTool,
        ]);
        expect(JSON.stringify(calls.at(-1)?.messages)).toContain(reported);
        expect(referenceGrants?.teamHistoryReturns).toEqual([returnOrigin]);
        excludedTeamHistory = undefined;

        const disabled = await ant.set(
          id,
          { enabled: false, revision: returnOrigin.preferenceRevision },
          epoch,
        );
        await ant.set(
          id,
          { enabled: true, revision: disabled.revision },
          epoch,
        );
        await send(owner.agent, [
          DEntryDelegationToolName,
          employeeSkillAuthorTool,
        ]);
        expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(reported);
        expect(JSON.stringify(calls.at(-1)?.messages)).toContain(summary);
        expect(referenceGrants?.teamHistoryReturns).toBeUndefined();

        const missingProof = {
          scopeId: randomUUID(),
          requestId: randomBytes(32).toString('hex') as SessionRequestId,
          text: teamReturnInstruction,
        };
        delegationFence.prepare(
          id,
          missingProof.scopeId,
          missingProof.requestId,
          {
            teamEpoch: epoch,
            runId: randomUUID(),
            preferenceRevision: ant.read(id).revision,
            memberIds: returnOrigin.memberIds,
          },
        );
        recordHistory = false;
        try {
          replyText = 'TEAM_RETURN_WITHOUT_NATIVE_PROOF';
          await send(owner.agent, [employeeSkillAuthorTool], missingProof);
        } finally {
          recordHistory = true;
        }
        expect(await ctx.sessions.flush(owner.agent.session)).toBe(true);
        await owner.dispose();
        owner = await ctx.agents.resume({
          resumeSessionId: id,
          agentOptions: { provider: 'fixture', model: 'model' },
        });
        await send(owner.agent, [
          DEntryDelegationToolName,
          employeeSkillAuthorTool,
        ]);
        expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(
          'TEAM_RETURN_WITHOUT_NATIVE_PROOF',
        );

        const settledText = 'UNPROVEN_NATIVE_SETTLEMENT';
        receivingSettlement = true;
        owner.agent.send(
          createUserMessage({
            content: [{ type: 'text', text: settledText }],
            source: {
              kind: 'subagent-settled',
              form: 'notice',
              summary: 'Native fixture settled',
              senderSessionId: SessionId(randomUUID()),
            },
          }),
          'next-turn',
          true,
        );
        await owner.agent.whenIdle();
        receivingSettlement = false;
        expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(
          settledText,
        );
        expect(referenceGrants?.subagentGrantEpoch).toBe(subagentEpoch);
        subagentGrant = randomUUID();
        await send(owner.agent, [
          DEntryDelegationToolName,
          employeeSkillAuthorTool,
        ]);
        expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(
          settledText,
        );
        subagentGrant = subagentEpoch;

        epoch = randomUUID();
        grant = epoch;
        await ant.set(id, { enabled: true, revision: 0 }, epoch);
        nextTool = {
          id: nativeCall,
          name: DEntryDelegationToolName,
          arguments: JSON.stringify({ operation: 'list' }),
        };
        await send(owner.agent, [
          DEntryDelegationToolName,
          employeeSkillAuthorTool,
        ]);
        expect(JSON.stringify(calls.at(-1)?.messages)).toContain(
          privateName + '-2',
        );
        expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(
          privateName + '-1',
        );
        expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(retelling);
        expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(summary);
        expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(reported);
        expect(JSON.stringify(calls.at(-1)?.messages)).toContain(
          'CLEAN_DELEGATED_REPLY',
        );
        const mixed = owner.agent.session.snapshotEvents();
        const checkpoint = mixed.findLast(
          ({ type }) => type === 'user/message',
        )?.seq;
        const oldSummary = mixed.find(
          (event) =>
            event.type === 'user/message' &&
            event.data.source?.kind === 'compact-checkpoint',
        )?.seq;
        const beforeAuthor = mixed.find(
          (event) =>
            event.type === 'assistant/message' &&
            event.data.message.content.some(
              (block) => block.type === 'text' && block.text === reported,
            ),
        )?.seq;
        if (
          checkpoint === undefined ||
          oldSummary === undefined ||
          beforeAuthor === undefined
        )
          throw Error('Missing mixed compaction span');
        const ordinarySummary = 'CLEAN_CONSTRAINTS_AFTER_TEAM_REVOCATION';
        const mixedCall = await compact(
          oldSummary,
          beforeAuthor,
          ordinarySummary,
        );
        expect(JSON.stringify(mixedCall?.messages)).not.toContain(summary);
        expect(JSON.stringify(mixedCall?.messages)).not.toContain(reported);
        expect(JSON.stringify(calls.at(-1)?.messages)).toContain(
          ordinarySummary,
        );
        teamLeaseAvailable = false;
        const partial = 'CLEAN_INTERRUPTED_REPLY';
        partialReply = partial;
        const stopAfterText = ctx.on(
          'agent/assistant-stream',
          ({ agent, frame }) => {
            if (
              agent === owner.agent &&
              frame.type === 'chunk' &&
              frame.chunk.type === 'text-delta' &&
              frame.chunk.text === partial
            )
              agent.cancel({ kind: 'user' });
          },
          { global: true },
        );
        try {
          await send(owner.agent, [employeeSkillAuthorTool]);
        } finally {
          stopAfterText();
        }
        const interrupted = owner.agent.session
          .snapshotEvents()
          .findLast(({ type }) => type === 'assistant/message');
        expect(interrupted?.data).toMatchObject({ interrupted: true });
        await send(owner.agent, [employeeSkillAuthorTool]);
        expect(JSON.stringify(calls.at(-1)?.messages)).toContain(partial);
        teamLeaseAvailable = true;
        called.mockClear();
        loseLeaseAfterTeamTool = true;
        const revokedCall = ToolCallId(randomUUID());
        nextTool = {
          id: revokedCall,
          name: DEntryDelegationToolName,
          arguments: JSON.stringify({ operation: 'list' }),
        };
        await send(owner.agent, [employeeSkillAuthorTool]);
        expect(called).toHaveBeenCalledOnce();
        expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(
          privateName,
        );
        expect(
          calls
            .at(-1)
            ?.messages.some(
              (message) =>
                message.role === 'tool' && message.toolCallId === revokedCall,
            ),
        ).toBe(false);
        loseLeaseAfterTeamTool = false;
        teamLeaseAvailable = true;
        nextTool = {
          id: ToolCallId(randomUUID()),
          name: nativeList.name,
          arguments: '{}',
        };
        await send(owner.agent, [
          DEntryDelegationToolName,
          employeeSkillAuthorTool,
        ]);
        expect(includesEmptyCatalog(calls.at(-1))).toBe(true);
        failNextList = true;
        replyText = 'PRIVATE_NATIVE_TOOL_ERROR_EXPLANATION';
        nextTool = {
          id: ToolCallId(randomUUID()),
          name: nativeList.name,
          arguments: '{}',
        };
        await send(owner.agent, [
          DEntryDelegationToolName,
          employeeSkillAuthorTool,
        ]);
        expect(JSON.stringify(calls.at(-1)?.messages)).toContain(
          'PRIVATE_NATIVE_TOOL_ERROR',
        );
        subagentGrant = randomUUID();
        await send(owner.agent, [
          DEntryDelegationToolName,
          employeeSkillAuthorTool,
        ]);
        expect(includesEmptyCatalog(calls.at(-1))).toBe(false);
        expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(
          'PRIVATE_NATIVE_TOOL_ERROR',
        );
        subagentGrant = subagentEpoch;
      }
      called.mockClear();
      const authorCall = ToolCallId(randomUUID());
      const args = { operation: 'create', skillMd: 'fixture skill' };
      nextTool = {
        id: authorCall,
        name: employeeSkillAuthorTool,
        arguments: JSON.stringify(args),
      };
      await send(owner.agent, [
        DEntryDelegationToolName,
        employeeSkillAuthorTool,
      ]);
      expect(authored).toHaveBeenCalledExactlyOnceWith({
        args,
        sessionId: id,
        callId: authorCall,
      });
      receivingDelegation = true;
      await send(owner.agent, [employeeSkillAuthorTool]);
      expect(ant.read(id)).toEqual({ enabled: true, revision: 1 });
      receivingDelegation = false;
      await send(owner.agent, [
        DEntryDelegationToolName,
        employeeSkillAuthorTool,
      ]);
      if (!lastNativeRequest) throw Error('Missing native tool snapshot');
      expect(lastNativeRequest.tools?.map(({ name }) => name)).toEqual(
        expect.arrayContaining([DEntryDelegationToolName, nativeList.name]),
      );
      const priorCalls = calls.length;
      const stale = Object.freeze({
        ...lastNativeRequest,
        signal: new AbortController().signal,
      });
      const denied = ctx.llm.stream(stale)[Symbol.asyncIterator]();
      await expect(denied.next()).resolves.toMatchObject({
        done: false,
        value: {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: { message: 'D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE' },
          },
        },
      });
      await expect(denied.next()).resolves.toMatchObject({ done: true });
      expect(calls).toHaveLength(priorCalls);
      const retiringOwner = new AbortController();
      const retired = Error('model owner retired during vocational disclosure');
      waitForVocationalRead = (active) =>
        new Promise<never>((_, reject) =>
          active.addEventListener('abort', () => reject(active.reason), {
            once: true,
          }),
        );
      const disclosure = vocational.tools.prepareVocationalModelRequest(
        { ...lastNativeRequest, signal: lifetime.signal },
        true,
        retiringOwner.signal,
      );
      retiringOwner.abort(retired);
      await expect(disclosure).rejects.toBe(retired);
      expect(lifetime.signal.aborted).toBe(false);
      waitForVocationalRead = undefined;
      const liveVocationalRead = deferred<unknown>();
      nextVocationalRead = liveVocationalRead.promise;
      const revokedDisclosure = vocational.tools.prepareVocationalModelRequest(
        { ...lastNativeRequest, signal: lifetime.signal },
        true,
      );
      await vocational.registration.refresh(owner.agent, lifetime.signal, [
        employeeSkillAuthorRef,
      ]);
      expect(ctx.tools.get(employeeSkillAuthorTool, owner.agent)).toBeDefined();
      liveVocationalRead.resolve([]);
      await expect(revokedDisclosure).rejects.toThrow(
        'D_ENTRY_ACCOUNT_GUEST_REVOKED',
      );
      authorAllowed = false;
      if (!lastNativeRequest) throw Error('Missing native tool snapshot');
      expect(lastNativeRequest.tools?.map(({ name }) => name)).toContain(
        employeeSkillAuthorTool,
      );
      await expect(
        vocational.tools.prepareVocationalModelRequest(
          { ...lastNativeRequest, signal: lifetime.signal },
          true,
        ),
      ).rejects.toThrow('D_ENTRY_ACCOUNT_GUEST_REVOKED');
      expect(
        ctx.tools.get(employeeSkillAuthorTool, owner.agent),
      ).toBeUndefined();
      await send(colleague.agent, []);
      expect(
        ctx.tools.get(DEntryDelegationToolName, colleague.agent),
      ).toBeUndefined();
      if (leased) {
        subagentOnlyRoot = colleague.agent.id;
        for (const revoked of [null, randomUUID()]) {
          subagentGrant = subagentEpoch;
          subagentEpochDuringPreparation = revoked;
          const before = calls.length;
          await sendInput(colleague.agent);
          expect(calls).toHaveLength(before);
          expect(
            colleague.agent.session
              .snapshotEvents()
              .findLast(({ type }) => type === 'turn/end')?.data,
          ).toMatchObject({
            reason: {
              kind: 'error',
              error: {
                message: 'D_ENTRY_ACCOUNT_SUBAGENT_GRANT_REVOKED',
              },
            },
          });
        }
        subagentGrant = subagentEpoch;
        loseLeaseAtBrand = true;
        await send(colleague.agent, []);
        expect(referenceGrants?.subagentGrantEpoch).toBeUndefined();
        loseLeaseAtBrand = false;
        leaseAvailable = true;

        for (const stage of ['brand', 'reference'] as const) {
          subagentRevocation = new AbortController();
          revokeSubagentAt = stage;
          const before = calls.length;
          await sendInput(colleague.agent);
          expect(calls).toHaveLength(before);
          expect(
            colleague.agent.session
              .snapshotEvents()
              .findLast(({ type }) => type === 'turn/end')?.data,
          ).toMatchObject({
            reason: {
              kind: 'error',
              error: {
                message: accountSubagentGrantRevoked,
              },
            },
          });
          revokeSubagentAt = undefined;
          subagentRevocation = undefined;
          leaseAvailable = true;
        }

        // rc.2 reuses the step when an error asks for a retry. Only the
        // first attempt has a lease, and this root has no scoped history.
        const retryCall = ToolCallId(randomUUID());
        const stopRetry = ctx.on(
          'agent/request-error',
          async ({ agent }, next) => {
            if (agent !== colleague.agent) return next();
            leaseAvailable = false;
            return { kind: 'retry' };
          },
          { global: true },
        );
        const first = calls.length;
        retryTransport = true;
        nextTool = { id: retryCall, name: nativeList.name, arguments: '{}' };
        try {
          await sendInput(colleague.agent);
          expect(calls[first]?.tools?.map(({ name }) => name)).toContain(
            nativeList.name,
          );
          expect(calls[first + 1]?.tools ?? []).toEqual([]);
          expect(
            colleague.agent.session
              .snapshotEvents()
              .findLast(({ type }) => type === 'tool/result')?.data,
          ).toMatchObject({
            message: { toolCallId: retryCall, isError: true },
          });
        } finally {
          stopRetry();
          leaseAvailable = true;
        }
        await send(colleague.agent, [nativeList.name]);
        expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(retryCall);
        nextTool = {
          id: ToolCallId(randomUUID()),
          name: nativeList.name,
          arguments: '{}',
        };
        await send(colleague.agent, [nativeList.name]);
        expect(includesEmptyCatalog(calls.at(-1))).toBe(true);
        for (const revoked of [false, true]) {
          leaseAvailable = false;
          restoreLeaseForHistory = true;
          subagentRevocation = new AbortController();
          loseLeaseAtBrand = !revoked;
          revokeSubagentAt = revoked ? 'brand' : undefined;
          const before = calls.length;
          await sendInput(colleague.agent);
          if (revoked) {
            expect(calls).toHaveLength(before);
            expect(
              colleague.agent.session
                .snapshotEvents()
                .findLast(({ type }) => type === 'turn/end')?.data,
            ).toMatchObject({
              reason: {
                kind: 'error',
                error: {
                  message: accountSubagentGrantRevoked,
                },
              },
            });
          } else {
            expect(calls).toHaveLength(before + 1);
            expect(includesEmptyCatalog(calls.at(-1))).toBe(false);
          }
        }
        leaseAvailable = true;
        loseLeaseAtBrand = false;
        revokeSubagentAt = undefined;
        subagentRevocation = undefined;
        subagentOnlyRoot = undefined;

        // The BrandMedia AI projection can produce an empty tool list even
        // when the immutable native header contains both capabilities.
        restrictedModelRoot = owner.agent.id;
        const restrictedCalls = [
          {
            id: ToolCallId(randomUUID()),
            name: nativeList.name,
            arguments: '{}',
          },
          {
            id: ToolCallId(randomUUID()),
            name: DEntryDelegationToolName,
            arguments: '{"operation":"list"}',
          },
        ];
        const projected = calls.length;
        nextTool = restrictedCalls;
        await sendInput(owner.agent);
        expect(referenceGrants?.teamGrantEpoch).toBeUndefined();
        expect(referenceGrants?.subagentGrantEpoch).toBeUndefined();
        restrictedModelRoot = undefined;
        expect(lastNativeRequest?.tools?.map(({ name }) => name)).toEqual(
          expect.arrayContaining(restrictedCalls.map(({ name }) => name)),
        );
        expect(calls[projected]?.tools).toEqual([]);
        await send(owner.agent, [DEntryDelegationToolName]);
        for (const { id } of restrictedCalls)
          expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(id);
      }

      const step = new AbortController().signal;
      await ctx.systemPrompt.assemble({
        scope: owner.agent,
        agent: owner.agent,
        signal: step,
      });
      const execute = (signal: AbortSignal) =>
        executeNativeTool(ctx.tools, {
          agent: owner.agent,
          signal,
          name: DEntryDelegationToolName,
          callId: ToolCallId(randomUUID()),
          arguments: {
            operation: 'list',
            employeeInstanceId: null,
            instructions: null,
          },
        });
      if (leased) {
        // An assembly is insufficient when the native provider request
        // never received the delegation schema.
        await expect(execute(step)).resolves.toMatchObject({ isError: true });
        expect(called).not.toHaveBeenCalled();
      } else {
        await expect(execute(step)).resolves.not.toMatchObject({
          isError: true,
        });
        expect(called).toHaveBeenCalledExactlyOnceWith({
          installedEpoch: epoch,
          revision: 1,
          request: {
            operation: 'list',
            employeeInstanceId: undefined,
            instructions: undefined,
          },
        });
      }
      await ant.set(id, { enabled: false, revision: 1 }, epoch);
      await expect(execute(step)).resolves.toMatchObject({ isError: true });
      authorAllowed = true;
      const staleRead = deferred<never>();
      nextVocationalRead = staleRead.promise;
      const staleResult = expect(
        vocational.registration.refresh(owner.agent, lifetime.signal),
      ).rejects.toThrow('Older lookup failed');
      await vocational.registration.refresh(owner.agent, lifetime.signal);
      const mountedAuthor = ctx.tools.get(employeeSkillAuthorTool, owner.agent);
      expect(mountedAuthor).toBeDefined();
      staleRead.reject(Error('Older lookup failed'));
      await staleResult;
      expect(ctx.tools.get(employeeSkillAuthorTool, owner.agent)).toBe(
        mountedAuthor,
      );
      const olderSuccess = deferred<string[]>();
      nextVocationalRead = olderSuccess.promise;
      const older = vocational.registration.refresh(
        owner.agent,
        lifetime.signal,
      );
      await vocational.registration.refresh(owner.agent, lifetime.signal);
      olderSuccess.resolve([employeeSkillAuthorRef]);
      await expect(older).resolves.toBe(false);
      expect(ctx.tools.get(employeeSkillAuthorTool, owner.agent)).toBe(
        mountedAuthor,
      );
      await send(owner.agent, [employeeSkillAuthorTool]);
      expect(JSON.stringify(calls.at(-1)?.toolHistory)).not.toContain(
        DEntryDelegationToolName,
      );
      await ant.set(id, { enabled: true, revision: 2 }, epoch);
      await expect(execute(step)).resolves.toMatchObject({ isError: true });
      grant = null;
      if (leased) await ant.restoreFromLease(owner.agent, () => grant);
      await send(owner.agent, [employeeSkillAuthorTool]);
      expect(
        ctx.tools.get(DEntryDelegationToolName, owner.agent),
      ).toBeUndefined();
      expect(called).toHaveBeenCalledTimes(leased ? 0 : 1);
    } finally {
      removeNativeList();
      await ant.close();
      await releaseVocational();
      await colleague.dispose();
      await owner.dispose();
      await releaseToolContext.dispose();
    }
  } finally {
    vi.unstubAllGlobals();
    lifetime.abort();
    await ctx.fiber.dispose();
    await rm(path, { recursive: true, force: true });
  }
}

it(
  'preserves same-epoch Team history and tools across lease renewal gaps, fails closed on total outage, and strips immediately on revocation',
  () => verifyNativeTeamLeaseContinuity(false),
  35_000,
);

it(
  'confirms an empty built-in Team grant on cold startup and rechecks a tool after the model reply',
  () => verifyNativeTeamLeaseContinuity(true),
  55_000,
);

function currentUserInputs(calls: readonly GatewayModelInput[]) {
  return calls.map(
    ({ messages }) =>
      messages.findLast(
        ({ role, source }) => role === 'user' && source?.kind === 'user',
      )?.id,
  );
}

async function verifyNativeTeamLeaseContinuity(builtIn: boolean) {
  const path = await mkdtemp(join(tmpdir(), 'allrice-team-lease-jitter-'));
  const ctx = new Context();
  const lifetime = new AbortController();
  const generation = randomUUID();
  const epoch = randomUUID();
  const colleagueId = randomUUID();
  const secretColleague = 'TEAM_LEASE_JITTER_SECRET_COLLEAGUE';
  const sessionId = SessionId(randomUUID());
  const binding = {
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    threadId: randomUUID(),
    workspaceId: randomUUID(),
    employeeInstanceId: randomUUID(),
    nativeWorkspaceId: randomUUID(),
    nativeSessionId: sessionId,
    parentNativeSessionId: null,
    cwd: '/work/employees/lease-jitter',
    preset: {
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
      agentPreset: 'fixture',
    },
  };
  const leaseBinding = {
    nativeSessionId: sessionId,
    parentNativeSessionId: null,
    cwd: binding.cwd,
    preset: binding.preset,
  };
  try {
    await loadAccountTeamLoop(ctx, path);
    provideFixtureSessionQuery(ctx);

    let toolContext: Context | undefined;
    const releaseToolContext = ctx.inject(['tools', 'agents'], (scope) => {
      toolContext = scope;
    });
    await releaseToolContext.await();
    if (!toolContext) throw Error('Missing tool scope');

    type LiveMode = 'granted' | 'timeout' | 'revoked';
    let liveMode: LiveMode = 'granted';
    let waitForReadback:
      | {
          entered: ReturnType<typeof deferred<void>>;
          receipt: Promise<string | null>;
        }
      | undefined;
    const liveReads = vi.fn(async (rootId: string) => {
      if (rootId !== sessionId) return null;
      if (waitForReadback) {
        const held = waitForReadback;
        waitForReadback = undefined;
        held.entered.resolve();
        return held.receipt;
      }
      if (liveMode === 'timeout')
        throw new DOMException('live grant read timed out', 'TimeoutError');
      return liveMode === 'granted' ? epoch : null;
    });

    const records = new Map<string, ReturnType<AntCollabStore['get']>>();
    const store: AntCollabStore = {
      available: () => true,
      ensureAvailable: async () => {},
      isUnconfirmed: () => false,
      reconcile: async () => {},
      get: (_root, key) => records.get(key) ?? { enabled: false, revision: 0 },
      hasEnabled: (key) => records.get(key)?.enabled === true,
      compareAndSet: async (_sid, key, expected, next) => {
        const current = records.get(key) ?? { enabled: false, revision: 0 };
        if (current.revision !== expected)
          throw Error('ANT_COLLAB_REVISION_CHANGED');
        records.set(key, next);
      },
    };
    const ant = createAccountAntCollab(
      toolContext,
      {
        createScope,
        delegationTool: (installedEpoch) => ({
          name: DEntryDelegationToolName,
          description: 'List colleagues before delegating.',
          parameters: { type: 'object', additionalProperties: true },
          output: {
            schema: { type: 'object' },
            render: (_args, value) => [
              { type: 'text', text: JSON.stringify(value) },
            ],
            presentationMeta: (_args, value) =>
              accountTeamResultMeta(value, installedEpoch, [colleagueId], true),
          },
          async execute() {
            return { colleagues: [{ id: colleagueId, name: secretColleague }] };
          },
        }),
      },
      store,
      {
        signal: lifetime.signal,
        ...(builtIn && {
          admittedTurns: true as const,
          teamAvailable: (agent: Agent, epoch: string) =>
            toolLeases.teamAvailable(agent, epoch),
          teamGrantAbsent: (agent: Agent) => toolLeases.teamGrantAbsent(agent),
        }),
        readGrant: (id, _signal, forExecution) =>
          builtIn
            ? toolLeases.readTeamGrant(
                ctx.agents.get(id as SessionId),
                async () => {
                  const epoch = await liveReads(id);
                  return { epoch, teamAvailable: epoch !== null };
                },
                forExecution,
              )
            : liveReads(id),
      },
    );

    const encoder = new TextEncoder();
    let streamMode: 'open' | 'delay-reconnect' | 'outage' = 'open';
    let currentController:
      ReadableStreamDefaultController<Uint8Array> | undefined;
    const sendFrame = (
      controller: ReadableStreamDefaultController<Uint8Array>,
      teamValue: string | null,
    ) => {
      const now = 10_000;
      controller.enqueue(
        encoder.encode(
          JSON.stringify({
            type: 'snapshot',
            generation,
            binding: leaseBinding,
            expiresAt: now + accountToolLeaseMs,
            team: teamValue,
            teamAvailable: teamValue !== null,
            subagent: null,
            delegationActive: false,
          }) + '\n',
        ),
      );
    };
    const teamSnapshot = vi.fn();
    const toolLeases: ReturnType<typeof createAccountToolLeases> =
      createAccountToolLeases({
        generation,
        z,
        lifetime: lifetime.signal,
        matches: (agent, frameBinding) =>
          agent.id === frameBinding.nativeSessionId,
        teamChanged(agent) {
          const grant = toolLeases.read(agent, 'team');
          if (!grant) return;
          teamSnapshot();
          const mounted = ant.mountGrant(agent);
          if ((mounted?.epoch ?? null) === grant.epoch) return;
          return ant.restoreFromLease(agent, () =>
            toolLeases.read(agent, 'team') === grant ? grant.epoch : undefined,
          );
        },
        async open(_id, signal) {
          if (streamMode === 'outage')
            return new Response(null, { status: 503 });
          if (streamMode === 'delay-reconnect') {
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, 250);
              signal.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer);
                  reject(signal.reason);
                },
                { once: true },
              );
            });
          }
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              currentController = controller;
              sendFrame(controller, liveMode === 'revoked' ? null : epoch);
              signal.addEventListener(
                'abort',
                () => {
                  try {
                    controller.error(signal.reason);
                  } catch {
                    // Stream controller may already be closed when torn down.
                  }
                },
                { once: true },
              );
            },
          });
          return new Response(stream, {
            status: 200,
            headers: {
              'content-type': accountToolLeaseContent,
              [accountToolLeaseClock]: '10000',
            },
          });
        },
      });

    let waitForToolLeaseCalls = 0;
    const prepareTeamModelRequest = installAccountEmployeeToolGuard(ctx, {
      admitted: () => new Map(),
      delegationDepthOf: () => 0,
      antCollab: ant,
      ...(builtIn && {
        preparedTeamIntent: () => ({
          kind: 'built-in' as const,
          taskId: randomUUID(),
          requestId: randomUUID(),
          loginSessionId: randomUUID(),
          binding,
        }),
      }),
      joinContextSections,
      readToolTurn: () => 'human',
      appendAccountHistory: (session, record) => {
        appendPluginRecord(session, accountHistoryRecord, record);
      },
      readToolLease: (agent, kind) => toolLeases.read(agent, kind),
      waitForToolLease: (agent, signal) => {
        waitForToolLeaseCalls += 1;
        return toolLeases.ready(agent, signal);
      },
      readCurrent: async () => ({
        binding,
        revoked: lifetime.signal,
      }),
      current: new AsyncLocalStorage(),
      lifetime: lifetime.signal,
    });

    const calls: GatewayModelInput[] = [];
    let nextTool:
      { id: ToolCallId; name: string; arguments: string } | undefined;
    let nextReply = 'ok';
    let readAfterModel: LiveMode | undefined;
    let referenceTeamEpoch: string | undefined;
    ctx.on(
      'tools/pre-execute',
      async (exec, next) => {
        if (
          readAfterModel &&
          exec.agent &&
          exec.name === DEntryDelegationToolName
        ) {
          liveMode = readAfterModel;
          readAfterModel = undefined;
          streamMode = 'outage';
          currentController?.close();
          const agent = exec.agent;
          await vi.waitFor(() =>
            expect(toolLeases.read(agent, 'team')).toBeUndefined(),
          );
        }
        return next();
      },
      { prepend: true },
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        calls.push(JSON.parse(init.body));
        if (nextTool) {
          const call = nextTool;
          nextTool = undefined;
          return new Response(
            [
              { type: 'block-start', index: 0, blockType: 'tool-call' },
              {
                type: 'tool-call-delta',
                index: 0,
                id: call.id,
                name: call.name,
                argumentsDelta: call.arguments,
              },
              {
                type: 'block-end',
                index: 0,
                block: { type: 'tool-call', ...call },
              },
              { type: 'finish', reason: { kind: 'tool-calls' } },
            ]
              .map((item) => JSON.stringify(item))
              .join('\n') + '\n',
          );
        }
        const text = nextReply;
        return new Response(
          [
            { type: 'block-start', index: 0, blockType: 'text' },
            { type: 'text-delta', index: 0, text },
            { type: 'block-end', index: 0, block: { type: 'text', text } },
            { type: 'finish', reason: { kind: 'stop' } },
          ]
            .map((item) => JSON.stringify(item))
            .join('\n') + '\n',
        );
      }),
    );

    ctx.llm.registerAdapter(
      ['fixture'],
      new GatewayLlmAdapter('http://fixture.invalid/v1/stream', 'test', {
        provider: 'fixture',
        model: 'model',
        modelInfo: {
          provider: 'fixture',
          id: 'model',
          name: 'Fixture',
          toolUpdate: 'in-history',
        },
        lifetime: lifetime.signal,
        prepareTeamModelRequest,
        resolveCallReference: async (selection) => {
          referenceTeamEpoch = selection.teamGrantEpoch;
          return 'a'.repeat(43);
        },
      }),
    );

    const owner = await ctx.agents.create({
      sessionId,
      agentOptions: { provider: 'fixture', model: 'model' },
    });
    const agent = owner.agent;
    const session = agent.session;
    const runTurn = async (text: string) => {
      const message = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user', rpcId: randomUUID() as SessionRequestId },
      });
      agent.send(message, 'next-turn', true);
      await agent.whenIdle();
      return message.id;
    };

    try {
      if (builtIn) {
        streamMode = 'outage';
        liveMode = 'revoked';
        toolLeases.watch(agent);
        await runTurn(
          'Cold ordinary prompt without colleagues or Team history',
        );
        expect(liveReads).toHaveBeenCalledOnce();
        expect(calls).toHaveLength(1);
        expect(JSON.stringify(calls[0])).not.toContain(
          DEntryDelegationToolName,
        );
        expect(JSON.stringify(calls[0])).not.toContain(
          'List colleagues before delegating.',
        );
        expect(referenceTeamEpoch).toBeUndefined();
        expect(ant.mountGrant(agent)).toBeUndefined();
        calls.length = 0;
        streamMode = 'open';
        liveMode = 'granted';
      } else await ant.set(sessionId, { enabled: true, revision: 0 }, epoch);
      toolLeases.watch(agent);
      await toolLeases.ready(agent, lifetime.signal);
      if (builtIn) {
        const mounted = ant.mountGrant(agent)!.definitions;
        const entered = deferred();
        const receipt = deferred<string | null>();
        waitForReadback = { entered, receipt: receipt.promise };
        const delayed = ant.liveGrant(agent, lifetime.signal);
        await entered.promise;
        const before = teamSnapshot.mock.calls.length;
        sendFrame(currentController!, epoch);
        await vi.waitFor(() =>
          expect(teamSnapshot).toHaveBeenCalledTimes(before + 1),
        );
        receipt.resolve(null);
        expect((await delayed)?.definitions).toBe(mounted);
        expect(ant.mountGrant(agent)?.definitions).toBe(mounted);
      }

      // Turn 1: Execute Team tool and produce Team-sourced assistant reply.
      nextTool = {
        id: ToolCallId(randomUUID()),
        name: DEntryDelegationToolName,
        arguments: '{"operation":"list"}',
      };
      nextReply = 'Found colleague ' + secretColleague;
      await runTurn('List team colleagues');
      expect(calls).toHaveLength(2);
      expect(JSON.stringify(calls[1]?.messages)).toContain(secretColleague);
      expect(calls[1]?.tools?.map(({ name }) => name)).toContain(
        DEntryDelegationToolName,
      );
      const publishedSeq = builtIn ? session.seq : 0;

      // Turn 2: Lease stream disconnects and reconnects with delay (>250ms) ->
      // history & Team tools stay intact with ZERO tool-removal/addition churn.
      streamMode = 'delay-reconnect';
      currentController?.close();
      nextReply = 'Still remember colleague';
      await runTurn('Continue after brief stream disconnect');
      expect(calls).toHaveLength(3);
      expect(JSON.stringify(calls[2]?.messages)).toContain(secretColleague);
      expect(calls[2]?.tools?.map(({ name }) => name)).toContain(
        DEntryDelegationToolName,
      );
      const churnEvents = session
        .snapshotEvents()
        .filter(
          (event) =>
            event.type === 'developer/message' &&
            event.seq > publishedSeq &&
            event.data.message.source.kind === 'tool-registry',
        );
      expect(churnEvents).toEqual([]);

      // Hold the stream outage through the full lease wait. The live grant
      // preserves same-epoch history and tools with one wait for the turn.
      streamMode = 'outage';
      currentController?.close();
      await vi.waitFor(() =>
        expect(toolLeases.read(agent, 'team')).toBeUndefined(),
      );
      const beforeOutageWaitCalls = waitForToolLeaseCalls;
      nextReply = 'Survived lease stream outage via coalesced liveGrant';
      await runTurn('Continue during lease stream 503');
      expect(calls).toHaveLength(4);
      expect(waitForToolLeaseCalls - beforeOutageWaitCalls).toBe(1);
      expect(JSON.stringify(calls[3]?.messages)).toContain(secretColleague);
      expect(calls[3]?.tools?.map(({ name }) => name)).toContain(
        DEntryDelegationToolName,
      );

      // Turn 4: Total outage (stream 503 AND liveGrant timeout) ->
      // turn fails safely with AccountToolLeaseUnconfirmedError, ZERO amputated LLM call!
      liveMode = 'timeout';
      const beforeOutageCalls = calls.length;
      await runTurn('Attempt during total authority outage');
      expect(calls).toHaveLength(beforeOutageCalls);
      const outageTurnEnd = session
        .snapshotEvents()
        .findLast(({ type }) => type === 'turn/end')?.data;
      expect(outageTurnEnd).toMatchObject({
        reason: {
          kind: 'error',
          error: { message: new AccountToolLeaseUnconfirmedError().message },
        },
      });
      // Team tool was NOT falsely uninstalled during transient outage.
      expect(ant.mountGrant(agent)?.epoch).toBe(epoch);

      // Turn 5: Authority recovers -> full Team history & tools resume seamlessly!
      liveMode = 'granted';
      streamMode = 'open';
      nextReply = 'Recovered cleanly';
      const resumed = await runTurn('Resume after outage recovery');
      expect(currentUserInputs(calls.slice(beforeOutageCalls))).toEqual([
        resumed,
      ]);
      expect(JSON.stringify(calls.at(-1)?.messages)).toContain(secretColleague);
      expect(calls.at(-1)?.tools?.map(({ name }) => name)).toContain(
        DEntryDelegationToolName,
      );

      // Turn 6: Explicit revocation -> immediately strips Team tools & redacts Team history!
      liveMode = 'revoked';
      sendFrame(currentController!, null);
      await vi.waitFor(() => expect(ant.mountGrant(agent)).toBeUndefined());
      nextReply = 'Post-revocation ordinary reply';
      await runTurn('Chat after explicit revocation');
      expect(calls).toHaveLength(beforeOutageCalls + 2);
      expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(
        secretColleague,
      );
      expect(calls.at(-1)?.tools?.map(({ name }) => name) ?? []).not.toContain(
        DEntryDelegationToolName,
      );
      // Turn 7 (P1 #2 regression): After Team is already revoked/unmounted, a
      // subsequent lease stream outage + liveGrant timeout does NOT permanently
      // block ordinary chat — revoked Team history stays stripped and chat runs.
      liveMode = 'timeout';
      streamMode = 'outage';
      currentController?.close();
      nextReply =
        'Ordinary chat succeeds despite outage when Team is already revoked';
      const whileRevoked = await runTurn(
        'Ordinary chat while revoked during lease outage',
      );
      expect(currentUserInputs(calls.slice(beforeOutageCalls + 2))).toEqual([
        whileRevoked,
      ]);
      expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(
        secretColleague,
      );
      expect(calls.at(-1)?.tools?.map(({ name }) => name) ?? []).not.toContain(
        DEntryDelegationToolName,
      );
      if (builtIn) {
        for (const status of ['granted', 'timeout', 'revoked'] as const) {
          streamMode = 'open';
          liveMode = 'granted';
          toolLeases.watch(agent);
          await toolLeases.ready(agent, lifetime.signal);
          const sent = calls.length;
          const id = ToolCallId(randomUUID());
          nextTool = {
            id,
            name: DEntryDelegationToolName,
            arguments: '{"operation":"list"}',
          };
          readAfterModel = status;
          await runTurn('Recheck the offered Team tool after lease loss');
          expect(calls[sent]?.tools?.map(({ name }) => name)).toContain(
            DEntryDelegationToolName,
          );
          expect(
            session
              .snapshotEvents()
              .find(
                (event) =>
                  event.type === 'tool/result' &&
                  event.data.message.toolCallId === id,
              ),
          ).toMatchObject({
            data: { message: { isError: status !== 'granted' } },
          });
        }
      }
    } finally {
      await toolLeases.close();
      await ant.close();
      await owner.dispose();
      await releaseToolContext.dispose();
    }
  } finally {
    vi.unstubAllGlobals();
    lifetime.abort();
    await ctx.fiber.dispose();
    await rm(path, { recursive: true, force: true });
  }
}

it('handles partial lease frames per capability, isolates concurrent coalesced waiter aborts, and rejects teamHistory exclusion drift at assertCurrent', async () => {
  const ctx = new Context();
  const path = await mkdtemp(join(tmpdir(), 'allrice-account-partial-lease-'));
  const lifetime = new AbortController();
  const sessionId = SessionId(randomUUID());
  const teamEpoch = randomUUID();
  const subagentEpoch = randomUUID();
  const colleagueId = randomUUID();
  const secretColleague = 'PARTIAL_FRAME_COLLEAGUE';
  const secretSubagent = 'PARTIAL_FRAME_SUBAGENT';
  const binding = {
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    threadId: randomUUID(),
    workspaceId: randomUUID(),
    employeeInstanceId: randomUUID(),
    nativeWorkspaceId: randomUUID(),
    nativeSessionId: sessionId,
    parentNativeSessionId: null,
    cwd: '/work/employees/partial-lease',
    preset: {
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
      agentPreset: 'fixture',
    },
  };
  try {
    await loadAccountTeamLoop(ctx, path);
    provideFixtureSessionQuery(ctx);

    let toolContext: Context | undefined;
    const releaseToolContext = ctx.inject(['tools', 'agents'], (scope) => {
      toolContext = scope;
    });
    await releaseToolContext.await();
    if (!toolContext) throw Error('Missing tool scope');

    let teamLiveMode: 'granted' | 'timeout' = 'granted';
    const liveTeamReads = vi.fn(async (rootId: string) => {
      if (rootId !== sessionId) return null;
      if (teamLiveMode === 'timeout')
        throw new DOMException('live team read timed out', 'TimeoutError');
      return teamEpoch;
    });
    let subagentLiveMode: 'granted' | 'blocked-503' = 'granted';
    let subagentWaiterGate: ReturnType<typeof deferred<void>> | undefined;
    let subagentReadStarted: ReturnType<typeof deferred<void>> | undefined;
    const liveSubagentReads = vi.fn(async (rootId: string) => {
      if (rootId !== sessionId) return null;
      if (subagentLiveMode === 'blocked-503') {
        subagentReadStarted?.resolve();
        await subagentWaiterGate?.promise;
        throw Error('HTTP 503 authority unavailable');
      }
      return subagentEpoch;
    });

    const records = new Map<string, ReturnType<AntCollabStore['get']>>();
    const store: AntCollabStore = {
      available: () => true,
      ensureAvailable: async () => {},
      isUnconfirmed: () => false,
      reconcile: async () => {},
      get: (_root, key) => records.get(key) ?? { enabled: false, revision: 0 },
      hasEnabled: (key) => records.get(key)?.enabled === true,
      compareAndSet: async (_sid, key, expected, next) => {
        const current = records.get(key) ?? { enabled: false, revision: 0 };
        if (current.revision !== expected)
          throw Error('ANT_COLLAB_REVISION_CHANGED');
        records.set(key, next);
      },
    };
    const ant = createAccountAntCollab(
      toolContext,
      {
        createScope,
        delegationTool: (installedEpoch) => ({
          name: DEntryDelegationToolName,
          description: 'List colleagues before delegating.',
          parameters: { type: 'object', additionalProperties: true },
          output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [
              { type: 'text', text: JSON.stringify(value) },
            ],
            presentationMeta: (_args, value) =>
              accountTeamResultMeta(value, installedEpoch, [colleagueId], true),
          },
          async execute() {
            return { colleagues: [{ id: colleagueId, name: secretColleague }] };
          },
        }),
      },
      store,
      { signal: lifetime.signal, readGrant: liveTeamReads },
    );

    const childId = SessionId(randomUUID());
    ctx.provide('subagents', {
      rootOf: (agent: Agent) => agent,
      listDescendants: async () => [
        {
          kind: 'child',
          mode: 'continuable',
          parentId: sessionId,
          depth: 1,
          id: childId,
          path: secretSubagent,
          activity: 'inactive',
          hasChildren: false,
          label: 'Fixture child',
        },
      ],
    });
    const nativeList = defineTool({
      name: 'list_agents',
      description: 'List ordinary native subagents.',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [
          { type: 'text', text: JSON.stringify(value) },
        ],
      },
      async execute() {
        return {
          running: 0,
          limit: 4,
          agents: [{ name: secretSubagent, status: 'inactive' }],
        };
      },
    });
    const removeNativeList = ctx.tools.register(nativeList);
    const subagentAuthority = createAccountSubagentAuthority(
      ctx,
      z,
      liveSubagentReads,
    );

    let teamLeasePresent = true;
    let teamLeaseController = new AbortController();
    let subagentLeasePresent = true;
    let leaseReadyReject = false;
    let partialWaitCalls = 0;
    let teamHistoryExclusion: AccountTeamHistoryExclusion | undefined;
    const prepareTeamModelRequest = installAccountEmployeeToolGuard(ctx, {
      admitted: () => new Map(),
      delegationDepthOf: () => 0,
      antCollab: ant,
      subagents: {
        authority: subagentAuthority,
        definitions: new Map([[nativeList.name, nativeList]]),
      },
      joinContextSections,
      readToolTurn: () => 'human',
      appendAccountHistory: (session, record) => {
        appendPluginRecord(session, accountHistoryRecord, record);
      },
      readToolLease: (agent, kind) => {
        if (agent.id !== sessionId) return;
        if (kind === 'team') {
          if (!teamLeasePresent) return;
          return {
            epoch: teamEpoch,
            blocked: false,
            signal: teamLeaseController.signal,
            teamHistory: teamHistoryExclusion,
          };
        }
        if (!subagentLeasePresent) return;
        return {
          epoch: subagentEpoch,
          blocked: false,
          signal: lifetime.signal,
        };
      },
      waitForToolLease: async () => {
        partialWaitCalls += 1;
        if (leaseReadyReject) throw new AccountToolLeaseUnconfirmedError();
      },
      readCurrent: async () => ({
        binding,
        revoked: lifetime.signal,
      }),
      current: new AsyncLocalStorage(),
      lifetime: lifetime.signal,
    });
    if (!prepareTeamModelRequest) throw Error('Missing tool guard');

    const calls: GatewayModelInput[] = [];
    let nextTools: { id: ToolCallId; name: string; arguments: string }[] = [];
    let nextReply = 'ok';
    let onFinalize: (() => void) | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        calls.push(JSON.parse(init.body));
        if (nextTools.length) {
          const batch = nextTools;
          nextTools = [];
          const chunks = batch.flatMap((call, index) => [
            { type: 'block-start', index, blockType: 'tool-call' },
            {
              type: 'tool-call-delta',
              index,
              id: call.id,
              name: call.name,
              argumentsDelta: call.arguments,
            },
            {
              type: 'block-end',
              index,
              block: { type: 'tool-call', ...call },
            },
          ]);
          chunks.push({
            type: 'finish',
            reason: { kind: 'tool-calls' },
          } as never);
          return new Response(
            chunks.map((item) => JSON.stringify(item)).join('\n') + '\n',
          );
        }
        const text = nextReply;
        return new Response(
          [
            { type: 'block-start', index: 0, blockType: 'text' },
            { type: 'text-delta', index: 0, text },
            { type: 'block-end', index: 0, block: { type: 'text', text } },
            { type: 'finish', reason: { kind: 'stop' } },
          ]
            .map((item) => JSON.stringify(item))
            .join('\n') + '\n',
        );
      }),
    );
    ctx.llm.registerAdapter(
      ['fixture'],
      new GatewayLlmAdapter('http://fixture.invalid/v1/stream', 'test', {
        provider: 'fixture',
        model: 'model',
        modelInfo: {
          provider: 'fixture',
          id: 'model',
          name: 'Fixture',
          toolUpdate: 'in-history',
        },
        lifetime: lifetime.signal,
        prepareTeamModelRequest: async (request) => {
          const prepared = await prepareTeamModelRequest(request, undefined, {
            tools: true,
          });
          if (!prepared || !onFinalize) return prepared;
          const hook = onFinalize;
          onFinalize = undefined;
          return {
            ...prepared,
            finalize: prepared.finalize
              ? (final) => {
                  const finalized = prepared.finalize!(final);
                  if (!finalized) return finalized;
                  return {
                    ...finalized,
                    async assertCurrent(signal: AbortSignal) {
                      hook();
                      await finalized.assertCurrent?.(signal);
                    },
                  };
                }
              : undefined,
          };
        },
        resolveCallReference: async () => 'a'.repeat(43),
      }),
    );

    const owner = await ctx.agents.create({
      sessionId,
      agentOptions: { provider: 'fixture', model: 'model' },
    });
    const agent = owner.agent;
    const runTurn = async (text: string) => {
      agent.send(
        createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: 'user', rpcId: randomUUID() as SessionRequestId },
        }),
        'next-turn',
        true,
      );
      await agent.whenIdle();
    };

    try {
      await ant.set(sessionId, { enabled: true, revision: 0 }, teamEpoch);

      // Turn 1: Execute BOTH Team tool and Subagent tool to seed protected history.
      nextTools = [
        {
          id: ToolCallId(randomUUID()),
          name: DEntryDelegationToolName,
          arguments: '{"operation":"list"}',
        },
        {
          id: ToolCallId(randomUUID()),
          name: 'list_agents',
          arguments: '{}',
        },
      ];
      nextReply = `Combined ${secretColleague} and ${secretSubagent}`;
      await runTurn('Seed both team and subagent history');
      expect(calls).toHaveLength(2);
      expect(JSON.stringify(calls[1]?.messages)).toContain(secretColleague);
      expect(JSON.stringify(calls[1]?.messages)).toContain(secretSubagent);

      // Turn 2 (P0 #2 + Round 7 P2-2): Partial frame where subagent is omitted
      // while team is healthy -> Team stays from live lease (0 team live reads),
      // subagent recovers via coalesced fallback with ONLY ONE waitForToolLease
      // call (no double 1500ms wait in prepareTeamModelRequest), and BOTH
      // histories and tools survive!
      liveTeamReads.mockClear();
      liveSubagentReads.mockClear();
      teamLeasePresent = true;
      subagentLeasePresent = false;
      leaseReadyReject = true;
      const waitsBeforeTurn2 = partialWaitCalls;
      nextReply = 'Preserved both under subagent-partial frame';
      await runTurn('Continue with subagent omitted in partial frame');
      expect(calls).toHaveLength(3);
      expect(partialWaitCalls - waitsBeforeTurn2).toBe(1);
      expect(liveTeamReads).not.toHaveBeenCalled();
      expect(liveSubagentReads).toHaveBeenCalled();
      expect(JSON.stringify(calls[2]?.messages)).toContain(secretColleague);
      expect(JSON.stringify(calls[2]?.messages)).toContain(secretSubagent);
      expect(calls[2]?.tools?.map(({ name }) => name)).toContain(
        DEntryDelegationToolName,
      );
      expect(calls[2]?.tools?.map(({ name }) => name)).toContain('list_agents');

      // Turn 3 (P0 #2): Partial frame where team is omitted while subagent is healthy ->
      // Subagent stays from live lease (0 subagent live reads), team recovers via coalesced fallback!
      liveTeamReads.mockClear();
      liveSubagentReads.mockClear();
      teamLeasePresent = false;
      subagentLeasePresent = true;
      leaseReadyReject = true;
      nextReply = 'Preserved both under team-partial frame';
      await runTurn('Continue with team omitted in partial frame');
      expect(calls).toHaveLength(4);
      expect(liveSubagentReads).not.toHaveBeenCalled();
      expect(liveTeamReads).toHaveBeenCalled();
      expect(JSON.stringify(calls[3]?.messages)).toContain(secretColleague);
      expect(JSON.stringify(calls[3]?.messages)).toContain(secretSubagent);

      // Direct preparation checks for P1 #2 (multi-waiter abort isolation) & P2 #1 (teamHistory drift):
      // 1) Two concurrent waiters on failing coalesced subagent live read: caller A aborts,
      // caller B STILL receives clean AccountToolLeaseUnconfirmedError (not raw 503).
      teamLeasePresent = true;
      subagentLeasePresent = false;
      leaseReadyReject = true;
      subagentLiveMode = 'blocked-503';
      subagentWaiterGate = deferred<void>();
      subagentReadStarted = deferred<void>();
      liveSubagentReads.mockClear();
      const baseMessages = [...agent.session.deriveMessages()];
      const callerA = new AbortController();
      const callerB = new AbortController();
      const reqA = prepareTeamModelRequest({
        provider: 'fixture',
        model: 'model',
        sessionId,
        messages: baseMessages,
        tools: [],
        signal: callerA.signal,
        purpose: 'compaction',
      });
      const reqB = prepareTeamModelRequest({
        provider: 'fixture',
        model: 'model',
        sessionId,
        messages: baseMessages,
        tools: [],
        signal: callerB.signal,
        purpose: 'compaction',
      });
      await subagentReadStarted.promise;
      callerA.abort(Error('caller-a-aborted'));
      subagentWaiterGate.resolve();
      await expect(reqA).rejects.toThrow('caller-a-aborted');
      await expect(reqB).rejects.toBeInstanceOf(
        AccountToolLeaseUnconfirmedError,
      );
      expect(liveSubagentReads).toHaveBeenCalledTimes(1);

      // 1b) P1 #2: Internal liveGrant TimeoutError is converted to AccountToolLeaseUnconfirmedError
      // instead of leaking bare TimeoutError while caller signal is still alive.
      teamLiveMode = 'timeout';
      teamLeasePresent = false;
      subagentLeasePresent = true;
      leaseReadyReject = true;
      await expect(
        prepareTeamModelRequest({
          provider: 'fixture',
          model: 'model',
          sessionId,
          messages: baseMessages,
          tools: [],
          signal: new AbortController().signal,
          purpose: 'compaction',
        }),
      ).rejects.toBeInstanceOf(AccountToolLeaseUnconfirmedError);
      teamLiveMode = 'granted';

      // 2) P2 #1: teamHistory exclusion changes between prepareTeamModelRequest and
      // assertCurrent() -> assertCurrent rejects instead of permitting stale unredacted history.
      subagentLiveMode = 'granted';
      teamLeasePresent = true;
      subagentLeasePresent = true;
      leaseReadyReject = false;
      teamHistoryExclusion = undefined;
      const beforeDriftCalls = calls.length;
      onFinalize = () => {
        const previous = teamLeaseController;
        teamLeaseController = new AbortController();
        teamHistoryExclusion = { subjects: [colleagueId], returns: [] };
        previous.abort();
      };
      await runTurn('Trigger teamHistory exclusion drift before assertCurrent');
      expect(calls).toHaveLength(beforeDriftCalls);
      const driftTurnEnd = agent.session
        .snapshotEvents()
        .findLast(({ type }) => type === 'turn/end')?.data;
      expect(driftTurnEnd).toMatchObject({ reason: { kind: 'error' } });

      // 3) P2-2: Even when proof came from SSE fallback (proof.lease === undefined),
      // a newly arrived renewed lease with drifted teamHistory exclusions is
      // immediately rejected by assertCurrent().
      teamLeasePresent = false;
      subagentLeasePresent = true;
      leaseReadyReject = true;
      teamHistoryExclusion = undefined;
      onFinalize = () => {
        teamLeaseController = new AbortController();
        teamHistoryExclusion = { subjects: [colleagueId], returns: [] };
        teamLeasePresent = true;
      };
      await runTurn(
        'Trigger teamHistory drift during SSE fallback assertCurrent',
      );
      expect(calls).toHaveLength(beforeDriftCalls);
      const fallbackDriftEnd = agent.session
        .snapshotEvents()
        .findLast(({ type }) => type === 'turn/end')?.data;
      expect(fallbackDriftEnd).toMatchObject({ reason: { kind: 'error' } });
    } finally {
      removeNativeList();
      await ant.close();
      await owner.dispose();
      await releaseToolContext.dispose();
    }
  } finally {
    vi.unstubAllGlobals();
    lifetime.abort();
    await ctx.fiber.dispose();
    await rm(path, { recursive: true, force: true });
  }
}, 20_000);

it('fails closed without silent tool-removal or history loss on cold-start unmounted Team 503 outage (P1 #2) and slow mountTeam pending frame (P1 #3)', async () => {
  const ctx = new Context();
  const path = await mkdtemp(join(tmpdir(), 'allrice-account-cold-mount-'));
  const lifetime = new AbortController();
  const sessionId = SessionId(randomUUID());
  const teamEpoch = randomUUID();
  const colleagueId = randomUUID();
  const secretColleague = 'COLD_START_PROTECTED_COLLEAGUE';
  const binding = {
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    threadId: randomUUID(),
    workspaceId: randomUUID(),
    employeeInstanceId: randomUUID(),
    nativeWorkspaceId: randomUUID(),
    nativeSessionId: sessionId,
    parentNativeSessionId: null,
    cwd: '/work/employees/cold-mount',
    preset: {
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
      agentPreset: 'fixture',
    },
  };
  try {
    await loadAccountTeamLoop(ctx, path);
    provideFixtureSessionQuery(ctx);

    let toolContext: Context | undefined;
    const releaseToolContext = ctx.inject(['tools', 'agents'], (scope) => {
      toolContext = scope;
    });
    await releaseToolContext.await();
    if (!toolContext) throw Error('Missing tool scope');

    let currentTeamEpoch = teamEpoch;
    let liveMode: 'granted' | 'timeout' = 'granted';
    const executedEpochs: string[] = [];
    const liveReads = vi.fn(async (rootId: string) => {
      if (rootId !== sessionId) return null;
      if (liveMode === 'timeout')
        throw new DOMException('Host read timed out', 'TimeoutError');
      return currentTeamEpoch;
    });
    const records = new Map<string, ReturnType<AntCollabStore['get']>>();
    const store: AntCollabStore = {
      available: () => true,
      ensureAvailable: async () => {},
      isUnconfirmed: () => false,
      reconcile: async () => {},
      get: (_root, key) => records.get(key) ?? { enabled: false, revision: 0 },
      hasEnabled: (_rootId, exceptEpoch) =>
        [...records.entries()].some(
          ([key, row]) => row?.enabled === true && key !== exceptEpoch,
        ),
      compareAndSet: async (_sid, key, expected, next) => {
        const current = records.get(key) ?? { enabled: false, revision: 0 };
        if (current.revision !== expected)
          throw Error('ANT_COLLAB_REVISION_CHANGED');
        records.set(key, next);
      },
    };
    const makeAnt = () =>
      createAccountAntCollab(
        toolContext!,
        {
          createScope,
          delegationTool: (installedEpoch) => ({
            name: DEntryDelegationToolName,
            description: `List colleagues before delegating (${installedEpoch}).`,
            parameters: { type: 'object', additionalProperties: true },
            output: {
              schema: { type: 'object' },
              render: (_args, value) => [
                { type: 'text', text: JSON.stringify(value) },
              ],
              presentationMeta: (_args, value) =>
                accountTeamResultMeta(
                  value,
                  installedEpoch,
                  [colleagueId],
                  true,
                ),
            },
            async execute() {
              executedEpochs.push(installedEpoch);
              return {
                colleagues: [{ id: colleagueId, name: secretColleague }],
              };
            },
          }),
        },
        store,
        { signal: lifetime.signal, readGrant: liveReads },
      );

    let ant = makeAnt();
    let leaseMode: 'healthy' | 'outage' | 'slow-mounting' | 'revoked' =
      'healthy';
    let coldWaitCalls = 0;
    const teamLeaseSignal = new AbortController().signal;
    const subagentLeaseSignal = new AbortController().signal;
    const prepareTeamModelRequest = installAccountEmployeeToolGuard(ctx, {
      admitted: () => new Map(),
      delegationDepthOf: () => 0,
      antCollab: {
        read: (r, e, s) => ant.read(r, e, s),
        definition: (a, n) => ant.definition(a, n),
        definitions: (a) => ant.definitions(a),
        liveDefinitions: (a, s) => ant.liveDefinitions(a, s),
        liveGrant: (a, s) => ant.liveGrant(a, s),
        mountGrant: (a) => ant.mountGrant(a),
        allowsReturnHistory: (a, e, r) => ant.allowsReturnHistory(a, e, r),
        isRelay: (s, r) => ant.isRelay(s, r),
        restoreAfterReadFailure: (a, s) => ant.restoreAfterReadFailure(a, s),
        executeTool: (a, n, s, fn) => ant.executeTool(a, n, s, fn),
      },
      joinContextSections,
      readToolTurn: () => 'human',
      appendAccountHistory: (session, record) => {
        appendPluginRecord(session, accountHistoryRecord, record);
      },
      readToolLease: (agent, kind) => {
        if (agent.id !== sessionId) return;
        if (kind === 'subagent') {
          if (leaseMode === 'outage') return;
          return { epoch: null, blocked: false, signal: subagentLeaseSignal };
        }
        if (leaseMode === 'outage') return;
        return {
          epoch: leaseMode === 'revoked' ? null : currentTeamEpoch,
          blocked: false,
          signal: teamLeaseSignal,
          mounting: () => leaseMode === 'slow-mounting',
        };
      },
      waitForToolLease: async (target, signal) => {
        coldWaitCalls += 1;
        if (leaseMode !== 'healthy' && leaseMode !== 'revoked')
          throw new AccountToolLeaseUnconfirmedError();
        const lease = leaseMode === 'healthy' ? currentTeamEpoch : null;
        if ((ant.mountGrant(target)?.epoch ?? null) !== lease)
          await ant.restoreFromLease(target, () => lease, signal);
      },
      readCurrent: async () => ({
        binding,
        revoked: lifetime.signal,
      }),
      current: new AsyncLocalStorage(),
      lifetime: lifetime.signal,
    });
    if (!prepareTeamModelRequest) throw Error('Missing tool guard');

    const calls: GatewayModelInput[] = [];
    let nextTool:
      { id: ToolCallId; name: string; arguments: string } | undefined;
    let nextReply = 'ok';
    let afterModelDispatch: (() => void) | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        calls.push(JSON.parse(init.body));
        afterModelDispatch?.();
        afterModelDispatch = undefined;
        if (nextTool) {
          const call = nextTool;
          nextTool = undefined;
          return new Response(
            [
              { type: 'block-start', index: 0, blockType: 'tool-call' },
              {
                type: 'tool-call-delta',
                index: 0,
                id: call.id,
                name: call.name,
                argumentsDelta: call.arguments,
              },
              {
                type: 'block-end',
                index: 0,
                block: { type: 'tool-call', ...call },
              },
              { type: 'finish', reason: { kind: 'tool-calls' } },
            ]
              .map((item) => JSON.stringify(item))
              .join('\n') + '\n',
          );
        }
        const text = nextReply;
        return new Response(
          [
            { type: 'block-start', index: 0, blockType: 'text' },
            { type: 'text-delta', index: 0, text },
            { type: 'block-end', index: 0, block: { type: 'text', text } },
            { type: 'finish', reason: { kind: 'stop' } },
          ]
            .map((item) => JSON.stringify(item))
            .join('\n') + '\n',
        );
      }),
    );
    ctx.llm.registerAdapter(
      ['fixture'],
      new GatewayLlmAdapter('http://fixture.invalid/v1/stream', 'test', {
        provider: 'fixture',
        model: 'model',
        modelInfo: {
          provider: 'fixture',
          id: 'model',
          name: 'Fixture',
          toolUpdate: 'in-history',
        },
        lifetime: lifetime.signal,
        prepareTeamModelRequest,
        resolveCallReference: async () => 'a'.repeat(43),
      }),
    );

    const owner = await ctx.agents.create({
      sessionId,
      agentOptions: { provider: 'fixture', model: 'model' },
    });
    const agent = owner.agent;
    const runTurn = async (text: string) => {
      const message = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user', rpcId: randomUUID() as SessionRequestId },
      });
      agent.send(message, 'next-turn', true);
      await agent.whenIdle();
      return message.id;
    };
    const toolChurnEvents = () =>
      agent.session
        .snapshotEvents()
        .filter(
          (event) =>
            event.type === 'developer/message' &&
            event.data.message.source.kind === 'tool-registry',
        );

    try {
      // Seed Turn 1: Mount Team, run Team tool, persist protected Team history.
      await ant.set(sessionId, { enabled: true, revision: 0 }, teamEpoch);
      nextTool = {
        id: ToolCallId(randomUUID()),
        name: DEntryDelegationToolName,
        arguments: '{"operation":"list"}',
      };
      nextReply = `Recorded ${secretColleague}`;
      await runTurn('Seed team history before cold restart');
      expect(calls).toHaveLength(2);
      expect(JSON.stringify(calls[1]?.messages)).toContain(secretColleague);
      nextReply = 'Continue after Team history is restored.';

      // Simulate cold start: unmount ant completely (ant.mountGrant(agent) === undefined)
      // while durable store still records enabled=true and session holds Team history.
      await ant.close();
      ant = makeAnt();
      expect(ant.mountGrant(agent)).toBeUndefined();

      // Scenario A (P1 #2): Cold-start unmounted session encounters transient
      // lease stream 503 AND liveGrant timeout -> MUST fail closed with
      // AccountToolLeaseUnconfirmedError, ZERO tool-removal churn, ZERO amputated call!
      leaseMode = 'outage';
      liveMode = 'timeout';
      const beforeColdOutage = calls.length;
      await runTurn('Chat during cold-start transient 503');
      expect(calls).toHaveLength(beforeColdOutage);
      expect(toolChurnEvents()).toEqual([]);
      expect(
        agent.session.snapshotEvents().findLast((e) => e.type === 'turn/end')
          ?.data,
      ).toMatchObject({
        reason: {
          kind: 'error',
          error: { message: new AccountToolLeaseUnconfirmedError().message },
        },
      });

      // Scenario B (P1 #3): Valid Team lease frame arrives (epoch: teamEpoch)
      // while async mountTeam is still slow/pending (mounting() === true) ->
      // MUST fail closed with AccountToolLeaseUnconfirmedError, ZERO tool-removal churn!
      leaseMode = 'slow-mounting';
      liveMode = 'granted';
      await runTurn('Chat while valid Team frame is still mounting');
      expect(calls).toHaveLength(beforeColdOutage);
      expect(toolChurnEvents()).toEqual([]);
      expect(
        agent.session.snapshotEvents().findLast((e) => e.type === 'turn/end')
          ?.data,
      ).toMatchObject({
        reason: {
          kind: 'error',
          error: { message: new AccountToolLeaseUnconfirmedError().message },
        },
      });

      // Round 6 P2-2: Cold-unmounted session + SSE outage + healthy liveGrant ->
      // confirmPromptLease restores Team and re-enters systemPrompt.assemble,
      // carrying the confirmed fallback without triggering a second 1500ms wait.
      leaseMode = 'outage';
      liveMode = 'granted';
      const waitsBeforeColdRestore = coldWaitCalls;
      const coldRestored = await runTurn('Recover the cold Team mount');
      expect(coldWaitCalls - waitsBeforeColdRestore).toBe(1);
      expect(ant.mountGrant(agent)?.epoch).toBe(teamEpoch);
      expect(currentUserInputs(calls.slice(beforeColdOutage))).toEqual([
        coldRestored,
      ]);
      expect(calls.at(-1)?.tools?.map(({ name }) => name)).toContain(
        DEntryDelegationToolName,
      );

      // Round 6 P1-2 (Team): If SSE reconnects with explicit revocation
      // (`epoch: null`) during async `await next()` after confirmPromptLease
      // fell back to fallbackTeam, Team tools are immediately stripped!
      const revoked = await (async () => {
        let onTeamNext: (() => void) | undefined;
        const disposeTeamAssemble = ctx.on(
          'system-prompt/assemble',
          async (_assembly, _c, next) => {
            const result = await next();
            onTeamNext?.();
            return result;
          },
        );
        try {
          leaseMode = 'outage';
          liveMode = 'granted';
          onTeamNext = () => {
            leaseMode = 'revoked';
          };
          const revoked = await runTurn(
            'Team lease is revoked while assembling',
          );
          expect(currentUserInputs(calls.slice(-1))).toEqual([revoked]);
          expect(calls.at(-1)?.tools?.map(({ name }) => name)).not.toContain(
            DEntryDelegationToolName,
          );
          return revoked;
        } finally {
          onTeamNext = undefined;
          disposeTeamAssemble();
        }
      })();

      // Round 7 P1-1: If Team lease expires during async `await next()` and
      // rotates E1 -> E2 (with a changed Team tool description) during the
      // post-next() confirmPromptLease(agent), system-prompt/assemble MUST NOT
      // re-enter ctx.systemPrompt.assemble(context) (which would invoke
      // observeNativePrompts twice and poison memoryAssemblies to null) AND
      // MUST replace the stale E1 Team tool schema in-place with E2's schema!
      const rotated = await (async () => {
        const midRotateEpoch = randomUUID();
        records.set(midRotateEpoch, { enabled: true, revision: 1 });
        leaseMode = 'healthy';
        liveMode = 'granted';
        let downstreamAssembleCount = 0;
        const disposeRotateHook = ctx.on(
          'system-prompt/assemble',
          async (_assembly, _c, next) => {
            downstreamAssembleCount += 1;
            const res = await next();
            currentTeamEpoch = midRotateEpoch;
            leaseMode = 'outage';
            return res;
          },
        );
        try {
          const previousCalls = calls.length;
          const previousExecutions = executedEpochs.length;
          nextTool = {
            id: ToolCallId(randomUUID()),
            name: DEntryDelegationToolName,
            arguments: '{"operation":"list"}',
          };
          afterModelDispatch = () => {
            expect(downstreamAssembleCount).toBe(1);
            leaseMode = 'healthy';
          };
          const rotated = await runTurn(
            'Continue while the Team lease rotates',
          );
          expect(currentUserInputs(calls.slice(previousCalls))).toEqual([
            rotated,
            rotated,
          ]);
          expect(downstreamAssembleCount).toBe(2);
          expect(ant.mountGrant(agent)?.epoch).toBe(midRotateEpoch);
          const teamToolSchema = calls[previousCalls]?.tools?.find(
            ({ name }) => name === DEntryDelegationToolName,
          );
          expect(teamToolSchema?.description).toContain(midRotateEpoch);
          expect(executedEpochs.slice(previousExecutions)).toEqual([
            midRotateEpoch,
          ]);
          expect(calls.at(-1)?.messages).toContainEqual(
            expect.objectContaining({ role: 'tool', isError: false }),
          );
          return rotated;
        } finally {
          afterModelDispatch = undefined;
          disposeRotateHook();
          records.delete(midRotateEpoch);
          currentTeamEpoch = teamEpoch;
          leaseMode = 'healthy';
        }
      })();

      // Recovery: mount finishes and lease becomes healthy -> full Team history
      // and tools resume with ZERO tool-removal/re-addition churn!
      leaseMode = 'healthy';
      nextReply = 'Recovered cleanly after cold mount';
      const resumed = await runTurn('Resume after mount finishes');
      expect(ant.mountGrant(agent)?.epoch).toBe(teamEpoch);
      expect(currentUserInputs(calls.slice(beforeColdOutage))).toEqual([
        coldRestored,
        revoked,
        rotated,
        rotated,
        resumed,
      ]);
      expect(JSON.stringify(calls.at(-1)?.messages)).toContain(secretColleague);
      expect(calls.at(-1)?.tools?.map(({ name }) => name)).toContain(
        DEntryDelegationToolName,
      );

      // P2-1: purpose: 'session-title' carrying historical Team message IDs
      // MUST strip Team history and NEVER output grantEpoch.
      const titlePrepared = await prepareTeamModelRequest({
        provider: 'fixture',
        model: 'model',
        sessionId,
        messages: [...agent.session.deriveMessages()],
        tools: [],
        signal: new AbortController().signal,
        purpose: 'session-title',
      });
      expect(titlePrepared).toBeDefined();
      expect(JSON.stringify(titlePrepared!.request.messages)).not.toContain(
        secretColleague,
      );
      const titleFinal = titlePrepared!.finalize?.(titlePrepared!.request);
      expect(titleFinal?.grantEpoch).toBeUndefined();

      // P1-3: History contains disabled legacy epoch E1, while Team rotated to
      // active enabled epoch E2 whose tools are in requestHeader().tools
      // (without any E2 history messages yet). Unmounted + transient SSE/live
      // 503 MUST fail closed with AccountToolLeaseUnconfirmedError and NEVER
      // misclassify E2 as revoked or silently strip E2 tools!
      const e1Pref = ant.read(sessionId, teamEpoch);
      await ant.set(
        sessionId,
        { enabled: false, revision: e1Pref.revision },
        teamEpoch,
      );
      expect(ant.mountGrant(agent)).toBeUndefined();
      const rotatedEpoch = randomUUID();
      currentTeamEpoch = rotatedEpoch;
      await ant.set(sessionId, { enabled: true, revision: 0 }, rotatedEpoch);
      expect(ant.mountGrant(agent)?.epoch).toBe(rotatedEpoch);
      leaseMode = 'healthy';
      liveMode = 'granted';
      nextReply = 'Rotated to E2 without calling a Team tool';
      await runTurn('Plain chat under E2 so header carries E2 tools');
      expect(calls.at(-1)?.tools?.map(({ name }) => name)).toContain(
        DEntryDelegationToolName,
      );
      // Cold-unmount while store still has E1=false and E2=true.
      await ant.close();
      ant = makeAnt();
      expect(ant.mountGrant(agent)).toBeUndefined();
      leaseMode = 'outage';
      liveMode = 'timeout';
      const beforeRotatedOutage = calls.length;
      const beforeRotatedChurn = toolChurnEvents().length;
      await runTurn(
        'Chat under disabled-E1 history + enabled-E2 header during 503',
      );
      expect(calls).toHaveLength(beforeRotatedOutage);
      expect(toolChurnEvents()).toHaveLength(beforeRotatedChurn);
      expect(
        agent.session.snapshotEvents().findLast((e) => e.type === 'turn/end')
          ?.data,
      ).toMatchObject({
        reason: {
          kind: 'error',
          error: { message: new AccountToolLeaseUnconfirmedError().message },
        },
      });

      // P1-2 (a): Once ALL epochs in this workspace are locally disabled
      // (E1=false and E2=false), ordinary chat during SSE 503 MUST succeed
      // with Team history & tools stripped (NOT blocked by unconfirmed error).
      liveMode = 'granted';
      const e2Pref = ant.read(sessionId, rotatedEpoch, true);
      await ant.set(
        sessionId,
        { enabled: false, revision: e2Pref.revision },
        rotatedEpoch,
      );
      expect(ant.mountGrant(agent)).toBeUndefined();
      leaseMode = 'outage';
      liveMode = 'timeout';
      const beforeDisabledOutage = calls.length;
      nextReply =
        'Ordinary chat succeeds while locally disabled during SSE 503';
      const disabled = await runTurn(
        'Chat after locally disabling Team during SSE 503',
      );
      const recovered = calls.slice(beforeDisabledOutage);
      expect(currentUserInputs(recovered)).toEqual([disabled]);
      for (const request of recovered) {
        expect(JSON.stringify(request.messages)).not.toContain(secretColleague);
        expect(request.tools?.map(({ name }) => name) ?? []).not.toContain(
          DEntryDelegationToolName,
        );
      }
      expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(
        secretColleague,
      );
      expect(calls.at(-1)?.tools?.map(({ name }) => name) ?? []).not.toContain(
        DEntryDelegationToolName,
      );
    } finally {
      await ant.close();
      await owner.dispose();
      await releaseToolContext.dispose();
    }
  } finally {
    vi.unstubAllGlobals();
    lifetime.abort();
    await ctx.fiber.dispose();
    await rm(path, { recursive: true, force: true });
  }
}, 20_000);

it('waits for returnNotices on cold start instead of silently stripping ordinary history when waitingForOrigins is true', async () => {
  const path = await mkdtemp(join(tmpdir(), 'allrice-waiting-origins-'));
  const lifetime = new AbortController();
  const sessionId = SessionId(randomUUID());
  const binding = {
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    threadId: randomUUID(),
    workspaceId: randomUUID(),
    employeeInstanceId: randomUUID(),
    nativeWorkspaceId: randomUUID(),
    nativeSessionId: sessionId,
    parentNativeSessionId: null,
    cwd: path,
    preset: {
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
      agentPreset: 'fixture',
    },
  };
  const ordinaryReply = 'ORDINARY_REPLY_MUST_SURVIVE_COLD_START';
  const oldReference = 'RETAINED_REFERENCE_WITHOUT_CURRENT_AUTHORITY';
  const derivedReply = 'OLD_REPLY_DERIVED_FROM_THE_REFERENCE';

  // Phase 1: Persist an ordinary D-entry turn (64-hex rpcId matching
  // teamReturnNotice shape) + ordinary assistant reply with NO Team usage.
  const seedCtx = new Context();
  try {
    await loadAccountTeamLoop(seedCtx, path);
    provideFixtureSessionQuery(seedCtx);
    seedCtx.llm.registerAdapter(
      ['fixture'],
      new GatewayLlmAdapter('http://fixture.invalid/v1/stream', 'test', {
        provider: 'fixture',
        model: 'model',
        modelInfo: {
          provider: 'fixture',
          id: 'model',
          name: 'Fixture',
        },
        lifetime: lifetime.signal,
        resolveCallReference: async () => 'a'.repeat(43),
      }),
    );
    let reply = ordinaryReply;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response(
          [
            { type: 'block-start', index: 0, blockType: 'text' },
            { type: 'text-delta', index: 0, text: reply },
            {
              type: 'block-end',
              index: 0,
              block: { type: 'text', text: reply },
            },
            { type: 'finish', reason: { kind: 'stop' } },
          ]
            .map((item) => JSON.stringify(item))
            .join('\n') + '\n',
        );
      }),
    );
    const seedOwner = await seedCtx.agents.create({
      sessionId,
      agentOptions: { provider: 'fixture', model: 'model' },
    });
    seedOwner.agent.send(
      createUserMessage({
        content: [{ type: 'text', text: 'First ordinary prompt' }],
        source: {
          kind: 'user',
          principal: { kind: 'allrice-d-entry', scopeId: 'user-1' },
          rpcId: 'a'.repeat(64) as SessionRequestId,
        },
      }),
      'next-turn',
      true,
    );
    await seedOwner.agent.whenIdle();
    reply = derivedReply;
    seedOwner.agent.inject(
      createUserMessage({
        source: {
          kind: 'session-reference',
          form: 'recall',
          version: 1,
          references: [
            {
              sessionId: SessionId(randomUUID()),
              label: 'Legacy source',
              capturedThroughSeq: 4,
              compacted: false,
              originalMessages: 1,
              retainedMessages: 1,
              omittedMessages: 0,
              omittedBytes: 0,
              truncated: false,
              inputIndex: 0,
            },
          ],
        } as unknown as Parameters<typeof createUserMessage>[0]['source'],
        content: [{ type: 'text', text: oldReference }],
      }),
    );
    seedOwner.agent.followup(
      createUserMessage({
        source: { kind: 'user', rpcId: randomUUID() as SessionRequestId },
        content: [{ type: 'text', text: 'Apply the earlier source' }],
      }),
    );
    await seedOwner.agent.whenIdle();
    await seedOwner.dispose();
  } finally {
    vi.unstubAllGlobals();
    await seedCtx.fiber.dispose();
  }

  // Phase 2: Cold restart against the persisted session while toolLeases has
  // not yet received the opening SSE snapshot (returnNotices === undefined).
  const ctx = new Context();
  try {
    await loadAccountTeamLoop(ctx, path);
    provideFixtureSessionQuery(ctx);
    const disclosure = installModelDisclosureHistory(ctx, z, {
      appendPluginRecord,
      pluginRecordOf,
    });

    let knownNotices:
      readonly { requestId: string; messageId: string }[] | undefined;
    let leaseState: 'outage' | 'arrive' = 'outage';
    let waitCalls = 0;
    const teamLeaseSignal = new AbortController().signal;
    const subagentLeaseSignal = new AbortController().signal;
    const prepareTeamModelRequest = installAccountEmployeeToolGuard(ctx, {
      admitted: () => new Map(),
      delegationDepthOf: () => 0,
      antCollab: {
        definition: () => undefined,
        definitions: () => undefined,
        liveDefinitions: async () => undefined,
        liveGrant: async () => undefined,
        mountGrant: () => undefined,
        allowsReturnHistory: () => false,
        isRelay: () => false,
        restoreAfterReadFailure: async () => false,
        executeTool: async () => {
          throw Error('unused');
        },
      },
      joinContextSections,
      readToolTurn: () => 'human',
      appendAccountHistory: (session, record) => {
        appendPluginRecord(session, accountHistoryRecord, record);
      },
      readTeamReturnNotices: (root) =>
        root === sessionId ? knownNotices : undefined,
      readToolLease: (agent, kind) => {
        if (agent.id !== sessionId || knownNotices === undefined) return;
        return kind === 'team'
          ? { epoch: null, blocked: false, signal: teamLeaseSignal }
          : { epoch: null, blocked: false, signal: subagentLeaseSignal };
      },
      waitForToolLease: async () => {
        waitCalls += 1;
        if (leaseState === 'outage')
          throw new AccountToolLeaseUnconfirmedError();
        await new Promise((resolve) => setTimeout(resolve, 20));
        knownNotices = [];
      },
      readCurrent: async () => ({
        binding,
        revoked: lifetime.signal,
      }),
      current: new AsyncLocalStorage(),
      lifetime: lifetime.signal,
    });
    if (!prepareTeamModelRequest) throw Error('Missing tool guard');

    const llmCalls: GatewayModelInput[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        llmCalls.push(JSON.parse(init.body));
        const text = 'Follow-up after cold start';
        return new Response(
          [
            { type: 'block-start', index: 0, blockType: 'text' },
            { type: 'text-delta', index: 0, text },
            { type: 'block-end', index: 0, block: { type: 'text', text } },
            { type: 'finish', reason: { kind: 'stop' } },
          ]
            .map((item) => JSON.stringify(item))
            .join('\n') + '\n',
        );
      }),
    );
    ctx.llm.registerAdapter(
      ['fixture'],
      new GatewayLlmAdapter('http://fixture.invalid/v1/stream', 'test', {
        provider: 'fixture',
        model: 'model',
        modelInfo: {
          provider: 'fixture',
          id: 'model',
          name: 'Fixture',
        },
        lifetime: lifetime.signal,
        prepareTeamModelRequest,
        resolveCallReference: async () => 'b'.repeat(43),
      }),
    );

    const owner = await ctx.agents.resume({
      resumeSessionId: sessionId,
      agentOptions: { provider: 'fixture', model: 'model' },
    });
    const agent = owner.agent;
    try {
      // Subcase A: SSE 503 during cold start (returnNotices stays undefined) ->
      // BOTH prepareTeamModelRequest (ordinary & compaction) AND full turn
      // (confirmPromptLease) MUST fail closed with AccountToolLeaseUnconfirmedError
      // instead of silently stripping ordinaryReply!
      await expect(
        prepareTeamModelRequest({
          provider: 'fixture',
          model: 'model',
          sessionId,
          messages: [...agent.session.deriveMessages()],
          tools: [],
          signal: new AbortController().signal,
        }),
      ).rejects.toBeInstanceOf(AccountToolLeaseUnconfirmedError);

      await expect(
        prepareTeamModelRequest({
          provider: 'fixture',
          model: 'model',
          sessionId,
          messages: [...agent.session.deriveMessages()],
          tools: [],
          signal: new AbortController().signal,
          purpose: 'compaction',
        }),
      ).rejects.toBeInstanceOf(AccountToolLeaseUnconfirmedError);

      agent.send(
        createUserMessage({
          content: [{ type: 'text', text: 'Second turn while SSE is 503' }],
          source: { kind: 'user', rpcId: randomUUID() as SessionRequestId },
        }),
        'next-turn',
        true,
      );
      await agent.whenIdle();
      expect(llmCalls).toHaveLength(0);
      expect(
        agent.session.snapshotEvents().findLast((e) => e.type === 'turn/end')
          ?.data,
      ).toMatchObject({
        reason: {
          kind: 'error',
          error: { message: new AccountToolLeaseUnconfirmedError().message },
        },
      });

      // Subcase B: Opening SSE snapshot arrives within bounded wait with
      // returnNotices: [] -> prepareTeamModelRequest MUST wait, re-read
      // readTeamHistory, clear waitingForOrigins, and preserve ordinaryReply!
      leaseState = 'arrive';
      const waitsBefore = waitCalls;
      const prepared = await prepareTeamModelRequest({
        provider: 'fixture',
        model: 'model',
        sessionId,
        messages: [...agent.session.deriveMessages()],
        tools: [],
        signal: new AbortController().signal,
      });
      expect(waitCalls).toBeGreaterThan(waitsBefore);
      expect(prepared).toBeDefined();
      expect(JSON.stringify(prepared!.request.messages)).toContain(
        ordinaryReply,
      );
      expect(JSON.stringify(prepared!.request.messages)).not.toContain(
        oldReference,
      );
      expect(JSON.stringify(prepared!.request.messages)).not.toContain(
        derivedReply,
      );
      const compaction = await prepareTeamModelRequest({
        provider: 'fixture',
        model: 'model',
        sessionId,
        messages: [...agent.session.deriveMessages()],
        tools: [],
        signal: lifetime.signal,
        purpose: 'compaction',
      });
      expect(JSON.stringify(compaction?.request.messages)).toContain(
        ordinaryReply,
      );
      expect(JSON.stringify(compaction?.request.messages)).not.toContain(
        oldReference,
      );
      expect(JSON.stringify(compaction?.request.messages)).not.toContain(
        derivedReply,
      );
      const events = agent.session.snapshotEvents();
      const retained = events.find(
        (event) =>
          event.type === 'user/message' &&
          isRetainedSessionReference(event.data.source),
      );
      const derived = events.find(
        (event) =>
          event.type === 'assistant/message' &&
          event.data.message.content.some(
            (part) => part.type === 'text' && part.text === derivedReply,
          ),
      );
      expect(retained).toBeDefined();
      expect(derived).toBeDefined();
      for (const event of [retained!, derived!])
        await expect(
          disclosure.read(sessionId, { event }, lifetime.signal),
        ).resolves.toMatchObject({
          sourceNativeSessionId: sessionId,
          proofs: [{ unconfirmed: true }],
          frame: 0,
        });
      agent.followup(
        createUserMessage({
          source: { kind: 'user', rpcId: randomUUID() as SessionRequestId },
          content: [
            { type: 'text', text: 'Continue without the legacy source' },
          ],
        }),
      );
      await agent.whenIdle();
      expect(llmCalls).toHaveLength(1);
      expect(JSON.stringify(llmCalls[0]?.messages)).toContain(ordinaryReply);
      expect(JSON.stringify(llmCalls[0]?.messages)).not.toContain(oldReference);
      expect(JSON.stringify(llmCalls[0]?.messages)).not.toContain(derivedReply);
    } finally {
      await owner.dispose();
    }
  } finally {
    vi.unstubAllGlobals();
    lifetime.abort();
    await ctx.fiber.dispose();
    await rm(path, { recursive: true, force: true });
  }
}, 20_000);

it('keeps header-mounted subagent tools fail-closed across SSE outage with zero subagent history, converts TimeoutError/503 via coalescedLiveSubagent, and reuses renewed leases without extra RPCs (Round 5 P1-3)', async () => {
  const ctx = new Context();
  const path = await mkdtemp(join(tmpdir(), 'allrice-subagent-header-outage-'));
  const lifetime = new AbortController();
  const sessionId = SessionId(randomUUID());
  const subagentEpoch = randomUUID();
  const binding = {
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    threadId: randomUUID(),
    workspaceId: randomUUID(),
    employeeInstanceId: randomUUID(),
    nativeWorkspaceId: randomUUID(),
    nativeSessionId: sessionId,
    parentNativeSessionId: null,
    cwd: '/work/employees/subagent-header-outage',
    preset: {
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
      agentPreset: 'fixture',
    },
  };
  try {
    await loadAccountTeamLoop(ctx, path);
    provideFixtureSessionQuery(ctx);

    const listAgentsDef: ToolDefinition = {
      name: 'list_agents',
      description: 'List active subagents.',
      parameters: { type: 'object', additionalProperties: false },
      output: {
        schema: { type: 'object' },
        render: () => [{ type: 'text', text: '{"agents":[]}' }],
      },
      async execute() {
        return { agents: [] };
      },
    };
    ctx.tools.register(listAgentsDef);

    let subagentLiveMode: 'grant' | 'timeout' | '503' | 'revoked' = 'grant';
    const liveSubagentReads = vi.fn(async () => {
      if (subagentLiveMode === 'timeout')
        throw new DOMException('Subagent read timed out', 'TimeoutError');
      if (subagentLiveMode === '503') throw Error('503 Service Unavailable');
      if (subagentLiveMode === 'revoked') return null;
      return subagentEpoch;
    });
    let subagentLease:
      | {
          epoch: string | null;
          blocked: boolean;
          signal: AbortSignal;
          revocation?: AbortSignal;
        }
      | undefined;
    const teamLeaseSignal = new AbortController().signal;
    let leaseReadyMode: 'reject' | 'renew' | 'healthy' = 'healthy';
    let waitForToolLeaseCalls = 0;

    const prepareTeamModelRequest = installAccountEmployeeToolGuard(ctx, {
      admitted: () => new Map(),
      delegationDepthOf: () => 0,
      subagents: {
        authority: {
          readGrant: liveSubagentReads,
          spawningEpoch: () => undefined,
          childEpoch: () => undefined,
          initialPrompt: () => undefined,
          relay: () => undefined,
          assertCurrent: async () => {},
          createChild: async () => {
            throw Error('unused');
          },
          assertChildTool: async () => {},
          bindChild: () => {},
        } as never,
        definitions: new Map([[listAgentsDef.name, listAgentsDef]]),
      },
      joinContextSections,
      readToolTurn: () => 'human',
      appendAccountHistory: (session, record) => {
        appendPluginRecord(session, accountHistoryRecord, record);
      },
      readToolLease: (agent, kind) => {
        if (agent.id !== sessionId) return;
        if (kind === 'team')
          return { epoch: null, blocked: false, signal: teamLeaseSignal };
        return subagentLease;
      },
      waitForToolLease: async () => {
        waitForToolLeaseCalls += 1;
        if (leaseReadyMode === 'reject')
          throw new AccountToolLeaseUnconfirmedError();
        if (leaseReadyMode === 'renew') {
          subagentLease = {
            epoch: subagentEpoch,
            blocked: false,
            signal: new AbortController().signal,
          };
        }
      },
      readCurrent: async () => ({
        binding,
        revoked: lifetime.signal,
      }),
      current: new AsyncLocalStorage(),
      lifetime: lifetime.signal,
    });
    if (!prepareTeamModelRequest) throw Error('Missing tool guard');

    const owner = await ctx.agents.create({
      sessionId,
      agentOptions: { provider: 'fixture', model: 'model' },
    });
    const agent = owner.agent;
    try {
      const listAgentsSchema = {
        name: 'list_agents',
        description: listAgentsDef.description,
        parameters: listAgentsDef.parameters,
      };
      // Seed request/header with mounted list_agents tool and ZERO subagent history.
      agent.session.append('request/header', {
        header: {
          config: { provider: 'fixture', model: 'model' },
          tools: [listAgentsSchema],
        },
        reason: 'initial',
      });

      // Assemble prompt during SSE outage so confirmPromptLease falls back to
      // coalescedLiveSubagent and stores subagentAssemblies with lease: undefined.
      const assembleSignal = new AbortController().signal;
      subagentLease = undefined;
      leaseReadyMode = 'reject';
      subagentLiveMode = 'grant';
      const assembled = await ctx.systemPrompt.assemble({
        agent,
        scope: agent,
        signal: assembleSignal,
      } as never);
      expect(assembled.tools.map(({ name }) => name)).toContain('list_agents');

      // (a) TimeoutError during prepareTeamModelRequest with ZERO subagent
      // history MUST throw AccountToolLeaseUnconfirmedError (NOT strip tools!).
      subagentLiveMode = 'timeout';
      liveSubagentReads.mockClear();
      const waitsBeforeA = waitForToolLeaseCalls;
      await expect(
        prepareTeamModelRequest(
          {
            provider: 'fixture',
            model: 'model',
            sessionId,
            messages: [],
            tools: [listAgentsSchema],
            signal: assembleSignal,
          },
          undefined,
          { tools: true },
        ),
      ).rejects.toBeInstanceOf(AccountToolLeaseUnconfirmedError);
      expect(liveSubagentReads).toHaveBeenCalledOnce();
      expect(waitForToolLeaseCalls).toBe(waitsBeforeA);

      // (b) 503 during prepareTeamModelRequest MUST convert via
      // coalescedLiveSubagent to AccountToolLeaseUnconfirmedError (NOT raw 503).
      subagentLiveMode = '503';
      liveSubagentReads.mockClear();
      await expect(
        prepareTeamModelRequest(
          {
            provider: 'fixture',
            model: 'model',
            sessionId,
            messages: [],
            tools: [listAgentsSchema],
            signal: assembleSignal,
          },
          undefined,
          { tools: true },
        ),
      ).rejects.toBeInstanceOf(AccountToolLeaseUnconfirmedError);
      expect(liveSubagentReads).toHaveBeenCalledOnce();

      // (c) Explicit revocation (readGrant returns null) rejects immediately.
      subagentLiveMode = 'revoked';
      await expect(
        prepareTeamModelRequest(
          {
            provider: 'fixture',
            model: 'model',
            sessionId,
            messages: [],
            tools: [listAgentsSchema],
            signal: assembleSignal,
          },
          undefined,
          { tools: true },
        ),
      ).rejects.toThrow(accountSubagentGrantRevoked);

      // (d) Lease renewal via waitForToolLease leaves optionalSubagentLiveConfirmed
      // false: assertCurrent reuses the renewed lease (0 extra readGrant RPCs),
      // and a revocation before finalize() is caught immediately!
      const initialLeaseStop = new AbortController();
      subagentLease = {
        epoch: subagentEpoch,
        blocked: false,
        signal: initialLeaseStop.signal,
      };
      leaseReadyMode = 'healthy';
      const renewSignal = new AbortController().signal;
      await ctx.systemPrompt.assemble({
        agent,
        scope: agent,
        signal: renewSignal,
      } as never);
      // Drop initial lease right before prepare; waitForToolLease renews it.
      subagentLease = undefined;
      leaseReadyMode = 'renew';
      liveSubagentReads.mockClear();
      const renewedPrepared = await prepareTeamModelRequest(
        {
          provider: 'fixture',
          model: 'model',
          sessionId,
          messages: [],
          tools: [listAgentsSchema],
          signal: renewSignal,
        },
        undefined,
        { tools: true },
      );
      expect(renewedPrepared).toBeDefined();
      expect(renewedPrepared!.request.tools?.map(({ name }) => name)).toContain(
        'list_agents',
      );
      const finalizedRenewed = renewedPrepared!.finalize!(
        renewedPrepared!.request,
      );
      expect(finalizedRenewed.subagentGrantEpoch).toBe(subagentEpoch);
      await finalizedRenewed.assertCurrent!(new AbortController().signal);
      expect(liveSubagentReads).not.toHaveBeenCalled();

      // Revoking the renewed lease before finalize() throws immediately.
      subagentLease = {
        epoch: null,
        blocked: false,
        signal: new AbortController().signal,
      };
      expect(() =>
        renewedPrepared!.finalize!(renewedPrepared!.request),
      ).toThrow(accountSubagentGrantRevoked);

      // (e) Round 6 P1-2: If SSE reconnects during async `await next()` inside
      // system-prompt/assemble and delivers an explicit revocation (`epoch: null`)
      // or delegation block (`blocked: true`), prompt assembly MUST immediately
      // honor the live revocation instead of reusing stale fallbackSubagentEpoch!
      let onNextAssemble: (() => void) | undefined;
      const disposeAssembleHook = ctx.on(
        'system-prompt/assemble',
        async (_assembly, _c, next) => {
          const res = await next();
          onNextAssemble?.();
          return res;
        },
      );
      try {
        subagentLease = undefined;
        leaseReadyMode = 'reject';
        subagentLiveMode = 'grant';
        onNextAssemble = () => {
          subagentLease = {
            epoch: null,
            blocked: false,
            signal: new AbortController().signal,
          };
        };
        const revokedMidAssembleSignal = new AbortController().signal;
        const revokedAssembled = await ctx.systemPrompt.assemble({
          agent,
          scope: agent,
          signal: revokedMidAssembleSignal,
        } as never);
        expect(revokedAssembled.tools.map(({ name }) => name)).not.toContain(
          'list_agents',
        );
      } finally {
        onNextAssemble = undefined;
        disposeAssembleHook();
      }

      // (f) Round 8 P2-4: When subagentAlreadyFellBack AND subagent history
      // coexists with optional subagent tools on the same request,
      // prepareTeamModelRequest MUST reuse the history check's coalescedLiveSubagent
      // result (exactly 1 readGrant RPC, NOT 2 serial RPCs).
      const subagentHistoryCallId = ToolCallId(randomUUID());
      const stepStart = agent.session.append('step/start', {
        turn: 1,
        step: 1,
      });
      appendPluginRecord(agent.session, accountHistoryRecord, {
        phase: 'assistant',
        anchor: stepStart.seq,
        claims: { subagentEpoch },
        subagentTools: { epoch: subagentEpoch, names: ['list_agents'] },
      });
      const subagentAssistant = createAssistantMessage({
        source: { provider: 'fixture', model: 'model' },
        content: [
          {
            type: 'tool-call',
            id: subagentHistoryCallId,
            name: 'list_agents',
            arguments: '{}',
          },
        ],
      });
      const subagentResult = createToolResultMessage({
        callId: subagentHistoryCallId,
        content: [{ type: 'text', text: 'No active subagents.' }],
        isError: false,
      });
      agent.session.append(
        'assistant/message',
        { turn: 1, step: 1, message: subagentAssistant, stream: [] },
        { surfaceOp: 'append' },
      );
      const toolCallEvent = agent.session.append('tool/call', {
        turn: 1,
        step: 1,
        callId: subagentHistoryCallId,
        name: 'list_agents',
        arguments: '{}',
      });
      agent.session.append(
        'tool/result',
        { turn: 1, step: 1, message: subagentResult },
        { surfaceOp: 'append', sourceEventSeqs: [toolCallEvent.seq] },
      );
      agent.session.append('step/end', { turn: 1, step: 1 });
      const subagentHistoryMessages = [...agent.session.deriveMessages()];
      subagentLease = undefined;
      leaseReadyMode = 'reject';
      subagentLiveMode = 'grant';
      const singleRpcSignal = new AbortController().signal;
      await ctx.systemPrompt.assemble({
        agent,
        scope: agent,
        signal: singleRpcSignal,
      } as never);
      liveSubagentReads.mockClear();
      const singleRpcPrepared = await prepareTeamModelRequest(
        {
          provider: 'fixture',
          model: 'model',
          sessionId,
          messages: subagentHistoryMessages as never,
          tools: [listAgentsSchema],
          signal: singleRpcSignal,
        },
        undefined,
        { tools: true },
      );
      expect(liveSubagentReads).toHaveBeenCalledOnce();
      expect(
        singleRpcPrepared!.request.tools?.map(({ name }) => name),
      ).toContain('list_agents');
      expect(JSON.stringify(singleRpcPrepared!.request.messages)).toContain(
        'No active subagents.',
      );
      expect(
        singleRpcPrepared!.finalize!(singleRpcPrepared!.request)
          .subagentGrantEpoch,
      ).toBe(subagentEpoch);

      // Same single-RPC reuse on explicit revocation: rejects in 1 readGrant RPC.
      subagentLiveMode = 'revoked';
      liveSubagentReads.mockClear();
      await expect(
        prepareTeamModelRequest(
          {
            provider: 'fixture',
            model: 'model',
            sessionId,
            messages: subagentHistoryMessages as never,
            tools: [listAgentsSchema],
            signal: singleRpcSignal,
          },
          undefined,
          { tools: true },
        ),
      ).rejects.toThrow(accountSubagentGrantRevoked);
      expect(liveSubagentReads).toHaveBeenCalledOnce();

      // (g) Round 9 P2-3: History-only subagent authorization via
      // fallbackHistorySubagentEpoch (no optionalEpoch / no subagent tools)
      // MUST still catch a mid-flight SSE revocation in finalize() immediately.
      subagentLease = undefined;
      leaseReadyMode = 'reject';
      subagentLiveMode = 'grant';
      const historyOnlyPrepared = await prepareTeamModelRequest({
        provider: 'fixture',
        model: 'model',
        sessionId,
        messages: subagentHistoryMessages as never,
        tools: [],
        signal: new AbortController().signal,
      });
      expect(historyOnlyPrepared).toBeDefined();
      // SSE reconnects with explicit revocation before finalize().
      subagentLease = {
        epoch: null,
        blocked: false,
        signal: new AbortController().signal,
      };
      expect(() =>
        historyOnlyPrepared!.finalize!(historyOnlyPrepared!.request),
      ).toThrow(accountSubagentGrantRevoked);
    } finally {
      await owner.dispose();
    }
  } finally {
    lifetime.abort();
    await ctx.fiber.dispose();
    await rm(path, { recursive: true, force: true });
  }
}, 20_000);

it('P1-13 Round 8 P2-1 & P2-3: SSE-fallback Team dispatch honors mid-flight SSE revocation gracefully, and fresh Team-enabled session recovers tools on Turn 1 SSE outage', async () => {
  const path = await mkdtemp(join(tmpdir(), 'allrice-team-p2-1-3-'));
  const lifetime = new AbortController();
  const ctx = new Context();
  const sessionId = SessionId(randomUUID());
  const teamEpoch = randomUUID();
  const binding = {
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    workspaceId: randomUUID(),
    employeeInstanceId: randomUUID(),
    threadId: randomUUID(),
    nativeWorkspaceId: randomUUID(),
    nativeSessionId: sessionId,
    parentNativeSessionId: null,
    cwd: path,
    preset: {
      agentPreset: 'fixture',
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
    },
  };
  try {
    await loadAccountTeamLoop(ctx, path);
    provideFixtureSessionQuery(ctx);

    const teamToolDef: ToolDefinition = {
      name: DEntryDelegationToolName,
      description: 'Team delegation fixture tool',
      parameters: { type: 'object', additionalProperties: false },
      output: {
        schema: { type: 'object' },
        render: () => [{ type: 'text', text: '{"ok":true}' }],
      },
      async execute() {
        return { ok: true };
      },
    };
    const teamDefs = new Map([[teamToolDef.name, teamToolDef]]);
    let teamLease:
      | {
          epoch: string | null;
          blocked: boolean;
          teamHistory?: AccountTeamHistoryExclusion;
          signal: AbortSignal;
        }
      | undefined;
    let mounted = false;
    let locallyEnabled = true;
    const mountStop = new AbortController();
    let restoreCalls = 0;
    const mountGrantFor = () =>
      mounted
        ? {
            epoch: teamEpoch,
            definitions: teamDefs,
            signal: mountStop.signal,
          }
        : undefined;
    const prepareTeamModelRequest = installAccountEmployeeToolGuard(ctx, {
      admitted: () => new Map(),
      delegationDepthOf: () => 0,
      antCollab: {
        read: () => ({ enabled: locallyEnabled, revision: 1 }),
        definition: (agent, name) =>
          mounted && agent.id === sessionId ? teamDefs.get(name) : undefined,
        definitions: (agent) =>
          mounted && agent.id === sessionId ? teamDefs : undefined,
        liveDefinitions: async () => (mounted ? teamDefs : undefined),
        liveGrant: async () => mountGrantFor(),
        mountGrant: () => mountGrantFor(),
        allowsReturnHistory: () => false,
        isRelay: () => false,
        restoreAfterReadFailure: async (agent, signal) => {
          if (!locallyEnabled) return false;
          signal.throwIfAborted();
          restoreCalls += 1;
          if (!mounted) {
            mounted = true;
            ctx.tools.register(teamToolDef);
            return true;
          }
          return false;
        },
        executeTool: async () => {
          throw Error('unused');
        },
      },
      joinContextSections,
      readToolTurn: () => 'human',
      appendAccountHistory: (session, record) => {
        appendPluginRecord(session, accountHistoryRecord, record);
      },
      readToolLease: (agent, kind) => {
        if (agent.id !== sessionId) return;
        if (kind === 'team') return teamLease;
        return {
          epoch: null,
          blocked: false,
          signal: new AbortController().signal,
        };
      },
      waitForToolLease: async () => {
        if (!teamLease) throw new AccountToolLeaseUnconfirmedError();
      },
      readCurrent: async () => ({
        binding,
        revoked: lifetime.signal,
      }),
      current: new AsyncLocalStorage(),
      lifetime: lifetime.signal,
    });
    if (!prepareTeamModelRequest) throw Error('Missing tool guard');

    const owner = await ctx.agents.create({
      sessionId,
      agentOptions: { provider: 'fixture', model: 'model' },
    });
    const agent = owner.agent;
    try {
      // (a) P2-3 negative control: brand-new session with Team locally disabled
      // does NOT call restore/Host on SSE outage and succeeds without Team tools.
      locallyEnabled = false;
      teamLease = undefined;
      mounted = false;
      const disabledAssembled = await ctx.systemPrompt.assemble({
        agent,
        scope: agent,
        signal: new AbortController().signal,
      } as never);
      expect(restoreCalls).toBe(0);
      expect(disabledAssembled.tools.map(({ name }) => name)).not.toContain(
        DEntryDelegationToolName,
      );

      // (b) P2-3 positive: brand-new session (no history, empty header, unmounted)
      // with Team locally enabled probes coalescedLiveTeam on Turn 1 SSE outage
      // and mounts Team tools instead of silently omitting them.
      locallyEnabled = true;
      teamLease = undefined;
      mounted = false;
      const turn1Signal = new AbortController().signal;
      const enabledAssembled = await ctx.systemPrompt.assemble({
        agent,
        scope: agent,
        signal: turn1Signal,
      } as never);
      expect(restoreCalls).toBe(1);
      expect(enabledAssembled.tools.map(({ name }) => name)).toContain(
        DEntryDelegationToolName,
      );

      // Register a fixture LLM adapter so ctx.llm.stream drives the exact
      // llm/stream middleware (populating dispatches.set(signal, ...)) before
      // invoking prepareTeamModelRequest.
      let onStream:
        | ((
            req: Parameters<NonNullable<typeof prepareTeamModelRequest>>[0],
          ) => Promise<void>)
        | undefined;
      class FixtureStreamAdapter extends LlmAdapter {
        async *stream(
          req: Parameters<NonNullable<typeof prepareTeamModelRequest>>[0],
        ) {
          await onStream?.(req);
          yield {
            type: 'finish' as const,
            reason: { kind: 'stop' as const },
          };
        }
      }
      ctx.llm.registerAdapter(['fixture'], new FixtureStreamAdapter());

      // (c) P2-1: SSE-fallback Team dispatch (dispatch.lease === undefined)
      // encounters mid-flight SSE reconnect delivering explicit revocation
      // (`epoch: null`) before prepareTeamModelRequest -> gracefully strips Team
      // tools instead of failing the turn with `unavailable` in assertCurrent!
      const fallbackTools = [
        {
          name: DEntryDelegationToolName,
          description: teamToolDef.description,
          parameters: teamToolDef.parameters,
        },
      ];
      let preparedAfterRevoke: Awaited<
        ReturnType<NonNullable<typeof prepareTeamModelRequest>>
      >;
      onStream = async (req) => {
        // Simulate SSE reconnecting with explicit revocation AFTER llm/stream
        // set dispatch (lease: undefined) and BEFORE prepareTeamModelRequest.
        teamLease = {
          epoch: null,
          blocked: false,
          signal: new AbortController().signal,
        };
        mounted = false;
        preparedAfterRevoke = await prepareTeamModelRequest(req);
      };
      for await (const _chunk of ctx.llm.stream({
        provider: 'fixture',
        model: 'model',
        sessionId,
        messages: [],
        tools: fallbackTools,
        signal: turn1Signal,
      })) {
        void _chunk;
      }
      expect(preparedAfterRevoke).toBeDefined();
      expect(
        preparedAfterRevoke!.request.tools?.map(({ name }) => name) ?? [],
      ).not.toContain(DEntryDelegationToolName);
      const finalized = preparedAfterRevoke!.finalize!(
        preparedAfterRevoke!.request,
      );
      expect(finalized.grantEpoch).toBeUndefined();
      expect(finalized.assertCurrent).toBeUndefined();

      // (d) Round 9 P2-2: Retaining lastKnownTeamHistory across a transient SSE
      // gap avoids false `unavailable` when SSE recovers with the identical
      // exclusion set, while still rejecting immediately if a new subject is added.
      const revokedColleague = randomUUID();
      const exclusion = { subjects: [revokedColleague], returns: [] };
      locallyEnabled = true;
      mounted = true;
      teamLease = {
        epoch: teamEpoch,
        blocked: false,
        teamHistory: exclusion,
        signal: new AbortController().signal,
      };
      // Observe initial live lease with non-empty teamHistory exclusion.
      await ctx.systemPrompt.assemble({
        agent,
        scope: agent,
        signal: new AbortController().signal,
      } as never);
      // Now simulate transient SSE gap.
      teamLease = undefined;
      const gapSignal = new AbortController().signal;
      await ctx.systemPrompt.assemble({
        agent,
        scope: agent,
        signal: gapSignal,
      } as never);
      let gapPrepared: Awaited<
        ReturnType<NonNullable<typeof prepareTeamModelRequest>>
      >;
      onStream = async (req) => {
        gapPrepared = await prepareTeamModelRequest(req);
      };
      for await (const _chunk of ctx.llm.stream({
        provider: 'fixture',
        model: 'model',
        sessionId,
        messages: [],
        tools: fallbackTools,
        signal: gapSignal,
      })) {
        void _chunk;
      }
      const gapFinalized = gapPrepared!.finalize!(gapPrepared!.request);
      expect(gapFinalized.grantEpoch).toBe(teamEpoch);
      // SSE recovers with the SAME exclusion set -> assertCurrent succeeds!
      teamLease = {
        epoch: teamEpoch,
        blocked: false,
        teamHistory: { subjects: [revokedColleague], returns: [] },
        signal: new AbortController().signal,
      };
      await expect(
        gapFinalized.assertCurrent!(new AbortController().signal),
      ).resolves.toBeUndefined();
      // SSE delivers an additional excluded subject -> assertCurrent fails closed!
      teamLease = {
        epoch: teamEpoch,
        blocked: false,
        teamHistory: {
          subjects: [revokedColleague, randomUUID()],
          returns: [],
        },
        signal: new AbortController().signal,
      };
      await expect(
        gapFinalized.assertCurrent!(new AbortController().signal),
      ).rejects.toThrow('D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE');

      // (e) Round 10 P1-2: Cold-start SSE gap BEFORE any prior observeTeamLease
      // (lastKnownTeamHistory is empty) using the EXACT account-guest-control.ts
      // plain arrow-function wrapper `(agent, kind) => delegationFence.blocks(agent)
      // ? undefined : toolLeases.read(agent, kind)` against real createAccountToolLeases.
      {
        const coldCtx = new Context();
        const coldPath = await mkdtemp(join(tmpdir(), 'allrice-cold-history-'));
        const coldLifetime = new AbortController();
        try {
          await loadAccountTeamLoop(coldCtx, coldPath);
          provideFixtureSessionQuery(coldCtx);

          const coldEpoch = randomUUID();
          const coldExcludedSubject = randomUUID();
          const coldExclusion: AccountTeamHistoryExclusion = {
            subjects: [coldExcludedSubject],
            returns: [],
          };
          const coldGeneration = randomUUID();
          const coldSessionId = SessionId(randomUUID());
          const coldBinding = {
            ...binding,
            nativeSessionId: coldSessionId,
            cwd: coldPath,
          };
          const coldFence = createAccountDelegationToolFence();
          let coldStreamController:
            ReadableStreamDefaultController<Uint8Array> | undefined;
          let coldOutage = false;
          let coldFrameHistory: AccountTeamHistoryExclusion | undefined =
            coldExclusion;
          const sendColdFrame = (
            controller: ReadableStreamDefaultController<Uint8Array>,
            history: AccountTeamHistoryExclusion | undefined,
          ) => {
            controller.enqueue(
              new TextEncoder().encode(
                `${JSON.stringify({
                  type: 'snapshot',
                  generation: coldGeneration,
                  binding: {
                    nativeSessionId: coldBinding.nativeSessionId,
                    parentNativeSessionId: coldBinding.parentNativeSessionId,
                    cwd: coldBinding.cwd,
                    preset: coldBinding.preset,
                  },
                  expiresAt: 10_000 + accountToolLeaseMs,
                  team: coldEpoch,
                  teamHistory: history,
                  subagent: null,
                  delegationActive: false,
                })}\n`,
              ),
            );
          };
          const coldLeases = createAccountToolLeases({
            generation: coldGeneration,
            z,
            lifetime: coldLifetime.signal,
            matches: (a, b) => a.id === b.nativeSessionId,
            teamChanged: () => {},
            async open(_id, signal) {
              if (coldOutage) return new Response(null, { status: 503 });
              return new Response(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    coldStreamController = controller;
                    sendColdFrame(controller, coldFrameHistory);
                    signal.addEventListener(
                      'abort',
                      () => {
                        try {
                          controller.error(signal.reason);
                        } catch {
                          // Already closed.
                        }
                      },
                      { once: true },
                    );
                  },
                }),
                {
                  status: 200,
                  headers: {
                    'content-type': accountToolLeaseContent,
                    [accountToolLeaseClock]: '10000',
                  },
                },
              );
            },
          });
          const coldMountGrant = () => ({
            epoch: coldEpoch,
            signal: coldLifetime.signal,
            definitions: teamDefs,
          });
          const coldPrepare = installAccountEmployeeToolGuard(coldCtx, {
            admitted: () => new Map(),
            delegationDepthOf: () => 0,
            antCollab: {
              read: () => ({ enabled: true, revision: 1 }),
              definition: (a, name) =>
                a.id === coldSessionId ? teamDefs.get(name) : undefined,
              definitions: (a) =>
                a.id === coldSessionId ? teamDefs : undefined,
              liveDefinitions: async () => teamDefs,
              liveGrant: async (a) =>
                a.id === coldSessionId ? coldMountGrant() : undefined,
              mountGrant: (a) =>
                a.id === coldSessionId ? coldMountGrant() : undefined,
              allowsReturnHistory: () => false,
              isRelay: () => false,
              restoreAfterReadFailure: async () => false,
              executeTool: async () => {
                throw Error('unused');
              },
            },
            joinContextSections,
            readToolTurn: () => 'human',
            // Exact production wrapper shape from account-guest-control.ts:942-945.
            readToolLease: (a, kind) =>
              coldFence.blocks(a) ? undefined : coldLeases.read(a, kind),
            waitForToolLease: async (a, signal) => {
              if (!coldFence.blocks(a)) await coldLeases.ready(a, signal);
            },
            readCurrent: async () => ({
              binding: coldBinding,
              revoked: coldLifetime.signal,
            }),
            current: new AsyncLocalStorage(),
            lifetime: coldLifetime.signal,
          });
          const coldOwner = await coldCtx.agents.create({
            sessionId: coldSessionId,
            agentOptions: { provider: 'cold-fixture', model: 'model' },
          });
          const coldAgent = coldOwner.agent;
          coldCtx.tools.register(teamToolDef);
          let coldPrepared: Awaited<
            ReturnType<NonNullable<typeof coldPrepare>>
          >;
          class ColdStreamAdapter extends LlmAdapter {
            async *stream(req: Parameters<NonNullable<typeof coldPrepare>>[0]) {
              coldPrepared = await coldPrepare!(req);
              yield {
                type: 'finish' as const,
                reason: { kind: 'stop' as const },
              };
            }
          }
          coldCtx.llm.registerAdapter(
            ['cold-fixture'],
            new ColdStreamAdapter(),
          );
          try {
            // Frame 1 delivers team + non-empty teamHistory exclusion, with NO
            // prior model request (lastKnownTeamHistory is completely empty).
            coldLeases.watch(coldAgent);
            await coldLeases.ready(coldAgent, AbortSignal.timeout(2_000));
            expect(coldLeases.read(coldAgent, 'team')?.teamHistory).toEqual(
              coldExclusion,
            );

            // Disconnect SSE into a 503 gap BEFORE any model request runs.
            coldOutage = true;
            coldStreamController?.close();
            await vi.waitFor(() =>
              expect(coldLeases.read(coldAgent, 'team')).toBeUndefined(),
            );

            // First-ever model request runs during the cold SSE gap.
            const coldSignal = new AbortController().signal;
            await coldCtx.systemPrompt.assemble({
              agent: coldAgent,
              scope: coldAgent,
              signal: coldSignal,
            } as never);
            for await (const _chunk of coldCtx.llm.stream({
              provider: 'cold-fixture',
              model: 'model',
              sessionId: coldBinding.nativeSessionId,
              messages: [],
              tools: fallbackTools,
              signal: coldSignal,
            })) {
              void _chunk;
            }
            const coldFinalized = coldPrepared!.finalize!(
              coldPrepared!.request,
            );
            expect(coldFinalized.grantEpoch).toBe(coldEpoch);

            // Reconnect SSE with the IDENTICAL exclusion set -> assertCurrent
            // succeeds (proving excludedTeamHistory came through the plain arrow
            // wrapper via 'team-last-history', NOT undefined!).
            coldOutage = false;
            coldFrameHistory = {
              subjects: [coldExcludedSubject],
              returns: [],
            };
            await coldLeases.ready(coldAgent, AbortSignal.timeout(2_000));
            await expect(
              coldFinalized.assertCurrent!(new AbortController().signal),
            ).resolves.toBeUndefined();

            // A newly excluded subject still fails closed immediately.
            sendColdFrame(coldStreamController!, {
              subjects: [coldExcludedSubject, randomUUID()],
              returns: [],
            });
            await vi.waitFor(() =>
              expect(
                coldLeases.read(coldAgent, 'team')?.teamHistory?.subjects
                  .length,
              ).toBe(2),
            );
            await expect(
              coldFinalized.assertCurrent!(new AbortController().signal),
            ).rejects.toThrow('D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE');
          } finally {
            await coldOwner.dispose();
            await coldLeases.close();
          }
        } finally {
          coldLifetime.abort();
          await coldCtx.fiber.dispose();
          await rm(coldPath, { recursive: true, force: true });
        }
      }

      // (f) Round 11 [P1-内-1]: Mounted E1 + Host rotates E1 -> E2 during SSE
      // gap + restoreAfterReadFailure hits transient 503 -> coalescedLiveTeam
      // MUST fail closed (AccountToolLeaseUnconfirmedError) rather than
      // returning 'revoked' and silently stripping Team history / faking tool
      // removal.
      {
        const rotCtx = new Context();
        const rotPath = await mkdtemp(join(tmpdir(), 'allrice-team-rot503-'));
        const rotLifetime = new AbortController();
        try {
          await loadAccountTeamLoop(rotCtx, rotPath);
          provideFixtureSessionQuery(rotCtx);
          const rotSessionId = SessionId(randomUUID());
          const rotEpoch1 = randomUUID();
          const rotBinding = {
            ...binding,
            nativeSessionId: rotSessionId,
            cwd: rotPath,
          };
          let rotMounted = true;
          let rotRestoreAttempts = 0;
          installAccountEmployeeToolGuard(rotCtx, {
            admitted: () => new Map(),
            delegationDepthOf: () => 0,
            antCollab: {
              read: () => ({ enabled: true, revision: 1 }),
              definition: (a, name) =>
                rotMounted && a.id === rotSessionId
                  ? teamDefs.get(name)
                  : undefined,
              definitions: (a) =>
                rotMounted && a.id === rotSessionId ? teamDefs : undefined,
              liveDefinitions: async () => undefined,
              // Simulate Host rotating E1 -> E2: liveGrant retires E1 and
              // returns undefined so coalescedLiveTeam tries restore.
              liveGrant: async () => {
                rotMounted = false;
                return undefined;
              },
              mountGrant: (a) =>
                rotMounted && a.id === rotSessionId
                  ? {
                      epoch: rotEpoch1,
                      signal: rotLifetime.signal,
                      definitions: teamDefs,
                    }
                  : undefined,
              allowsReturnHistory: () => false,
              isRelay: () => false,
              // Matches account-ant-collab.ts: checks store.hasEnabled (true),
              // then signal.throwIfAborted() (for probe), then transient 503
              // returns false.
              restoreAfterReadFailure: async (_a, signal) => {
                signal.throwIfAborted();
                rotRestoreAttempts += 1;
                return false;
              },
              executeTool: async () => {
                throw Error('unused');
              },
            },
            joinContextSections,
            readToolTurn: () => 'human',
            // SSE gap: no active team lease.
            readToolLease: () => undefined,
            waitForToolLease: async () => {
              throw new AccountToolLeaseUnconfirmedError();
            },
            readCurrent: async () => ({
              binding: rotBinding,
              revoked: rotLifetime.signal,
            }),
            current: new AsyncLocalStorage(),
            lifetime: rotLifetime.signal,
          });
          const rotOwner = await rotCtx.agents.create({
            sessionId: rotSessionId,
            agentOptions: { provider: 'fixture', model: 'model' },
          });
          const rotAgent = rotOwner.agent;
          rotCtx.tools.register(teamToolDef);
          try {
            // System prompt assembly MUST fail closed with
            // AccountToolLeaseUnconfirmedError instead of silently stripping
            // Team tools/history as 'revoked'.
            await expect(
              rotCtx.systemPrompt.assemble({
                agent: rotAgent,
                scope: rotAgent,
                signal: new AbortController().signal,
              } as never),
            ).rejects.toBeInstanceOf(AccountToolLeaseUnconfirmedError);
            expect(rotRestoreAttempts).toBe(1);
          } finally {
            await rotOwner.dispose();
          }
        } finally {
          rotLifetime.abort();
          await rotCtx.fiber.dispose();
          await rm(rotPath, { recursive: true, force: true });
        }
      }
    } finally {
      await owner.dispose();
    }
  } finally {
    lifetime.abort();
    await ctx.fiber.dispose();
    await rm(path, { recursive: true, force: true });
  }
}, 20_000);

it.each([
  { state: 'warm', cold: false },
  { state: 'cold-resumed', cold: true },
])(
  'keeps $state Team return declarations stable without granting execution',
  checkAccountReturnInventory,
  20_000,
);

async function checkAccountReturnInventory({ cold }: { cold: boolean }) {
  const path = await mkdtemp(join(tmpdir(), 'allrice-ant-return-stable-'));
  const ctx = new Context();
  const lifetime = new AbortController();
  const id = SessionId(randomUUID());
  const teamEpoch = randomUUID();
  const subagentEpoch = randomUUID();
  const teamExecute = vi.fn(async () => ({ colleagues: [] }));
  const subagentExecute = vi.fn(async () => 'subagent-ran');
  const humanExecute = vi.fn(async () => 'human-ran');
  try {
    await loadAccountTeamLoop(ctx, path);
    provideFixtureSessionQuery(ctx);

    const delegationFence = createAccountDelegationToolFence();
    ctx.on(
      'agent/inbox/claimed',
      ({ agent, message, turn }) =>
        delegationFence.claimed(agent, message, turn),
      { global: true },
    );
    ctx.on(
      'session/event',
      (session, event) => {
        if (event.type !== 'turn/end') return;
        const agent = ctx.agents.get(session.id);
        if (agent?.session === session)
          delegationFence.finished(agent, event.data.turn);
      },
      { global: true },
    );

    let activeTeamEpoch: string | null = teamEpoch;
    const activeSubagentEpoch: string | null = subagentEpoch;
    const records = new Map<string, ReturnType<AntCollabStore['get']>>();
    let toolContext: Context | undefined;
    await ctx.inject(['tools', 'agents'], (scope) => {
      toolContext = scope;
    });
    if (!toolContext) throw Error('Missing tool context');
    const ant = createAccountAntCollab(
      toolContext,
      {
        createScope,
        delegationTool: () => ({
          name: DEntryDelegationToolName,
          description: 'Delegate work to team members.',
          parameters: { type: 'object', additionalProperties: true },
          output: {
            schema: { type: 'object' },
            render: (_args, value) => [
              { type: 'text', text: JSON.stringify(value) },
            ],
          },
          execute: teamExecute,
        }),
      },
      {
        get: (_root, epochId) => records.get(epochId),
        hasEnabled: (_root, except) =>
          [...records].some(([k, v]) => k !== except && v?.enabled),
        available: () => true,
        async ensureAvailable() {},
        isUnconfirmed: () => false,
        async reconcile() {},
        async compareAndSet(_root, epochId, expected, value) {
          expect(records.get(epochId)?.revision ?? 0).toBe(expected);
          records.set(epochId, value);
        },
      },
      {
        signal: lifetime.signal,
        readGrant: async (rootId) => (rootId === id ? activeTeamEpoch : null),
      },
    );

    const subagentTool = defineTool({
      name: 'subagent',
      description: 'Spawn an ordinary native subagent.',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      execute: subagentExecute,
    });
    const memoryTool = defineTool({
      name: 'mcp__allrice__memory_read',
      description: 'Read employee memory.',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      execute: humanExecute,
    });
    ctx.tools.register(subagentTool);
    ctx.tools.register(memoryTool);

    const subagentAuthority = createAccountSubagentAuthority(
      ctx,
      z,
      async (sessionId) => (sessionId === id ? activeSubagentEpoch : null),
    );
    const binding = {
      organizationId: randomUUID(),
      workspaceId: randomUUID(),
      personId: randomUUID(),
      vmId: randomUUID(),
      employeeInstanceId: randomUUID(),
      threadId: randomUUID(),
      nativeWorkspaceId: randomUUID(),
      nativeSessionId: id,
      parentNativeSessionId: null,
      cwd: path,
      preset: {
        employeeRevision: 1,
        employeeVersionId: randomUUID(),
        agentPreset: 'fixture-preset',
      },
    };
    const leaseGeneration = randomUUID();
    const leaseBinding = {
      nativeSessionId: id,
      parentNativeSessionId: null,
      cwd: path,
      preset: binding.preset,
    };
    let leaseController:
      ReadableStreamDefaultController<Uint8Array> | undefined;
    const leaseEncoder = new TextEncoder();
    let leaseOpened = deferred<void>();
    const capture = deferred<boolean>();
    let waitingForColdReturn = false;
    let preparingColdReturn = false;
    let shortRead:
      | {
          status: 503 | 'timeout';
          entered: ReturnType<typeof deferred<void>>;
          reply: ReturnType<typeof deferred<void>>;
        }
      | undefined;
    const toolLeases = createAccountToolLeases({
      generation: leaseGeneration,
      z,
      lifetime: lifetime.signal,
      matches: (agent, frameBinding) =>
        agent.id === frameBinding.nativeSessionId,
      teamChanged(agent) {
        const grant = toolLeases.read(agent, 'team');
        if (!grant) return;
        const mounted = ant.mountGrant(agent);
        if ((mounted?.epoch ?? null) === grant.epoch) return;
        return ant.restoreFromLease(agent, () =>
          toolLeases.read(agent, 'team') === grant ? grant.epoch : undefined,
        );
      },
      async open(_id, signal) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            leaseController = controller;
            signal.addEventListener(
              'abort',
              () => {
                try {
                  controller.close();
                } catch {
                  // Stream already closed.
                }
              },
              { once: true },
            );
            leaseOpened.resolve();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            'content-type': accountToolLeaseContent,
            [accountToolLeaseClock]: '10000',
          },
        });
      },
    });
    const pushLease = async (
      agent: Agent,
      frame: {
        team: string | null;
        subagent: string | null;
        delegationActive: boolean;
        returnSubagent?: string | null;
      },
    ) => {
      await leaseOpened.promise;
      leaseController!.enqueue(
        leaseEncoder.encode(
          JSON.stringify({
            type: 'snapshot',
            generation: leaseGeneration,
            binding: leaseBinding,
            expiresAt: 10_000 + accountToolLeaseMs,
            ...frame,
          }) + '\n',
        ),
      );
      await vi.waitFor(() => {
        expect(toolLeases.read(agent, 'team')).toMatchObject({
          epoch: frame.team,
          blocked: frame.delegationActive,
        });
      });
      await toolLeases.ready(agent, lifetime.signal);
    };

    const prepareTeamModelRequest = installAccountEmployeeToolGuard(ctx, {
      admitted: () => new Map([[memoryTool.name, memoryTool]]),
      delegationDepthOf: (agent) => agent.session.header.delegationDepth ?? 0,
      antCollab: {
        ...ant,
        // The fixture uses the legacy preference store. The production
        // admitted-turn path does not mount from that store during idle.
        async restoreConfiguredTools(agent, signal) {
          if (!preparingColdReturn)
            await ant.restoreConfiguredTools(agent, signal);
        },
      },
      joinContextSections,
      readToolTurn(sessionId) {
        const agent = ctx.agents.get(sessionId as SessionId);
        return agent && delegationFence.blocks(agent) ? 'other' : 'human';
      },
      appendAccountHistory(session, record) {
        appendPluginRecord(session, accountHistoryRecord, record);
      },
      teamReturnHistory: delegationFence.returnHistory,
      readToolLease(agent, kind) {
        return delegationFence.blocks(agent)
          ? undefined
          : toolLeases.read(agent, kind);
      },
      waitForToolLease: async (agent, signal) => {
        if (!preparingColdReturn && !delegationFence.blocks(agent))
          await toolLeases.ready(agent, signal);
      },
      readReturnToolLease(agent, kind) {
        if (!delegationFence.returnHistory(agent)) return;
        if (kind === 'subagent') {
          const projected = toolLeases.read(agent, 'return-subagent');
          if (projected) return projected;
          const live = toolLeases.read(agent, 'subagent');
          return live && !live.blocked ? live : undefined;
        }
        return toolLeases.read(agent, kind);
      },
      waitForReturnToolLease: async (agent, signal) => {
        if (delegationFence.returnHistory(agent)) {
          if (shortRead) throw new AccountToolLeaseUnconfirmedError();
          await toolLeases.ready(agent, signal);
        }
      },
      async readReturnTeamEpoch(agent, signal) {
        const receipt = await readAccountGuestTeamGrantReceipt(
          {
            host: {
              personId: binding.personId,
              organizationId: binding.organizationId,
              vmId: binding.vmId,
              generation: leaseGeneration,
              instanceId: randomUUID(),
              leaseEpoch: 1,
            },
            reverseOrigin: 'http://fixture.invalid',
            egressCapability: 'test',
            secret: 'test',
          },
          lifetime.signal,
          agent.id,
          signal,
          z,
        );
        return receipt?.epoch ?? null;
      },
      subagents: {
        authority: subagentAuthority,
        definitions: new Map([[subagentTool.name, subagentTool]]),
      },
      readCurrent: async () => ({
        binding,
        revoked: lifetime.signal,
      }),
      current: new AsyncLocalStorage(),
      lifetime: lifetime.signal,
    });

    ctx.on(
      'system-prompt/assemble',
      (_assembly, context, next) => {
        if (
          waitingForColdReturn &&
          context.toolStep &&
          context.toolStep.agent === context.agent
        ) {
          waitingForColdReturn = false;
          capture.resolve(
            context.toolStep?.declarations.some(
              ({ name }) => name === DEntryDelegationToolName,
            ) ?? true,
          );
        }
        return next();
      },
      { global: true, prepend: true },
    );

    type ToolCallSpec = { id: ToolCallId; name: string; arguments: string };
    let nextCalls: ToolCallSpec[] | undefined;
    const outboundRequests: GatewayModelInput[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: RequestInit) => {
        if (String(url).endsWith('/v1/account-control')) {
          if (!shortRead) throw Error('Unexpected short return grant read');
          expect(JSON.parse(String(init?.body))).toMatchObject({
            command: 'read-ant-collab-grant',
            args: { id },
          });
          shortRead.entered.resolve();
          if (shortRead.status === 503) {
            await shortRead.reply.promise;
            return new Response(null, { status: 503 });
          }
          const signal = init?.signal;
          if (!signal) throw Error('Missing active grant read deadline');
          return new Promise<Response>((_resolve, reject) => {
            if (signal.aborted) reject(signal.reason);
            else
              signal.addEventListener('abort', () => reject(signal.reason), {
                once: true,
              });
          });
        }
        outboundRequests.push(
          JSON.parse(String(init?.body)) as GatewayModelInput,
        );
        if (nextCalls) {
          const callsToEmit = nextCalls;
          nextCalls = undefined;
          return new Response(
            [
              ...callsToEmit.flatMap((call, index) => [
                { type: 'block-start', index, blockType: 'tool-call' },
                {
                  type: 'tool-call-delta',
                  index,
                  id: call.id,
                  name: call.name,
                  argumentsDelta: call.arguments,
                },
                {
                  type: 'block-end',
                  index,
                  block: { type: 'tool-call', ...call },
                },
              ]),
              { type: 'finish', reason: { kind: 'tool-calls' } },
            ]
              .map((item) => JSON.stringify(item))
              .join('\n') + '\n',
          );
        }
        return new Response(
          [
            { type: 'block-start', index: 0, blockType: 'text' },
            { type: 'text-delta', index: 0, text: 'ok' },
            {
              type: 'block-end',
              index: 0,
              block: { type: 'text', text: 'ok' },
            },
            { type: 'finish', reason: { kind: 'stop' } },
          ]
            .map((item) => JSON.stringify(item))
            .join('\n') + '\n',
        );
      }),
    );
    ctx.llm.registerAdapter(
      ['fixture'],
      new GatewayLlmAdapter('http://fixture.invalid/v1/stream', 'test', {
        provider: 'fixture',
        model: 'model',
        modelInfo: {
          provider: 'fixture',
          id: 'model',
          name: 'Fixture',
          toolUpdate: 'in-history',
        },
        async prepareTeamModelRequest(request) {
          const prepared = await prepareTeamModelRequest?.(request, undefined, {
            tools: true,
          });
          return prepared ?? { request };
        },
        resolveCallReference: async () => 'a'.repeat(43),
      }),
    );

    const setupPersona = (agentCtx: Context) =>
      applyAccountPrompt(agentCtx, {
        employeePersonaGuidance: employeeMemoryPersonaGuidance,
      });
    let owner = await ctx.agents.create({
      sessionId: id,
      agentOptions: { provider: 'fixture', model: 'model' },
      setup: setupPersona,
    });
    try {
      // Restore an enabled Team on a cold root. Hold the grant frame until
      // admission is waiting and observe the first real provider request.
      records.set(teamEpoch, { enabled: true, revision: 1 });
      const first = (async () => {
        await prepareAccountTeamTools(toolLeases, owner.agent, lifetime.signal);
        owner.agent.send(
          createUserMessage({
            content: [{ type: 'text', text: '请委派团队处理任务。' }],
            source: { kind: 'user' },
          }),
          'next-turn',
          true,
        );
        await owner.agent.whenIdle();
      })();
      await leaseOpened.promise;
      expect(ant.mountGrant(owner.agent)).toBeUndefined();
      expect(outboundRequests).toEqual([]);
      await pushLease(owner.agent, {
        team: activeTeamEpoch,
        subagent: activeSubagentEpoch,
        delegationActive: false,
      });
      await first;
      expect(outboundRequests[0]?.tools?.map(({ name }) => name)).toContain(
        DEntryDelegationToolName,
      );
      const afterTurn1Seq = owner.agent.session.seq;
      const headerNames = () =>
        (owner.agent.session.requestHeader()?.tools ?? []).map(
          ({ name }) => name,
        );
      function sendReturn() {
        const returnScope = randomUUID();
        const returnReqId = randomUUID() as SessionRequestId;
        delegationFence.prepare(id, returnScope, returnReqId, {
          teamEpoch,
          runId: randomUUID(),
          preferenceRevision: ant.read(id).revision,
          memberIds: [randomUUID()],
        });
        owner.agent.send(
          createUserMessage({
            content: [{ type: 'text', text: teamReturnInstruction }],
            source: {
              kind: 'user',
              rpcId: returnReqId,
              principal: { kind: 'allrice-d-entry', scopeId: returnScope },
            } as never,
          }),
          'next-turn',
          true,
        );
      }
      const turn1HeaderNames = headerNames();
      expect([...turn1HeaderNames].sort()).toEqual(
        [DEntryDelegationToolName, subagentTool.name, memoryTool.name].sort(),
      );

      if (cold) {
        const prior = owner.agent;
        await ctx.sessions.flush(prior.session);
        toolLeases.retire(prior);
        await ant.restoreFromLease(prior, () => null);
        await owner.dispose();
        expect(ctx.agents.get(id)).toBeUndefined();
        expect(ctx.sessions.get(id)).toBeUndefined();
        leaseOpened = deferred<void>();
        owner = await ctx.agents.resume({
          resumeSessionId: id,
          agentOptions: { provider: 'fixture', model: 'model' },
          setup: setupPersona,
        });
        expect(owner.agent).not.toBe(prior);
        expect(headerNames()).toEqual(turn1HeaderNames);
        expect(ant.mountGrant(owner.agent)).toBeUndefined();
        toolLeases.watch(owner.agent);
        await leaseOpened.promise;
        preparingColdReturn = true;
        for (const status of [503, 'timeout'] as const) {
          const outbound = outboundRequests.length;
          const seq = owner.agent.session.seq;
          shortRead = {
            status,
            entered: deferred<void>(),
            reply: deferred<void>(),
          };
          sendReturn();
          await shortRead.entered.promise;
          expect(outboundRequests).toHaveLength(outbound);
          expect(ant.mountGrant(owner.agent)).toBeUndefined();
          shortRead.reply.resolve();
          await owner.agent.whenIdle();
          expect(
            owner.agent.session
              .snapshotEvents()
              .findLast(({ type }) => type === 'turn/end')?.data,
          ).toMatchObject({
            reason: {
              kind: 'error',
              error: {
                message: new AccountToolLeaseUnconfirmedError().message,
              },
            },
          });
          expect(outboundRequests).toHaveLength(outbound);
          expect(headerNames()).toEqual(turn1HeaderNames);
          expect(
            owner.agent.session
              .snapshotEvents()
              .filter(
                (event) =>
                  event.seq >= seq &&
                  (event.type === 'request/header' ||
                    (event.type === 'developer/message' &&
                      event.data.message.source.kind === 'tool-registry')),
              ),
          ).toEqual([]);
        }
        shortRead = undefined;
        waitingForColdReturn = true;
      }
      const returnLease = {
        team: activeTeamEpoch,
        subagent: null,
        returnSubagent: activeSubagentEpoch,
        delegationActive: true,
      };
      if (!cold) await pushLease(owner.agent, returnLease);
      const beforeReturnRequests = outboundRequests.length;
      const teamCallId = ToolCallId(randomUUID());
      const subagentCallId = ToolCallId(randomUUID());
      const memoryCallId = ToolCallId(randomUUID());
      nextCalls = [
        { id: teamCallId, name: DEntryDelegationToolName, arguments: '{}' },
        { id: subagentCallId, name: subagentTool.name, arguments: '{}' },
        { id: memoryCallId, name: memoryTool.name, arguments: '{}' },
      ];
      sendReturn();
      if (cold) {
        expect(await capture.promise).toBe(false);
        expect(outboundRequests).toHaveLength(beforeReturnRequests);
        expect(ant.mountGrant(owner.agent)).toBeUndefined();
        await pushLease(owner.agent, returnLease);
        preparingColdReturn = false;
      }
      await owner.agent.whenIdle();

      expect(headerNames()).toEqual(turn1HeaderNames);
      const returnRequests = outboundRequests.slice(beforeReturnRequests);
      expect(returnRequests).toHaveLength(2);
      for (const outbound of returnRequests) {
        expect(JSON.stringify(outbound.messages)).toContain(
          employeeMemoryPersonaGuidance,
        );
        expect(JSON.stringify(outbound.messages)).not.toContain(
          'You are an AI agent powered by DeepSeek Harness.',
        );
        const names = (outbound.tools ?? []).map(({ name }) => name);
        for (const tool of turn1HeaderNames) expect(names).not.toContain(tool);
      }

      // Every forbidden tool call during teamReturn must fail at execution guard.
      expect(
        owner.agent.session
          .snapshotEvents()
          .findLast(({ type }) => type === 'turn/end')?.data,
      ).toMatchObject({ reason: { kind: 'completed' } });
      for (const callId of [teamCallId, subagentCallId, memoryCallId]) {
        const resultEvent = owner.agent.session
          .snapshotEvents()
          .find(
            (event) =>
              event.type === 'tool/result' &&
              event.data.message.toolCallId === callId,
          );
        expect(
          resultEvent?.type === 'tool/result' &&
            resultEvent.data.message.isError,
        ).toBe(true);
      }
      expect(teamExecute).not.toHaveBeenCalled();
      expect(subagentExecute).not.toHaveBeenCalled();
      expect(humanExecute).not.toHaveBeenCalled();

      // Turn 3: next human turn (lease returns to delegationActive: false).
      await pushLease(owner.agent, {
        team: activeTeamEpoch,
        subagent: activeSubagentEpoch,
        delegationActive: false,
      });
      owner.agent.send(
        createUserMessage({
          content: [{ type: 'text', text: '收到，继续下一步。' }],
          source: { kind: 'user' },
        }),
        'next-turn',
        true,
      );
      await owner.agent.whenIdle();

      // Zero tool-registry churn events across Turn 1 -> Turn 2 -> Turn 3!
      const churnEvents = owner.agent.session
        .snapshotEvents()
        .filter(
          (event) =>
            event.seq > afterTurn1Seq &&
            event.type === 'developer/message' &&
            event.data.message.source.kind === 'tool-registry',
        );
      expect(churnEvents).toEqual([]);
      const turn3OutboundNames = (outboundRequests.at(-1)?.tools ?? []).map(
        ({ name }) => name,
      );
      expect(turn3OutboundNames).toContain(DEntryDelegationToolName);
      expect(turn3OutboundNames).toContain(subagentTool.name);
      expect(turn3OutboundNames).toContain(memoryTool.name);
      expect(headerNames()).toEqual(turn1HeaderNames);

      // Turn 4: real Team revocation before a teamReturn crops Team immediately.
      const beforeRevokeSeq = owner.agent.session.seq;
      activeTeamEpoch = null;
      await pushLease(owner.agent, {
        team: null,
        subagent: null,
        returnSubagent: activeSubagentEpoch,
        delegationActive: true,
      });
      const revokeScope = randomUUID();
      const revokeReqId = randomUUID() as SessionRequestId;
      delegationFence.prepare(id, revokeScope, revokeReqId, {
        teamEpoch,
        runId: randomUUID(),
        preferenceRevision: ant.read(id).revision,
        memberIds: [randomUUID()],
      });
      owner.agent.send(
        createUserMessage({
          content: [{ type: 'text', text: teamReturnInstruction }],
          source: {
            kind: 'user',
            rpcId: revokeReqId,
            principal: { kind: 'allrice-d-entry', scopeId: revokeScope },
          } as never,
        }),
        'next-turn',
        true,
      );
      await owner.agent.whenIdle();
      const revokeRemovals = owner.agent.session
        .snapshotEvents()
        .filter(
          (event) =>
            event.seq > beforeRevokeSeq &&
            event.type === 'developer/message' &&
            event.data.message.source.kind === 'tool-registry',
        )
        .flatMap((event) =>
          event.type === 'developer/message'
            ? event.data.message.content.filter(
                (block) => block.type === 'tool-removal',
              )
            : [],
        )
        .map((block) => block.toolName);
      expect(revokeRemovals).toContain(DEntryDelegationToolName);
      expect(revokeRemovals).not.toContain(subagentTool.name);
    } finally {
      await owner.dispose();
      await toolLeases.close();
    }
  } finally {
    vi.unstubAllGlobals();
    lifetime.abort();
    await ctx.fiber.dispose();
    await rm(path, { recursive: true, force: true });
  }
}
