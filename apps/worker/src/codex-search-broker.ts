import { createObservedDshClient } from './harness/dsh-close-observer.js';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

import { DSH_DISTRIBUTION_CURRENT_VERSION } from './harness/dsh-distribution.js';
import { dshEgressEnvironment } from './harness/dsh-egress-environment.js';
import {
  closeDshClientAfterFailure,
  withDshClient,
} from './harness/dsh-client-cleanup.js';

import {
  activeCodexSubscriptionHome,
  codexSubscriptionHome,
} from './codex-subscription-home.js';

type PinnedSearchSlot = Readonly<{
  slot: 1 | 2;
  model: string;
  assertCurrent?(signal: AbortSignal): Promise<void>;
}>;

function searchEnvironment(root: string, home: string, model: string) {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    LANG: process.env.LANG ?? 'C.UTF-8',
    ...dshEgressEnvironment(),
    DSH_CORDIS_CONFIG: resolve(
      process.env.ALLRICE_DSH_CORDIS_CONFIG ??
        resolve(import.meta.dirname, '../dsh/allrice-restricted.cordis.yml'),
    ),
    DSH_DISTRIBUTION_VERSION: DSH_DISTRIBUTION_CURRENT_VERSION,
    DSH_HOME: home,
    DSH_CREDENTIALS_PATH: resolve(home, '.credentials.yaml'),
    DSH_SESSION_ROOT: resolve(root, 'sessions'),
    DSH_CWD: root,
    DSH_MODEL: model,
    DSH_CODEX_MODEL: model,
    DSH_OPENAI_COMPATIBLE_MODEL: 'allrice-unused',
    OPENAI_COMPATIBLE_BASE_URL: 'https://unused.invalid/v1',
    DSH_REASONING_EFFORT: 'max',
    DSH_MAX_OUTPUT_TOKENS: '256',
    DSH_SYSTEM_PROMPT: 'AllRice Codex hosted search provider.',
  };
}

export async function createCodexProviderClient(
  purpose: 'codex-hosted-search' | 'codex-images' = 'codex-hosted-search',
  ownedSearch?: { selection: PinnedSearchSlot; signal: AbortSignal },
) {
  ownedSearch?.signal.throwIfAborted();
  const executionRoot = resolve(
    process.env.ALLRICE_EXECUTION_ROOT ?? '.local/executions',
    purpose,
  );
  const home = ownedSearch
    ? codexSubscriptionHome(ownedSearch.selection.slot)
    : await activeCodexSubscriptionHome();
  const model =
    ownedSearch?.selection.model ??
    process.env.ALLRICE_DSH_CODEX_MODEL ??
    process.env.ALLRICE_CODEX_MODEL ??
    'gpt-6.1-sol';
  await Promise.all([
    mkdir(executionRoot, { recursive: true, mode: 0o700 }),
    ownedSearch ? undefined : mkdir(home, { recursive: true, mode: 0o700 }),
  ]);
  const client = await createObservedDshClient({
    assertAdmissionOpen: () => ownedSearch?.signal.throwIfAborted(),
    context: {
      kind: 'provider',
      purpose: purpose === 'codex-images' ? 'codex_image' : 'codex_search',
    },
    launch: {
      command: process.execPath,
      args: [
        resolve(import.meta.dirname, '../dsh/allrice-jsonrpc-runtime.mjs'),
      ],
      cwd: executionRoot,
      environment: searchEnvironment(executionRoot, home, model),
      requestTimeoutMs: 310_000,
    },
  });
  const cancelStartup = () => void client.close().catch(() => {});
  ownedSearch?.signal.addEventListener('abort', cancelStartup, { once: true });
  try {
    ownedSearch?.signal.throwIfAborted();
    await client.initialize({
      cwd: executionRoot,
      provider: 'openai-codex',
      model,
      maxTokens: 256,
      expectedVersion: DSH_DISTRIBUTION_CURRENT_VERSION,
    });
    ownedSearch?.signal.throwIfAborted();
    return client;
  } catch (error) {
    return closeDshClientAfterFailure(client, error);
  } finally {
    ownedSearch?.signal.removeEventListener('abort', cancelStartup);
  }
}

export async function searchCodexHostedWeb(
  query: string,
  maxResults = 5,
  signal = new AbortController().signal,
  selection?: PinnedSearchSlot,
) {
  signal.throwIfAborted();
  const client = await createCodexProviderClient(
    'codex-hosted-search',
    selection && { selection, signal },
  );
  return withDshClient(client, async () => {
    await selection?.assertCurrent?.(signal);
    signal.throwIfAborted();
    return client.searchCodexWeb(query, maxResults, signal);
  });
}
