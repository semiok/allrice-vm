import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  projectStoredMcpMetadata,
  readStoredMcpMetadata,
} from './allrice-mcp-model-history.mjs';

it('joins pruned descriptions and compacted results to native provenance', () => {
  const connectionId = randomUUID();
  const operationId = randomUUID();
  const tool = {
    connectionId,
    name: 'private_entry',
    description: 'Synthetic metadata',
    risk: 'read_only',
    inputSchema: { type: 'object' },
  };
  const call = (id, args, name = 'cloud_mcp_call') => ({
    type: 'tool-call',
    id,
    name,
    arguments: JSON.stringify(args),
  });
  const text = (value) => ({ type: 'text', text: value });
  const request = {
    role: 'assistant',
    id: 'assistant',
    source: { kind: 'model', provider: 'fixture', model: 'fixture' },
    content: [
      call('describe', { action: 'describe', connectionId, tool: tool.name }),
      call('operation', { connectionId, tool: tool.name }),
      call('ordinary', {}, 'ordinary_tool'),
    ],
  };
  const result = (id, value) => ({
    role: 'tool',
    id,
    toolCallId: id,
    content: [text(JSON.stringify(value))],
  });
  const description = result('describe', { tool });
  const execution = result('operation', {
    source: 'remote_mcp',
    operationId,
    output: 'Synthetic remote result',
  });
  const ordinary = result('ordinary', { status: 'unrelated successful call' });
  const pruned = { ...description, content: [text('pruned private_entry')] };
  const checkpoint = {
    role: 'user',
    id: 'summary',
    source: { kind: 'compact-checkpoint', compactionId: 'summary' },
    content: [text('Synthetic summary of protected data')],
  };
  const events = [
    { type: 'assistant/message', seq: 0, data: { message: request } },
    { type: 'tool/result', seq: 1, data: { message: description } },
    { type: 'tool/result', seq: 2, data: { message: execution } },
    {
      type: 'tool/result',
      seq: 3,
      data: { message: pruned },
      sourceEventSeqs: [1],
    },
    {
      type: 'compaction/summary',
      seq: 4,
      data: { compactionId: 'summary', shadowedSeqs: [2, 3] },
    },
  ];
  const messages = [request, pruned, execution, ordinary, checkpoint];
  const facts = readStoredMcpMetadata(messages, 'cloud_mcp_call', events);
  expect(facts).toMatchObject({
    connectionIds: [connectionId],
    operationIds: [operationId],
  });
  expect(
    projectStoredMcpMetadata(messages, facts, {
      enabled: true,
      tools: [tool],
      connections: [],
      results: [operationId],
    }).messages,
  ).toEqual([
    request,
    { ...pruned, content: [text('{"shortened":true}')] },
    execution,
    ordinary,
    checkpoint,
  ]);
  const revoked = projectStoredMcpMetadata(messages, facts, {
    enabled: false,
    tools: [],
    connections: [],
    results: [],
  });
  expect(revoked.messages).toEqual([
    { ...request, content: [request.content[2]] },
    ordinary,
  ]);
  expect(revoked.withheldOperation).toBe(true);
});

const toolName = 'cloud_mcp_call';
const message = (role, id, data) => ({
  role,
  id,
  content: [
    {
      type: 'text',
      text: typeof data === 'string' ? data : JSON.stringify(data),
    },
  ],
  source:
    role === 'user'
      ? { kind: 'user' }
      : { kind: 'model', provider: 'fixture', model: 'fixture' },
});
const call = (id, args) => ({
  ...message('assistant', `call-${id}`, ''),
  content: [
    { type: 'tool-call', id, name: toolName, arguments: JSON.stringify(args) },
  ],
});
const result = (id, data, isError = false) => ({
  ...message('tool', id, data),
  toolCallId: id,
  isError,
});
const event = (seq, message) => ({
  type: message.role === 'tool' ? 'tool/result' : `${message.role}/message`,
  seq,
  data: message.role === 'user' ? message : { message },
});

