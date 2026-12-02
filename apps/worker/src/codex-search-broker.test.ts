import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deferred } from '../../../packages/model-gateway/src/gateway.fixture.js';
import { searchCodexHostedWeb } from './codex-search-broker.js';

const broker = vi.hoisted(() => ({
  launch: vi.fn(),
  initialize: vi.fn(),
  search: vi.fn(),
  close: vi.fn(),
  activeHome: vi.fn(),
  slotHome: vi.fn(),
}));
vi.mock('./harness/dsh-close-observer.js', () => ({
  createObservedDshClient: broker.launch,
}));
vi.mock('./codex-subscription-home.js', () => ({
  activeCodexSubscriptionHome: broker.activeHome,
  codexSubscriptionHome: broker.slotHome,
}));

let root: string;
beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(join(tmpdir(), 'allrice-codex-search-'));
  vi.stubEnv('ALLRICE_EXECUTION_ROOT', root);
  broker.slotHome.mockImplementation((slot: number) =>
    join(root, `slot-${slot}`),
  );
  broker.launch.mockResolvedValue({
    initialize: broker.initialize,
    searchCodexWeb: broker.search,
    close: broker.close,
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('starts and joins only the platform slot and model pinned by the caller', async () => {
  const signal = new AbortController().signal;
  await searchCodexHostedWeb('public query', 3, signal, {
    slot: 2,
    model: 'gpt-6.2-sol',
  });
  expect(broker.activeHome).not.toHaveBeenCalled();
  expect(broker.slotHome).toHaveBeenCalledExactlyOnceWith(2);
  expect(broker.launch).toHaveBeenCalledWith(
    expect.objectContaining({
      launch: expect.objectContaining({
        environment: expect.objectContaining({
          DSH_CREDENTIALS_PATH: join(root, 'slot-2', '.credentials.yaml'),
          DSH_CODEX_MODEL: 'gpt-6.2-sol',
        }),
      }),
    }),
  );
  expect(broker.search).toHaveBeenCalledExactlyOnceWith(
    'public query',
    3,
    signal,
  );
  expect(broker.close).toHaveBeenCalledOnce();
});

it('joins a canceled startup without issuing a search in the new slot', async () => {
  const stop = new AbortController();
  const opening = deferred();
  const initialized = deferred();
  broker.initialize.mockImplementation(() => {
    opening.resolve();
    return initialized.promise;
  });
  broker.close.mockImplementation(async () =>
    initialized.reject(Error('broker closed')),
  );
  const pending = searchCodexHostedWeb('public query', 3, stop.signal, {
    slot: 1,
    model: 'gpt-6.2-sol',
  });
  const refused = expect(pending).rejects.toThrow('broker closed');
  await opening.promise;
  stop.abort();
  await refused;
  expect(broker.search).not.toHaveBeenCalled();
  expect(broker.close).toHaveBeenCalled();
});

it('rechecks a pinned subscription after startup before sending the search RPC', async () => {
  const assertCurrent = vi.fn(async () => {
    throw Error('slot replaced');
  });
  await expect(
    searchCodexHostedWeb('public query', 3, new AbortController().signal, {
      slot: 1,
      model: 'gpt-6.2-sol',
      assertCurrent,
    }),
  ).rejects.toThrow('slot replaced');
  expect(assertCurrent).toHaveBeenCalledAfter(broker.initialize);
  expect(broker.search).not.toHaveBeenCalled();
  expect(broker.close).toHaveBeenCalledOnce();
});
