import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { nativeBrokerRoundtrip } from './dsh-native-broker.fixture.js';
import { DshProtocolClient } from './dsh-protocol-client.js';
import { DSH_DISTRIBUTION_CURRENT_VERSION } from './dsh-distribution.js';
import { mcpCatalogInstructions } from './dsh/native-tools.js';
import { nativeRunScope } from './dsh/run-scope.js';

it('P16 MCP uses the pinned native DSH tool channel and rejects invalid connection arguments before Broker', async () => {
  await nativeBrokerRoundtrip({
    canonicalName: 'cloud.mcp.call',
    wireName: 'cloud_mcp_call',
    args: {
      connectionId: randomUUID(),
      tool: 'records.list',
      arguments: { nested: { query: 'synthetic' } },
    },
    invalidArgs: {
      connectionId: 'not-a-uuid',
      tool: 'records.list',
      arguments: {},
    },
  });
}, 45000);

it('removes a stored MCP catalog on cold resume and rechecks the next provider dispatch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'allrice-mcp-model-'));
  const session = `mcp-model-${randomUUID()}`;
  const connectionId = randomUUID();
  const tool = (name: string) => ({
    connectionId,
    name,
    description: `${name} description`,
    inputSchema: { type: 'object', title: `${name} input` },
    risk: 'read_only' as const,
  });
  const oldCatalog = mcpCatalogInstructions(
    [tool('withdrawn_legacy_tool')],
    false,
  );
  const preserved = tool('still_authorized_tool');
  const revokedBetweenCalls = tool('withdrawn_midturn_tool');
  const requests: unknown[] = [];
  const failures: unknown[] = [];
  const clients: DshProtocolClient[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      const callsTool = requests.length === 2;
      if (requests.length > 5)
        throw Error('synthetic provider call budget exceeded');
      const delta = callsTool
        ? {
            tool_calls: [
              {
                index: 0,
                id: 'catalog-check',
                type: 'function',
                function: {
                  name: 'cloud_mcp_call',
                  arguments: JSON.stringify({ action: 'status', connectionId }),
                },
              },
            ],
          }
        : {
            content:
              requests.length === 1
                ? 'Old reply using withdrawn_legacy_tool.'
                : requests.length === 3
                  ? 'Resumed with authorized history.'
                  : 'Resumed.',
          };
      response.setHeader('content-type', 'text/event-stream');
      const send = (value: unknown, finish: string | null) => {
        response.write(
          `data: ${JSON.stringify({
            id: `mcp-model-${requests.length}`,
            model: 'native-contract',
            created: 1,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: value, finish_reason: finish }],
          })}\n\n`,
        );
      };
      send({ role: 'assistant', ...delta }, null);
      send({}, callsTool ? 'tool_calls' : 'stop');
      response.end('data: [DONE]\n\n');
    })().catch((error) => {
      failures.push(error);
      response.statusCode = 500;
      response.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const open = async (
    prompt: string,
    projection: boolean,
    withMcp = projection,
  ) => {
    const client = new DshProtocolClient({
      command: process.execPath,
      args: [
        resolve(import.meta.dirname, '../../dsh/allrice-jsonrpc-runtime.mjs'),
      ],
      cwd: root,
      requestTimeoutMs: 15000,
      environment: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        DSH_CORDIS_CONFIG: resolve(
          import.meta.dirname,
          '../../dsh/allrice-restricted.cordis.yml',
        ),
        DSH_DISTRIBUTION_VERSION: DSH_DISTRIBUTION_CURRENT_VERSION,
        DSH_SESSION_ROOT: join(root, 'sessions'),
        DSH_HOME: root,
        DSH_CREDENTIALS_PATH: join(root, 'credentials.yaml'),
        DSH_CWD: root,
        DSH_OPENAI_COMPATIBLE_MODEL: 'native-contract',
        DSH_SYSTEM_PROMPT: prompt,
        OPENAI_COMPATIBLE_API_KEY: 'synthetic-only',
        OPENAI_COMPATIBLE_BASE_URL: `http://127.0.0.1:${port}/v1`,
      },
    });
    clients.push(client);
    await client.initialize({
      cwd: root,
      provider: 'openai-compatible',
      model: 'native-contract',
      nativeTools: withMcp ? ['cloud.mcp.call'] : [],
      requireRunAdmission: projection,
      requireMcpModelProjection: projection,
      expectedVersion: DSH_DISTRIBUTION_CURRENT_VERSION,
    });
    return client;
  };
  try {
    const legacy = await open(
      `Preserve historical instructions.\n\n${oldCatalog}\n\nPreserve trailing instructions.`,
      false,
    );
    await legacy.prompt(session, 'Preserve historical input.');
    await legacy.wait(session);
    await legacy.close();
    expect(JSON.stringify(requests[0])).toContain(
      'withdrawn_legacy_tool input',
    );

    const resumed = await open('Current ordinary instructions.', true);
    const run = randomUUID();
    const scope = nativeRunScope(resumed, session, run);
    let modelAdmissions = 0;
    let modelCatalogReads = 0;
    resumed.setRequestHandler(async (method, raw) => {
      const params = scope.check(raw);
      if (method === 'allrice/run-authorize') {
        if (params.kind === 'model') modelAdmissions++;
        return { allowed: true };
      }
      if (method === 'allrice/mcp-model-catalog') {
        modelCatalogReads++;
        expect(modelAdmissions).toBe(Math.ceil(modelCatalogReads / 2));
        const current =
          modelCatalogReads <= 2
            ? [preserved, revokedBetweenCalls]
            : [preserved];
        return {
          validUntil: Date.now() + 60_000 + modelCatalogReads * 10_000,
          catalog: mcpCatalogInstructions(current, false),
          tools: current,
          connections: [
            {
              id: connectionId,
              name: 'Fixture',
              endpoint: 'https://app.example.test/mcp',
            },
          ],
          results: [],
        };
      }
      if (method === 'allrice/tool-call')
        return {
          modelContent: JSON.stringify({
            connection: {
              id: connectionId,
              tools: [preserved, revokedBetweenCalls],
            },
            instruction: 'Preserve paired tool result.',
          }),
          summary: 'synthetic only',
        };
      throw Error(`Unexpected test method ${method}`);
    });
    await resumed.recover(session);
    await resumed.beginRun(session, run, undefined, undefined, true);
    await resumed.prompt(session, 'Resume the original conversation.');
    await resumed.wait(session);
    await resumed.prompt(session, 'Follow up on the admitted reply.');
    await resumed.wait(session);
    await resumed.endRun(session);
    await resumed.close();

    const disabled = await open('Current ordinary instructions.', true, false);
    const nextRun = randomUUID();
    const nextScope = nativeRunScope(disabled, session, nextRun);
    disabled.setRequestHandler(async (method, params) => {
      nextScope.check(params);
      expect(method).toBe('allrice/run-authorize');
      return { allowed: true };
    });
    await disabled.recover(session);
    await disabled.beginRun(session, nextRun);
    await disabled.prompt(session, 'Continue with MCP disabled.');
    await disabled.wait(session);
    await disabled.endRun(session);
    await disabled.close();

    expect(failures).toEqual([]);
    expect(requests).toHaveLength(5);
    expect(modelCatalogReads).toBe(6);
    for (const request of requests.slice(1, 4)) {
      const wire = JSON.stringify(request);
      expect(wire).not.toContain('withdrawn_legacy_tool');
      expect(wire).toContain('still_authorized_tool input');
      expect(wire).toContain('Preserve historical instructions.');
      expect(wire).toContain('Preserve trailing instructions.');
      expect(wire).toContain('Preserve historical input.');
    }
    expect(JSON.stringify(requests[1])).toContain(
      'withdrawn_midturn_tool input',
    );
    expect(JSON.stringify(requests[2])).not.toContain('withdrawn_midturn_tool');
    expect(JSON.stringify(requests[2])).toContain(
      'Preserve paired tool result.',
    );
    expect(JSON.stringify(requests[3])).toContain(
      'Resumed with authorized history.',
    );
    expect(JSON.stringify(requests[4])).not.toMatch(
      /withdrawn_legacy_tool|still_authorized_tool|Resumed with authorized history/,
    );
    const disabledTools = (requests[4] as { tools?: unknown }).tools;
    expect(JSON.stringify(disabledTools ?? [])).not.toContain('cloud_mcp_call');
    const journalRoot = join(root, 'sessions');
    const journalFiles = (
      await readdir(journalRoot, { recursive: true })
    ).filter((p) => p.endsWith('.jsonl'));
    const journal = (
      await Promise.all(
        journalFiles.map((p) => readFile(join(journalRoot, p), 'utf8')),
      )
    ).join('\n');
    expect(journal).toContain('withdrawn_legacy_tool');
    expect(journal).toContain('withdrawn_midturn_tool');
    const durableSystem = journal
      .split('\n')
      .filter((line) => line.includes('"type":"system/message"'))
      .join('\n');
    expect(durableSystem).not.toContain('withdrawn_midturn_tool');
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
}, 45000);

it('continues the same native request after provider errors without replaying the completed MCP tool', async () => {
  await nativeBrokerRoundtrip({
    canonicalName: 'cloud.mcp.call',
    wireName: 'cloud_mcp_call',
    args: { connectionId: randomUUID(), tool: 'records.list', arguments: {} },
    invalidArgs: {
      connectionId: 'invalid',
      tool: 'records.list',
      arguments: {},
    },
    retryAfterTool: 2,
  });
}, 45000);

it('advertises exact schema lookup and transports it through the native broker without accepting call arguments', async () => {
  await nativeBrokerRoundtrip({
    canonicalName: 'cloud.mcp.call',
    wireName: 'cloud_mcp_call',
    args: {
      action: 'describe',
      connectionId: randomUUID(),
      tool: 'records.list',
    },
    invalidArgs: {
      action: 'describe',
      connectionId: randomUUID(),
      tool: 'records.list',
      arguments: { private: true },
    },
    inspectSchema: (schema) =>
      expect(JSON.stringify(schema)).toContain('describe'),
  });
}, 45000);
