import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import * as database from '@allrice/database';
import { accountRootModelRoutingProof } from '@allrice/model-gateway';
import { beforeEach, expect, it, vi } from 'vitest';
import {
  assertAccountPreparedModelRoute,
  readAccountModelForGuest,
} from './account-model-selection.js';
import type { NativeWebModelAdapter } from './launch.js';

vi.mock('@allrice/database', async (actual) => ({
  ...(await actual<typeof database>()),
  getDatabase: vi.fn(),
  readDEntryAccountModelPool: vi.fn(),
  lockDEntryAccountModelSelection: vi.fn(),
  readDEntryAccountModelSelection: vi.fn(),
  withDatabaseShortRead: vi.fn(),
}));

const {
  readDEntryAccountModelPool,
  readDEntryAccountModelSelection,
  withDatabaseShortRead,
} = database;

const connectionLost = Object.assign(Error('Connection closed'), {
  code: 'CONNECTION_CLOSED',
});
const binding = {
  nativeSessionId: 'root',
  parentNativeSessionId: null,
} as DEntryEmployeeSessionBinding;
const adapter = {
  origin: 'http://localhost',
  capability: 'test',
  provider: 'openai-codex',
  model: 'gpt-6.2-sol',
  modelInfo: {
    provider: 'openai-codex',
    id: 'gpt-6.2-sol',
    name: 'Sol',
  },
  accountModelSelection: { connectionId: 'test-codex' },
} satisfies NativeWebModelAdapter;
type ReadTransaction = Parameters<
  Parameters<typeof withDatabaseShortRead>[1]
>[0];
const tx = {} as ReadTransaction;
const shortRead = vi.mocked(withDatabaseShortRead);

it('compares effective ordinary routes including a scoped pin with the same model name', () => {
  const scoped = { ...adapter, scoped: { rules: [], models: [] } };
  const route = { provider: adapter.provider, model: adapter.model };
  const pinned = {
    ...scoped,
    scoped: {
      rules: [{ ...route, sessionId: binding.nativeSessionId }],
      models: [],
    },
  };
  const picker = accountRootModelRoutingProof(scoped, true);
  expect(accountRootModelRoutingProof(pinned, true)).not.toBe(picker);
  expect(accountRootModelRoutingProof(scoped, false)).not.toBe(picker);
  expect(accountRootModelRoutingProof(pinned, false)).toBe(
    accountRootModelRoutingProof(scoped, false),
  );
  expect(
    accountRootModelRoutingProof(
      {
        ...scoped,
        scoped: {
          rules: [
            { ...route, sessionId: binding.nativeSessionId, scope: 'subagent' },
          ],
          models: [],
        },
      },
      true,
    ),
  ).toBe(picker);
  expect(
    accountRootModelRoutingProof(
      {
        ...pinned,
        scoped: {
          ...pinned.scoped,
          rules: [
            {
              provider: 'other-provider',
              model: route.model,
              sessionId: binding.nativeSessionId,
            },
          ],
        },
      },
      true,
    ),
  ).not.toBe(accountRootModelRoutingProof(pinned, true));
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(readDEntryAccountModelPool).mockResolvedValue([]);
  vi.mocked(readDEntryAccountModelSelection).mockResolvedValue(null);
});

it('does not select a second route when the SQL transaction completion is lost', async () => {
  shortRead.mockImplementationOnce(async (signal, read) => {
    await read(tx, signal);
    throw connectionLost;
  });
  const verify = vi.fn();
  await expect(
    readAccountModelForGuest(
      binding,
      adapter,
      new AbortController().signal,
      verify,
    ),
  ).rejects.toMatchObject({ kind: 'unconfirmed', cause: connectionLost });
  expect(shortRead).toHaveBeenCalledOnce();
  expect(readDEntryAccountModelPool).toHaveBeenCalledOnce();
  expect(readDEntryAccountModelSelection).toHaveBeenCalledOnce();
  expect(verify).not.toHaveBeenCalled();
});

it('preserves an authorization denial when the connection closes during rollback', async () => {
  const denied = Object.assign(Error('Archived thread'), {
    code: 'authorization_denied',
  });
  vi.mocked(readDEntryAccountModelPool).mockRejectedValueOnce(denied);
  shortRead.mockImplementationOnce(async (signal, read) => {
    await expect(read(tx, signal)).rejects.toBe(denied);
    throw connectionLost;
  });
  const verify = vi.fn();
  await expect(
    readAccountModelForGuest(
      binding,
      adapter,
      new AbortController().signal,
      verify,
    ),
  ).rejects.toBe(denied);
  expect(shortRead).toHaveBeenCalledOnce();
  expect(readDEntryAccountModelPool).toHaveBeenCalledOnce();
  expect(verify).not.toHaveBeenCalled();
});

it('rechecks authority before retrying a connection lost before SQL began', async () => {
  shortRead
    .mockRejectedValueOnce(connectionLost)
    .mockImplementationOnce((signal, read) => read(tx, signal));
  const verify = vi.fn(async (signal: AbortSignal) => signal.throwIfAborted());
  await expect(
    readAccountModelForGuest(
      binding,
      adapter,
      new AbortController().signal,
      verify,
    ),
  ).resolves.toBeNull();
  expect(shortRead).toHaveBeenCalledTimes(2);
  expect(verify).toHaveBeenCalledOnce();
  expect(readDEntryAccountModelPool).toHaveBeenCalledOnce();
  expect(readDEntryAccountModelSelection).toHaveBeenCalledOnce();
});

it('rechecks only the prepared model and rejects an updated picker before model dispatch', async () => {
  const selected = {
    provider: 'openai-codex',
    model: 'gpt-6.2-sol',
    reasoningEffort: 'high',
  } as const;
  const route = { selected, connectionId: 'test-codex', pickerRevision: 7 };
  vi.mocked(readDEntryAccountModelSelection).mockResolvedValue({
    ...route,
    revision: 7,
  });
  vi.mocked(readDEntryAccountModelPool).mockResolvedValue([
    {
      ...selected,
      connectionId: route.connectionId,
      explicitPolicy: false,
      efforts: ['high'],
      defaultEffort: 'high',
    },
  ]);
  await expect(
    assertAccountPreparedModelRoute(binding, adapter, tx, route),
  ).resolves.toBeUndefined();
  expect(readDEntryAccountModelPool).toHaveBeenCalledExactlyOnceWith(
    binding,
    tx,
    true,
    undefined,
    selected,
  );

  vi.mocked(readDEntryAccountModelSelection).mockResolvedValue({
    ...route,
    revision: 8,
  });
  await expect(
    assertAccountPreparedModelRoute(binding, adapter, tx, route),
  ).rejects.toMatchObject({ code: 'authorization_denied' });
  expect(readDEntryAccountModelPool).toHaveBeenCalledOnce();
});
