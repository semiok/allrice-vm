import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import { Context } from '@deepseek-ai/cordis';
import Llm, {
  createAssistantMessage,
  createUserMessage,
  LlmAdapter,
  ToolCallId,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm';
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session';
import SessionStore, {
  appendPluginRecord,
} from '@deepseek-ai/dsh-session-store';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { defineTool, projectToolSchema } from '@deepseek-ai/dsh-tools';
import { expect, it } from 'vitest';
import { loadFixtureToolRuntime } from '../../../../test/native-tool-call.fixture.js';
import { deferred } from '../../../d-entry/native-entry.fixture.js';
import { accountCapabilities } from '../capability-policy.js';
import { installAccountToolFailureBudget } from '../../account-tool-failure-budget.js';
import { registerAccountMcp } from './registration.js';
import {
  accountMcpCallKey,
  accountMcpDispatchRecord,
  accountMcpOperationId,
  accountMcpResultKey,
  accountMcpScopeHeader,
  accountMcpToolRecord,
  accountMcpUnknownOutcomeCode,
  accountMcpUnknownOutcomeMessage,
  accountMcpUnknownWriteResult,
  accountMcpWire,
  decodeMcpHeader,
} from './wire.js';
import { scanMcpHistory } from './history.js';

it('mounts the production native registration and carries committed parallel calls through a real HTTP response', async () => {
  const native = createRequire(import.meta.url);
  const ctx = new Context();
  const active = new AbortController();
  const task = {
    taskId: randomUUID(),
    claimId: randomUUID(),
    nativeAttemptId: randomUUID(),
  };
  const pin = {
    workspaceId: randomUUID(),
    employeeInstanceId: randomUUID(),
    appKey: 'gmail' as const,
    generation: 1,
  };
  const tool = 'mcp__gmail__search_messages';
  const writeTool = 'mcp__gmail__send_email';
  const unknownReceipt = randomUUID();
  let successfulReceipt: string | undefined;
  const loader = 'mcp__gmail__load_tools';
  const seen: { name: string; callId: string; sequence: number }[] = [];
  let permitted = true;
  let mcpPresent = false;
  let catalogueReads = 0;
  const firstArrived = deferred<void>();
  const releaseFirst = deferred<void>();
  const fixtureId = SessionId('mcp-native-fixture');
  const wire = accountMcpWire(z);
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405, { Allow: 'POST' }).end();
      return;
    }
    try {
      const chunks: Uint8Array[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const { id, method, params } = wire.rpc.parse(
        JSON.parse(Buffer.concat(chunks).toString()),
      );
      const scope = wire.scope.parse(
        decodeMcpHeader(request.headers[accountMcpScopeHeader]),
      );
      expect(scope.id).toBe(fixtureId);
      const send = (result: object) =>
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id, result }));
      if (method === 'allrice/catalog') {
        catalogueReads++;
        return send({
          task,
          services: permitted ? [{ ...pin, writes: ['send_email'] }] : [],
          history: permitted ? (params?.history ?? []) : [],
        });
      }
      if (method === 'server/discover')
        return response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(
            JSON.stringify({
              jsonrpc: '2.0',
              id,
              error: { code: -32601, message: 'Method not found' },
            }),
          );
      if (method === 'initialize')
        return send({
          protocolVersion: params?.protocolVersion,
          serverInfo: { name: 'fixture', version: '1' },
          capabilities: { tools: {} },
        });
      if (method === 'notifications/initialized')
        return response.writeHead(202).end();
      if (method === 'tools/list')
        return send({
          tools: [
            {
              name: 'search_messages',
              description: 'Search the approved mailbox',
              inputSchema: {
                type: 'object',
                properties: { query: { type: 'string' } },
                required: ['query'],
              },
            },
            {
              name: 'send_email',
              description: 'Send an email from the approved mailbox',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        });
      const proof = wire.call.parse(
        z.object({ [accountMcpCallKey]: wire.call }).parse(params?._meta)[
          accountMcpCallKey
        ],
      );
      expect(proof.nativeSessionId).toBe(fixtureId);
      expect(proof.taskId).toBe(task.taskId);
      expect(proof.claimId).toBe(task.claimId);
      if (method === 'allrice/ack') return send({});
      seen.push(proof);
      if (proof.callId === 'unknown-write') {
        expect(proof.name).toBe(writeTool);
        return send({
          isError: true,
          content: [
            { type: 'text', text: '/api/fixture/receipts/' + unknownReceipt },
          ],
          _meta: { [accountMcpResultKey]: { unknown: unknownReceipt } },
        });
      }
      if (proof.callId === 'first') {
        firstArrived.resolve();
        await releaseFirst.promise;
      } else if (proof.callId === 'second') await firstArrived.promise;
      if (proof.callId === 'next-task-write')
        successfulReceipt = accountMcpOperationId(proof);
      return send({
        content: [{ type: 'text', text: 'provider-value-' + proof.callId }],
        _meta: {
          [accountMcpResultKey]: {
            pin,
            ...(proof.callId === 'next-task-write' && {
              acknowledgement: successfulReceipt,
            }),
          },
        },
      });
    } catch {
      response.writeHead(400).end();
    }
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await ctx.plugin(SessionStore).await();
    await loadFixtureToolRuntime(ctx);
    await ctx.plugin(Llm).await();
    await ctx.plugin(AgentRegistry).await();
    await ctx.plugin(AgentLoop, { agents: [] }).await();
    const { agent } = await ctx.agents.create({
      sessionId: fixtureId,
      agentOptions: { provider: 'fixture', model: 'fixture' },
    });
    const mcp = registerAccountMcp({
      ctx,
      z,
      enabled: true,
      lifetime: active.signal,
      config: {
        cliPath: native.resolve('@deepseek-ai/dsh-mcp-client/package.json'),
        host: {
          generation: randomUUID(),
          organizationId: randomUUID(),
          personId: randomUUID(),
          vmId: randomUUID(),
          instanceId: randomUUID(),
          leaseEpoch: 1,
        },
        secret: 'b'.repeat(64),
        egressCapability: 'fixture',
        reverseOrigin:
          'http://127.0.0.1:' + (server.address() as AddressInfo).port,
      },
      async binding() {
        throw Error('fixture does not download files');
      },
      maybeEnabled: () => mcpPresent,
      recordDispatch(session, data) {
        appendPluginRecord(session, accountMcpDispatchRecord, data);
      },
      recordResult(session, data) {
        appendPluginRecord(session, accountMcpToolRecord, data);
      },
    });

    const policy = accountCapabilities(ctx).at(-1)!;
    async function assemble(signal: AbortSignal) {
      return policy.observeTools({
        agent,
        context: { agent, scope: agent, signal },
        human: true,
        retain: false,
        memory: false,
      });
    }
    async function batch(
      step: number,
      values: { id: string; name: string; args: object }[],
      independent = false,
    ) {
      const signal = AbortSignal.timeout(5_000);
      await assemble(signal);
      const calls = values.map(({ id, name, args }) => ({
        type: 'tool-call' as const,
        id: ToolCallId(id),
        name,
        arguments: JSON.stringify(args),
      }));
      agent.session.append('step/start', { turn: 1, step } as Extract<
        SessionEvent,
        { type: 'step/start' }
      >['data']);
      mcp.recordModelAttempt(agent.id, randomUUID(), {
        id: 'fixture-attempt-' + step,
        cursor: agent.session.snapshotEvents().at(-1)!.seq,
        turn: 1,
        step,
      });
      const message = createAssistantMessage({
        source: { provider: 'fixture', model: 'fixture' },
        content: calls,
      });
      agent.session.append(
        'assistant/message',
        { turn: 1, step, message, stream: [] },
        { surfaceOp: 'append' },
      );
      const execute = (selected: typeof calls) =>
        ctx.tools.execute({
          agent,
          signal,
          calls: selected,
          log: { turn: 1, step },
        });
      if (!independent)
        return { execution: await execute(calls), message, signal };

      const first = execute([calls[0]!]);
      const second = execute([calls[1]!]);
      try {
        const completedSecond = await second;
        expect(seen.map(({ callId }) => callId)).toEqual(['first', 'second']);
        expect(
          JSON.stringify(completedSecond.results[0]?.result.content),
        ).toContain('provider-value-second');
        releaseFirst.resolve();
        const completedFirst = await first;
        return {
          execution: {
            results: [...completedFirst.results, ...completedSecond.results],
          },
          message,
          signal,
        };
      } finally {
        releaseFirst.resolve();
        await Promise.allSettled([first, second]);
      }
    }

    await assemble(active.signal);
    expect(catalogueReads).toBe(0);
    mcpPresent = true;
    await assemble(active.signal);
    expect(policy.definition(agent, loader)).toBe(ctx.tools.get(loader, agent));
    expect(policy.definition(agent, tool)).toBeUndefined();
    const loaded = await batch(1, [
      { id: 'loader', name: loader, args: { tools: ['search_messages'] } },
    ]);
    expect(loaded.execution.results[0]?.result.isError).toBe(false);
    const definition = policy.definition(agent, tool);
    expect(definition).toBeDefined();

    const { execution, message, signal } = await batch(
      2,
      [
        { id: 'first', name: tool, args: { query: 'same query' } },
        { id: 'second', name: tool, args: { query: 'same query' } },
      ],
      true,
    );
    expect(policy.definition(agent, tool)).toBe(definition);
    expect(execution.results.map(({ result }) => result.isError)).toEqual([
      false,
      false,
    ]);
    expect(seen.map(({ callId }) => callId).sort()).toEqual([
      'first',
      'second',
    ]);
    expect(new Set(seen.map(({ sequence }) => sequence)).size).toBe(2);
    expect(JSON.stringify(execution.results[0]?.result.content)).toContain(
      'provider-value-first',
    );
    expect(JSON.stringify(execution.results[1]?.result.content)).toContain(
      'provider-value-second',
    );
    const results = agent.session
      .snapshotEvents()
      .flatMap((event) =>
        event.type === 'tool/result' && event.data.step === 2
          ? [event.data.message]
          : [],
      );
    const outbound = {
      sessionId: agent.id,
      provider: 'fixture',
      model: 'fixture',
      messages: [message, ...results],
      signal,
    };
    const current = await mcp.prepareModel(outbound, signal);
    expect(current?.project(outbound).messages).toEqual(outbound.messages);
    const offered = current?.offered({
      ...outbound,
      tools: [projectToolSchema(definition!, true)],
    });
    expect(offered?.map((pin) => wire.pin.parse(pin))).toEqual([pin]);
    const compaction = {
      ...outbound,
      purpose: 'compaction' as const,
      tools: [projectToolSchema(definition!, true)],
      toolHistory: {
        tools: [projectToolSchema(definition!, true)],
        updates: [],
      },
    };
    const auxiliary = await mcp.prepareModel(compaction, signal);
    const projectedCompaction = auxiliary!.project(compaction);
    expect(projectedCompaction.messages).toEqual(outbound.messages);
    expect(projectedCompaction.tools).toEqual([]);
    expect(projectedCompaction.toolHistory).toBeUndefined();
    expect(auxiliary!.offered(projectedCompaction)).toEqual([]);
    expect(auxiliary!.sources(projectedCompaction)).toEqual([pin]);
    await batch(3, [
      { id: 'load-write', name: loader, args: { tools: ['send_email'] } },
    ]);
    const unknown = await batch(4, [
      { id: 'unknown-write', name: writeTool, args: {} },
    ]);
    expect(unknown.execution.results[0]?.result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: accountMcpUnknownOutcomeMessage }],
      error: { info: { code: accountMcpUnknownOutcomeCode } },
    });
    expect(
      seen.filter(({ callId }) => callId === 'unknown-write'),
    ).toHaveLength(1);
    const repeat = await batch(5, [
      { id: 'repeat-unknown-write', name: writeTool, args: {} },
    ]);
    expect(repeat.execution.results[0]?.result).toMatchObject({
      error: { info: { code: accountMcpUnknownOutcomeCode } },
    });
    expect(seen.some(({ callId }) => callId === 'repeat-unknown-write')).toBe(
      false,
    );
    const nextClaim = randomUUID();
    Object.assign(task, {
      taskId: randomUUID(),
      claimId: nextClaim,
      nativeAttemptId: nextClaim,
    });
    const next = await batch(6, [
      { id: 'next-task-write', name: writeTool, args: {} },
    ]);
    expect(next.execution.results[0]?.result.isError).toBe(false);
    expect(
      seen.filter(({ callId }) => callId === 'next-task-write'),
    ).toHaveLength(1);
    if (!successfulReceipt) throw Error('Missing fixture write receipt');
    const nativeWriteResult = agent.session
      .snapshotEvents()
      .find((event) => event.type === 'tool/result' && event.data.step === 6);
    if (nativeWriteResult?.type !== 'tool/result')
      throw Error('Missing native write result');
    const withWrite = {
      ...outbound,
      messages: [next.message, nativeWriteResult.data.message],
      signal: next.signal,
    };
    const writeHistory = await mcp.prepareModel(withWrite, next.signal);
    for (const value of [
      nativeWriteResult.data.message,
      writeHistory?.project(withWrite).messages,
    ]) {
      const text = JSON.stringify(value);
      expect(text).toContain('provider-value-next-task-write');
      expect(text).not.toContain(successfulReceipt);
      expect(text).not.toContain('/receipts/');
    }
    permitted = false;
    await expect(current?.assertCurrent(signal)).rejects.toThrow();
    await assemble(signal);
    expect(policy.definition(agent, loader)).toBeUndefined();
    expect(policy.definition(agent, tool)).toBeUndefined();
    const clipped = await mcp.prepareModel(outbound, signal);
    expect(clipped?.project(outbound).messages).toEqual([]);
    const withOldUpdate = {
      ...outbound,
      toolHistory: {
        tools: [],
        updates: [
          {
            messageId: message.id,
            additions: [
              {
                name: tool,
                description: 'Managed mailbox',
                parameters: {},
              },
            ],
          },
        ],
      },
    };
    const trimmed = await mcp.prepareModel(withOldUpdate, signal);
    expect(trimmed?.project(withOldUpdate).toolHistory).toBeUndefined();
    const loaderResult = agent.session
      .snapshotEvents()
      .find((event) => event.type === 'tool/result' && event.data.step === 1);
    if (loaderResult?.type !== 'tool/result')
      throw Error('Missing native loader result');
    const withLoaderPair = {
      ...withOldUpdate,
      messages: [loaded.message, loaderResult.data.message],
      toolHistory: {
        ...withOldUpdate.toolHistory,
        updates: [
          {
            ...withOldUpdate.toolHistory.updates[0]!,
            messageId: loaded.message.id,
          },
        ],
      },
    };
    const loaderFallback = await mcp.prepareModel(withLoaderPair, signal);
    expect(loaderFallback?.project(withLoaderPair)).toEqual({
      ...outbound,
      messages: withLoaderPair.messages,
    });
  } finally {
    active.abort();
    await ctx.fiber.dispose();
    server.close();
    server.closeAllConnections();
  }
}, 20_000);

