import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import { Context } from '@deepseek-ai/cordis';
import Llm, { ToolCallId } from '@deepseek-ai/dsh-llm';
import {
  McpClientHost,
  type McpServerInstance,
} from '@deepseek-ai/dsh-mcp-client';
import { SessionId } from '@deepseek-ai/dsh-session';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjection from '@deepseek-ai/dsh-session-projection';
import SessionStore from '@deepseek-ai/dsh-session-store';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import * as NativeTools from '@deepseek-ai/dsh-tool-registry-native';
import ToolRuntime, { projectToolSchema } from '@deepseek-ai/dsh-tools';
import { expect, it } from 'vitest';
import {
  accountMcpCallKey,
  accountMcpScopeHeader,
  mcpArgumentsDigest,
} from '../native-web/account-capabilities/mcp/wire.js';
import { installAccountMcpTransport } from '../native-web/account-capabilities/mcp/call-transport.js';
import { deferred } from '../d-entry/native-entry.fixture.js';
import { executeNativeTool } from '../../test/native-tool-call.fixture.js';

const loader = 'mcp__gmail__load_tools';
const tool = 'mcp__gmail__search_messages';

it('mounts, discovers, executes and disposes stateless MCP independently in two native Agent scopes', async () => {
  const owners = new Map([
    ['Bearer fixture-a', 'employee-a'],
    ['Bearer fixture-b', 'employee-b'],
    ['Bearer fixture-session', 'stateful-agent'],
  ]);
  const trace: { employee: string; method: string }[] = [];
  const calls: { employee: string; id: number; params: unknown }[] = [];
  const bothArrived = deferred<void>();
  let rejectedSession: string | string[] | undefined;
  let rejectStatelessCall = false;
  let nativeTransport:
    ReturnType<typeof installAccountMcpTransport> | undefined;
  const proofHeaders: { employee: string; proof: string | undefined }[] = [];
  const server = createServer(async (request, response) => {
    const employee = owners.get(request.headers.authorization ?? '');
    if (request.url !== '/mcp' || !employee) {
      response.writeHead(403).end();
      return;
    }
    if (employee === 'stateful-agent' && request.method === 'DELETE') {
      response.writeHead(200).end();
      return;
    }
    if (request.method !== 'POST') {
      response.writeHead(405, { Allow: 'POST' }).end();
      return;
    }
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { method, id, params } = JSON.parse(
        Buffer.concat(chunks).toString(),
      );
      trace.push({ employee, method });
      if (method === 'server/discover') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: 'Method not found' },
          }),
        );
        return;
      }
      let result: unknown;
      switch (method) {
        case 'initialize':
          if (employee === 'stateful-agent')
            response.setHeader('Mcp-Session-Id', 'fixture-stateful-session');
          result = {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture-gmail', version: '0' },
          };
          break;
        case 'notifications/initialized':
          response.writeHead(202).end();
          return;
        case 'tools/list':
          result = {
            tools: [
              {
                name: 'search_messages',
                description: `Search mail for ${employee}.\nDetailed search syntax.`,
                inputSchema: {
                  type: 'object',
                  properties: {
                    query: {
                      type: 'string',
                      description: 'Gmail search expression',
                    },
                  },
                  required: ['query'],
                  additionalProperties: false,
                },
              },
            ],
          };
          break;
        case 'tools/call': {
          calls.push({ employee, id, params });
          const proof = params?._meta?.[accountMcpCallKey]?.callId;
          proofHeaders.push({
            employee,
            proof: typeof proof === 'string' ? proof : undefined,
          });
          if (employee === 'stateful-agent') {
            rejectedSession = request.headers['mcp-session-id'];
            response.writeHead(404).end();
            return;
          }
          if (rejectStatelessCall) {
            expect(request.headers['mcp-session-id']).toBeUndefined();
            response.writeHead(404).end();
            return;
          }
          if (calls.length === 2) bothArrived.resolve();
          await bothArrived.promise;
          result = {
            content: [
              {
                type: 'text',
                text: typeof proof === 'string' ? proof : employee,
              },
            ],
          };
          break;
        }
        default:
          response.writeHead(400).end();
          return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    } catch {
      response.writeHead(400).end();
    }
  });

  const ctx = new Context();
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    nativeTransport = installAccountMcpTransport(new URL(url));
    await ctx.plugin(SessionStore).await();
    await ctx.plugin(SessionData).await();
    await ctx.plugin(SessionProjection).await();
    await ctx.plugin(SystemPrompt, {}).await();
    await ctx.plugin(ToolRuntime).await();
    await ctx.plugin(NativeTools).await();
    await ctx.plugin(Llm).await();
    await ctx.plugin(AgentRegistry).await();
    await ctx.plugin(AgentLoop, { agents: [] }).await();

    const dispatch = (
      agent: Agent,
      name: string,
      args: object,
      callId = `${agent.id}-${name}`,
    ) =>
      executeNativeTool(ctx.tools, {
        agent,
        name,
        arguments: args,
        callId: ToolCallId(callId),
        signal: AbortSignal.timeout(4_000),
      });
    async function mount(id: string, authorization: string) {
      let instance!: McpServerInstance;
      const handle = await ctx.agents.create({
        sessionId: SessionId(id),
        agentOptions: { provider: 'fixture', model: 'fixture' },
        async setup(agentCtx) {
          // The host needs its own Fiber below this Agent's scope.
          await agentCtx
            .isolate('mcpClientHost')
            .plugin(async (pluginCtx) => {
              const host = new McpClientHost(pluginCtx);
              instance = host.mount(
                host.validate(
                  {
                    transport: 'streamable-http',
                    serverName: 'gmail',
                    url,
                    headers: {
                      Authorization: authorization,
                      ...(id === 'employee-a' && {
                        [accountMcpScopeHeader]: id,
                      }),
                    },
                    toolLoading: 'on-demand',
                    failOnStartupError: true,
                    startupTimeoutMs: 3_000,
                    toolCallTimeoutMs: 4_000,
                    reconnect: { enabled: false },
                  },
                  [id, 'gmail'],
                ),
              );
              await instance.ready;
            })
            .await();
        },
      });
      return { ...handle, instance, status: await instance.ready };
    }

    const a = await mount('employee-a', 'Bearer fixture-a');
    const b = await mount('employee-b', 'Bearer fixture-b');
    expect(ctx.tools.get(loader)).toBeUndefined();
    for (const [own, other] of [
      [a, b],
      [b, a],
    ] as const) {
      expect(own.status.current()).toMatchObject({ state: 'connected' });
      expect(ctx.tools.getAll(own.agent).map(({ name }) => name)).toEqual([
        loader,
      ]);
      const definition = ctx.tools.get(loader, own.agent)!;
      expect(own.status.registers(definition)).toBe(true);
      expect(other.status.registers(definition)).toBe(false);
      const prompt = await ctx.systemPrompt.assemble({ scope: own.agent });
      const catalog = JSON.stringify(prompt.sections);
      expect(catalog).toContain(
        `search_messages: Search mail for ${own.agent.id}.`,
      );
      expect(catalog).not.toContain(other.agent.id);
      expect(catalog).not.toContain('Detailed search syntax');
      expect(
        trace
          .filter(({ employee }) => employee === own.agent.id)
          .map(({ method }) => method),
      ).toEqual([
        'server/discover',
        'initialize',
        'notifications/initialized',
        'tools/list',
      ]);
    }

    expect(
      (await dispatch(a.agent, loader, { tools: ['search_messages'] })).isError,
    ).toBe(false);
    expect(ctx.tools.get(tool, b.agent)).toBeUndefined();
    expect(
      (await dispatch(b.agent, loader, { tools: ['search_messages'] })).isError,
    ).toBe(false);
    for (const [own, other] of [
      [a, b],
      [b, a],
    ] as const) {
      const definition = ctx.tools.get(tool, own.agent)!;
      expect(own.status.registers(definition)).toBe(true);
      expect(other.status.registers(definition)).toBe(false);
      expect(projectToolSchema(definition, true)).toMatchObject({
        name: tool,
        parameters: {
          required: ['query'],
          properties: {
            query: { type: 'string', description: 'Gmail search expression' },
          },
        },
      });
    }

    const observed: {
      agent: Agent | undefined;
      callId: string;
      token: symbol;
    }[] = [];
    ctx.on('tools/execute', (exec, next) => {
      observed.push({
        agent: exec.agent,
        callId: exec.callId,
        token: exec.token,
      });
      if (exec.agent === a.agent && exec.name === tool) {
        return nativeTransport!.call(
          {
            scope: a.agent.id,
            tool: 'search_messages',
            proof: {
              callId: exec.callId,
              name: exec.name,
              nativeSessionId: a.agent.id,
              nativeAttemptId: 'fixture-attempt',
              taskId: 'fixture-task',
              claimId: 'fixture-claim',
              assistantId: 'fixture-assistant',
              assistantSequence: 2,
              sequence: 3,
              stepSequence: 1,
              modelExecutionId: 'fixture-execution',
              modelAttemptId: 'fixture-model-attempt',
              modelCursor: 1,
              argumentsDigest: mcpArgumentsDigest(exec.arguments),
              turn: 1,
              depth: 0,
              sources: [],
            },
            signal: exec.signal,
            onSend() {},
            receive: async (response) => response,
          },
          next,
        );
      }
      return next();
    });
    const args = { query: 'subject:invoice' };
    const results = await Promise.all([
      dispatch(a.agent, tool, args),
      dispatch(b.agent, tool, args),
    ]);
    for (const [index, owner] of [a, b].entries()) {
      expect(results[index]?.isError).toBe(false);
      expect(JSON.stringify(results[index])).toContain(owner.agent.id);
      const execution = observed.find(({ agent }) => agent === owner.agent);
      expect(execution).toMatchObject({
        callId: `${owner.agent.id}-${tool}`,
        token: expect.any(Symbol),
      });
      expect(
        calls.filter(({ employee }) => employee === owner.agent.id),
      ).toEqual([
        {
          employee: owner.agent.id,
          id: expect.any(Number),
          params: expect.objectContaining({
            name: 'search_messages',
            arguments: args,
          }),
        },
      ]);
    }
    expect(new Set(observed.map(({ token }) => token)).size).toBe(2);
    // The two native transports reuse their RPC IDs. Within one Agent,
    // identical calls still carry and receive their own native proof.
    expect(calls[0]?.id).toBe(calls[1]?.id);
    const parallel = await Promise.all([
      dispatch(a.agent, tool, args, 'same-agent-first'),
      dispatch(a.agent, tool, args, 'same-agent-second'),
    ]);
    expect(JSON.stringify(parallel[0])).toContain('same-agent-first');
    expect(JSON.stringify(parallel[1])).toContain('same-agent-second');
    expect(proofHeaders.slice(-2)).toEqual(
      expect.arrayContaining([
        { employee: a.agent.id, proof: 'same-agent-first' },
        { employee: a.agent.id, proof: 'same-agent-second' },
      ]),
    );
    expect(new Set(observed.map(({ token }) => token)).size).toBe(4);
    await expect(
      fetch(url, {
        method: 'POST',
        headers: {
          [accountMcpScopeHeader]: a.agent.id,
        },
        body: JSON.stringify({
          method: 'tools/call',
          params: {
            name: 'search_messages',
            _meta: { [accountMcpCallKey]: 'forged' },
          },
        }),
      }),
    ).rejects.toThrow('MCP_CALL_UNAVAILABLE');
    expect(proofHeaders).toHaveLength(4);

    const get = await fetch(url, {
      headers: { Authorization: 'Bearer fixture-a' },
    });
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST');
    await get.arrayBuffer();
    const definitionA = ctx.tools.get(tool, a.agent)!;
    const definitionB = ctx.tools.get(tool, b.agent)!;
    expect(await a.instance.dispose()).toMatchObject({ closeConfirmed: true });
    expect(ctx.tools.getAll(a.agent)).toEqual([]);
    expect(a.status.registers(definitionA)).toBe(false);
    expect(ctx.tools.get(tool, b.agent)).toBe(definitionB);
    expect(b.status.registers(definitionB)).toBe(true);
    expect(b.status.current()).toMatchObject({ state: 'connected' });
    expect((await dispatch(b.agent, tool, args)).isError).toBe(false);
    const statelessRejection = trace.length;
    rejectStatelessCall = true;
    expect((await dispatch(b.agent, tool, args)).isError).toBe(true);
    expect(trace.slice(statelessRejection)).toEqual([
      { employee: b.agent.id, method: 'tools/call' },
    ]);
    rejectStatelessCall = false;
    expect(await b.instance.dispose()).toMatchObject({ closeConfirmed: true });
    expect(ctx.tools.getAll(b.agent)).toEqual([]);

    // A server that never issued a session ID cannot exercise DSH's session
    // recovery branch. Isolate that check from the two stateless mounts above.
    const stateful = await mount('stateful-agent', 'Bearer fixture-session');
    expect(
      (await dispatch(stateful.agent, loader, { tools: ['search_messages'] }))
        .isError,
    ).toBe(false);
    const attemptsBeforeRejection = trace.length;
    expect((await dispatch(stateful.agent, tool, args)).isError).toBe(true);
    expect(rejectedSession).toBe('fixture-stateful-session');
    await expect
      .poll(() => stateful.status.current())
      .toMatchObject({
        state: 'failed',
        reason: 'reconnect-disabled',
      });
    expect(await stateful.instance.dispose()).toMatchObject({
      closeConfirmed: true,
    });
    expect(trace.slice(attemptsBeforeRejection)).toEqual([
      { employee: stateful.agent.id, method: 'tools/call' },
    ]);
  } finally {
    bothArrived.resolve();
    await ctx.fiber.dispose();
    nativeTransport?.dispose();
    server.close();
    server.closeAllConnections();
  }
}, 15_000);
