import {
  MemoryOrdinalOutsideIndexError,
  type RequestContext,
} from '@allrice/contracts';
import { MemoryContextError } from '@allrice/database';
import { expect, it, vi } from 'vitest';
import {
  executeProductionNativeMemoryTool,
  productionNativeMemoryToolDefinitions,
  type ProductionNativeMemorySource,
} from './production-native-memory.js';

type Tools = NonNullable<ProductionNativeMemorySource['tools']>;
const context = {} as RequestContext;
const target = {
  workspaceId: 'workspace',
  employeeInstanceId: 'employee',
  threadId: 'thread',
  nativeRequestRef: 'sealed-call',
};
const signal = new AbortController().signal;
const receipt = {
  operationKey: 'key',
  status: 'applied',
  current: true,
} as const;

it('returns correctable Unicode bounds before invoking the native memory writer', async () => {
  const remember = vi.fn<Tools['remember']>().mockResolvedValue(receipt);
  const tools = { remember, readOrdinal: vi.fn<Tools['readOrdinal']>() };
  const call = (input: unknown) =>
    executeProductionNativeMemoryTool(
      tools,
      'memory_remember',
      context,
      target,
      input,
      signal,
    );
  const schema = productionNativeMemoryToolDefinitions()[1]?.parameters;
  expect((schema as { anyOf?: unknown[] }).anyOf?.[0]).toMatchObject({
    properties: {
      summary: {
        anyOf: [
          { minLength: 1, maxLength: 40 },
          { pattern: expect.any(String) },
        ],
      },
      details: {
        anyOf: [{ type: 'null' }, { maxLength: 2_000 }, { pattern: '^\\s*$' }],
      },
    },
  });
  expect(
    await call({
      action: 'remember',
      summary: '😀'.repeat(41),
      details: '😀'.repeat(2_001),
    }),
  ).toMatchObject({
    outcome: 'rejected',
    code: 'TOOL_INPUT_INVALID',
    text: expect.stringMatching(/summary.*40.*details.*2000/u),
  });
  expect(remember).not.toHaveBeenCalled();
  const corrected = {
    action: 'remember',
    summary: '😀'.repeat(40),
    details: '😀'.repeat(2_000),
  };
  expect(
    await call({ ...corrected, summary: ' ' + corrected.summary + '\n' }),
  ).toEqual({
    outcome: 'result',
    text: JSON.stringify(receipt),
  });
  expect(remember).toHaveBeenCalledExactlyOnceWith(
    context,
    target,
    { ...corrected, memoryClass: 'work_note' },
    signal,
  );
  remember.mockRejectedValueOnce(Error('writer delivery lost'));
  expect(await call(corrected)).toMatchObject({
    outcome: 'unknown',
    text: expect.stringContaining('Do not retry'),
  });
});

it('delivers authorized ordinal and budget corrections while keeping authorization errors opaque', async () => {
  const readOrdinal = vi
    .fn<Tools['readOrdinal']>()
    .mockRejectedValueOnce(new MemoryOrdinalOutsideIndexError())
    .mockRejectedValueOnce(
      new MemoryContextError('MEMORY_CONTEXT_BUDGET_EXHAUSTED'),
    )
    .mockResolvedValueOnce('observed memory')
    .mockRejectedValueOnce(
      new MemoryContextError('MEMORY_CONTEXT_UNAVAILABLE'),
    );
  const tools = { readOrdinal, remember: vi.fn<Tools['remember']>() };
  const read = (number: number) =>
    executeProductionNativeMemoryTool(
      tools,
      'memory_read',
      context,
      target,
      { number },
      signal,
    );
  expect(await read(0)).toMatchObject({
    outcome: 'rejected',
    text: expect.stringContaining('正整数'),
  });
  expect(readOrdinal).not.toHaveBeenCalled();
  expect(await read(101)).toMatchObject({
    outcome: 'rejected',
    code: 'MEMORY_CONTEXT_ORDINAL_OUTSIDE_INDEX',
  });
  expect(await read(1)).toMatchObject({
    outcome: 'rejected',
    code: 'MEMORY_CONTEXT_BUDGET_EXHAUSTED',
  });
  expect(await read(1)).toEqual({ outcome: 'result', text: 'observed memory' });
  await expect(read(2)).rejects.toMatchObject({
    code: 'MEMORY_CONTEXT_UNAVAILABLE',
  });
});