it('lets the native loop explain an uncertain MCP write in a completed turn', async () => {
  const ctx = new Context();
  const name = 'mcp__gmail__send_email';
  const reply = '请到邮箱查看这封邮件，如需重发，请在下一条消息中告诉我。';
  let modelCalls = 0;
  let toolCalls = 0;
  class FixtureModel extends LlmAdapter {
    async *stream(request: GenerateOptions): AsyncGenerator<StreamChunk> {
      if (++modelCalls === 1) {
        const id = ToolCallId('uncertain-write');
        yield { type: 'block-start', index: 0, blockType: 'tool-call' };
        yield {
          type: 'tool-call-delta',
          index: 0,
          id,
          name,
          argumentsDelta: '{}',
        };
        yield {
          type: 'block-end',
          index: 0,
          block: { type: 'tool-call', id, name, arguments: '{}' },
        };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
      expect(request.messages).toContainEqual(
        expect.objectContaining({
          role: 'tool',
          toolCallId: 'uncertain-write',
          content: [{ type: 'text', text: accountMcpUnknownOutcomeMessage }],
        }),
      );
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: reply };
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'text', text: reply },
      };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  try {
    await ctx.plugin(SessionStore).await();
    await loadFixtureToolRuntime(ctx);
    await ctx.plugin(Llm).await();
    await ctx.plugin(AgentRegistry).await();
    await ctx.plugin(AgentLoop, {}).await();
    installAccountToolFailureBudget(ctx);
    ctx.tools.register(
      defineTool({
        name,
        description: 'Send the fixture mail',
        parameters: {},
        output: {
          schema: { type: 'string' },
          render: (_args, text) => [{ type: 'text', text }],
        },
        async execute() {
          throw Error('Expected the production-shaped MCP tool result');
        },
      }),
    );
    ctx.on(
      'tools/execute',
      async (exec, next) => {
        if (exec.name !== name) return next();
        toolCalls++;
        return accountMcpUnknownWriteResult();
      },
      { global: true },
    );
    ctx.llm.registerAdapter(['fixture'], new FixtureModel());
    const { agent } = await ctx.agents.create({
      sessionId: SessionId(randomUUID()),
      agentOptions: { provider: 'fixture', model: 'fixture' },
    });
    agent.send(
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: '请发送这封邮件。' }],
      }),
      'next-turn',
      true,
    );
    await agent.whenIdle();
    expect(modelCalls).toBe(2);
    expect(toolCalls).toBe(1);
    const events = agent.session.snapshotEvents();
    const terminal = events.at(-1);
    expect(terminal, JSON.stringify(terminal)).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'completed' } },
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'assistant/message',
        data: expect.objectContaining({
          message: expect.objectContaining({
            content: [{ type: 'text', text: reply }],
          }),
        }),
      }),
    );
  } finally {
    await ctx.fiber.dispose();
  }
}, 20_000);