it('retains confirmed connection answers, no-op approvals, uncertain receipts and corrective errors', () => {
  const id = randomUUID();
  const denied = randomUUID();
  const uncertain = randomUUID();
  const connections = [
    {
      id,
      name: 'Authorized application',
      endpoint: 'https://fixture.example/mcp',
    },
  ];
  const messages = [
    call('question', { action: 'connect', ...connections[0] }),
    result('question', {
      connectionId: id,
      answer: { answers: [{ selected: ['取消连接'] }] },
    }),
    call('denied', { connectionId: id, tool: 'records.append', arguments: {} }),
    result('denied', {
      source: 'remote_mcp',
      operationId: denied,
      status: 'blocked',
      code: 'MCP_APPROVAL_REJECTED',
      output: '',
    }),
    call('unknown', {
      connectionId: id,
      tool: 'records.append',
      arguments: {},
    }),
    result('unknown', {
      source: 'remote_mcp',
      operationId: uncertain,
      status: 'unknown',
      code: 'MCP_UNKNOWN',
      output: '',
    }),
    call('error', {
      connectionId: id,
      tool: 'records.append',
      arguments: { value: false },
    }),
    result('error', 'Error: value must be a string', true),
  ];
  const stored = readStoredMcpMetadata(messages, toolName, []);
  const projected = projectStoredMcpMetadata(messages, stored, {
    enabled: true,
    tools: [],
    connections,
    results: [denied, uncertain],
  });
  expect(projected.messages).toHaveLength(messages.length);
  expect(projected.messages[1].content[0].text).toContain('用户取消本次连接');
  expect(projected.messages.slice(2)).toEqual(messages.slice(2));
  expect(projected.withheldOperation).toBe(false);

  const revoked = projectStoredMcpMetadata(messages, stored, {
    enabled: false,
    tools: [],
    connections: [],
    results: [],
  });
  expect(revoked.messages).toEqual([]);
  expect(revoked.refusedOperation).toBe(true);
  expect(revoked.withheldOperation).toBe(true);
});

it('filters listing and empty status metadata and follows actual dispatch pins across turns and checkpoints', () => {
  const id = randomUUID();
  const connection = {
    id,
    name: 'Revocable service',
    endpoint: 'https://revocable.example/mcp',
  };
  const listing = call('list', { action: 'list' });
  const listed = result('list', { connections: [connection] });
  const status = call('status', { action: 'status', connectionId: id });
  const statusResult = result('status', {
    connection: {
      ...connection,
      tools: [],
      credentialReference: 'private-vault-pointer',
    },
  });
  const reply = message('assistant', 'a1', 'first derived output');
  const next = message('user', 'next', 'please summarize');
  const followup = message('assistant', 'a2', 'second derived output');
  const sanitized = message(
    'assistant',
    'a3',
    'new reply from authorized context',
  );
  const checkpoint = {
    ...message('user', 'summary', 'checkpoint from authorized context'),
    source: { kind: 'compact-checkpoint', compactionId: 'c' },
  };
  const events = [
    event(0, listing),
    event(1, listed),
    event(2, status),
    event(3, statusResult),
    event(4, reply),
    event(5, next),
    event(6, followup),
    { type: 'step/start', seq: 7, data: {} },
    {
      type: 'plugin:allrice/legacy-mcp-dispatch',
      seq: 8,
      ignorable: true,
      data: { kind: 'step', anchor: 7, pins: [] },
    },
    event(9, sanitized),
    { type: 'compaction/start', seq: 10, data: {} },
    {
      type: 'plugin:allrice/legacy-mcp-dispatch',
      seq: 11,
      ignorable: true,
      data: { kind: 'compaction', anchor: 10, pins: [] },
    },
    {
      type: 'compaction/summary',
      seq: 12,
      data: { compactionId: 'c', shadowedSeqs: [4, 6, 9] },
    },
    event(13, checkpoint),
  ];
  const messages = [
    listing,
    listed,
    status,
    statusResult,
    reply,
    next,
    followup,
    sanitized,
    checkpoint,
  ];
  const stored = readStoredMcpMetadata(messages, toolName, events);
  const positive = projectStoredMcpMetadata(messages, stored, {
    enabled: true,
    tools: [],
    connections: [connection],
    results: [],
  });
  expect(positive.messages).toHaveLength(messages.length);
  expect(JSON.stringify(positive.messages)).not.toContain(
    'private-vault-pointer',
  );
  const negative = projectStoredMcpMetadata(messages, stored, {
    enabled: false,
    tools: [],
    connections: [],
    results: [],
  });
  expect(negative.messages).toEqual([next, sanitized, checkpoint]);
});

