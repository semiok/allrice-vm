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
  const facts = readStoredMcpMetadata(
    messages,
    'cloud_mcp_call',
    events,
    'legacy catalog',
  );
  expect(facts).toMatchObject({
    connectionIds: [connectionId],
    operationIds: [operationId],
  });
  expect(
    projectStoredMcpMetadata(messages, facts, {
      tools: [tool],
      results: [operationId],
    }).messages,
  ).toEqual(messages);
  const revoked = projectStoredMcpMetadata(messages, facts, {
    tools: [],
    results: [],
  });
  expect(revoked.messages).toEqual([
    { ...request, content: [request.content[2]] },
    ordinary,
  ]);
  expect(revoked.withheldOperation).toBe(true);
});