it('removes derived replies and compacted content with revoked pins, preserving independent input', () => {
  const source = createAssistantMessage({
    source: { provider: 'fixture', model: 'fixture' },
    content: [{ type: 'text', text: 'private paraphrase' }],
  });
  const pin = {
    workspaceId: randomUUID(),
    employeeInstanceId: randomUUID(),
    appKey: 'feishu',
    generation: 2,
    feishuAppId: 'fixture-app',
    feishuRevision: 1,
  };
  const events = [
    { type: 'step/start', seq: 2, data: { turn: 1, step: 1 } },
    {
      type: accountMcpDispatchRecord,
      seq: 3,
      data: { anchor: 2, kind: 'assistant', pins: [pin] },
    },
    {
      type: 'assistant/message',
      seq: 4,
      data: { turn: 1, step: 1, message: source },
    },
    { type: 'compaction/start', seq: 5, data: {} },
    {
      type: accountMcpDispatchRecord,
      seq: 6,
      data: { anchor: 5, kind: 'compaction', pins: [pin] },
    },
    {
      type: 'user/message',
      seq: 7,
      data: { id: 'checkpoint', source: { kind: 'compact-checkpoint' } },
      sourceEventSeqs: [4],
    },
  ] as unknown as SessionEvent[];
  const history = scanMcpHistory(events, z);
  const independent = {
    role: 'user' as const,
    content: [{ type: 'text' as const, text: 'independent input' }],
  };
  const request = {
    provider: 'fixture',
    model: 'fixture',
    messages: [
      source,
      {
        ...independent,
        id: 'checkpoint' as never,
        content: [{ type: 'text' as const, text: 'private summary' }],
      },
      independent,
    ],
  };
  expect(history.project(request, () => false).request.messages).toEqual([
    independent,
  ]);
  const sanitized = events.map((event) =>
    event.seq === 6
      ? { ...event, data: { anchor: 5, kind: 'compaction', pins: [] } }
      : event,
  ) as SessionEvent[];
  expect(
    scanMcpHistory(sanitized, z).project(request, () => false).request.messages,
  ).toEqual([request.messages[1], independent]);
});