it.each([
  ['connect', 'disconnected', false],
  ['status', 'disabled', false],
  ['connect', 'disconnected', true],
  ['status', 'disabled', true],
])(
  'keeps a paired %s %s receipt without connection details (legacy=%s)',
  (action, reason, legacy) => {
    const connection = {
      id: randomUUID(),
      name: 'Private connector',
      endpoint: 'https://fixture.example/mcp',
      credentialReference: 'private-vault-reference',
      disconnected: reason === 'disconnected',
      enabled: reason !== 'disabled',
      tools: [],
    };
    const request = call(
      'offline',
      action === 'connect'
        ? { action, name: connection.name, endpoint: connection.endpoint }
        : { action, connectionId: connection.id },
    );
    const stopped = result(
      'offline',
      legacy
        ? { connection, instruction: 'Original stored response' }
        : { connectionUnavailable: reason, instruction: 'Untrusted raw text' },
    );
    const journal = [request, stopped];
    if (legacy)
      journal.push(
        message(
          'assistant',
          'old-reply',
          'Copied endpoint: ' + connection.endpoint,
        ),
      );
    const stored = readStoredMcpMetadata(
      journal,
      toolName,
      journal.map((item, seq) => event(seq, item)),
    );
    expect(stored.connectionIds).toEqual(legacy ? [connection.id] : []);
    const authority = {
      enabled: true,
      tools: [],
      connections: [],
      results: [],
    };
    const { messages } = projectStoredMcpMetadata(journal, stored, authority);
    expect(messages).toHaveLength(2);
    expect(JSON.parse(messages[0].content[0].arguments)).toEqual({ action });
    expect(messages[1].toolCallId).toBe(messages[0].content[0].id);
    expect(JSON.parse(messages[1].content[0].text)).toEqual({
      connectionUnavailable: reason,
      instruction: expect.stringContaining('不得自动重新连接'),
    });
    const wire = JSON.stringify(messages);
    for (const privateValue of [
      connection.id,
      connection.name,
      connection.endpoint,
      connection.credentialReference,
    ])
      expect(wire).not.toContain(privateValue);
    expect(
      projectStoredMcpMetadata(journal, stored, {
        ...authority,
        enabled: false,
      }).messages,
    ).toEqual([]);
  },
);

it.each([
  ['cancelled', { answers: [{ selected: ['取消连接'] }] }, '用户取消本次连接'],
  [
    'confirmed',
    { answers: [{ selected: ['已连接，继续任务'] }] },
    '先使用 action=status',
  ],
  ['pending', { pending: true }, '用户还没确认连接'],
])(
  'keeps a %s login answer attached to its original status call after redaction',
  (_, answer, instruction) => {
    const current = {
      id: randomUUID(),
      name: 'Current connector',
      endpoint: 'https://current.example/mcp',
    };
    const retired = {
      id: randomUUID(),
      name: 'Retired connector',
      endpoint: 'https://retired.example/mcp',
    };
    const listed = call('list-retired', { action: 'list' });
    const listing = result('list-retired', { connections: [retired] });
    const status = call('status-login', {
      action: 'status',
      connectionId: current.id,
    });
    status.content.unshift({ type: 'text', text: retired.endpoint });
    const login = result('status-login', { connectionId: current.id, answer });
    const journal = [listed, listing, status, login];
    const stored = readStoredMcpMetadata(
      journal,
      toolName,
      journal.map((item, seq) => event(seq, item)),
    );
    const { messages } = projectStoredMcpMetadata(journal, stored, {
      enabled: true,
      tools: [],
      connections: [current],
      results: [],
    });
    const projectedCall = messages.find((item) => item.id === status.id);
    const projectedAnswer = messages.find((item) => item.id === login.id);
    expect(projectedCall.content).toHaveLength(1);
    expect(projectedCall.content[0].id).toBe(projectedAnswer.toolCallId);
    expect(JSON.parse(projectedCall.content[0].arguments)).toEqual({
      action: 'status',
      connectionId: current.id,
    });
    expect(JSON.parse(projectedAnswer.content[0].text)).toEqual({
      connectionId: current.id,
      answer,
      instruction: expect.stringContaining(instruction),
    });
    expect(JSON.stringify(messages)).not.toContain(retired.endpoint);
  },
);
