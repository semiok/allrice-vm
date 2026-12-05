import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { check, route } from './contracts.ts';
import { cleanEnv, freePort, launch } from './sandbox.ts';
import { repository } from './owner.ts';
import type { OwnerInput, Target } from './owner.ts';
import { runtimeIdentity } from './runtime-identity.ts';

/** An unusable synthetic OAuth grant lets the native Codex codec run locally. */
export function syntheticCodexCredentials() {
  const payload = Buffer.from(
    JSON.stringify({
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'bench-42-synthetic',
      },
    }),
  ).toString('base64url');
  return {
    version: 1,
    refs: {},
    records: {
      'llm-pi-ai/openai-codex': {
        kind: 'grant',
        payload: {
          type: 'oauth',
          access: 'eyJhbGciOiJub25lIn0.' + payload + '.synthetic',
          refresh: 'unusable-bench-42-refresh',
          expires: 4102444800000,
        },
      },
    },
  };
}

export async function nativeDsh(
  input: OwnerInput,
  signal: AbortSignal,
  checkout = repository,
) {
  const base = await realpath(checkout);
  const host = 'packages/dsh-web-composition';
  const installed = createRequire(join(base, host, 'package.json'));
  const { identity, adapterModule } = await runtimeIdentity(base, host);
  const root = join(input.root, 'native-dsh');
  const home = join(root, 'dsh');
  const profile = join(home, 'profiles/bench-42');
  const workspace = join(root, 'workspace');
  await mkdir(profile, { recursive: true, mode: 0o700 });
  await mkdir(workspace, { mode: 0o700 });
  await mkdir(join(home, 'storages'), { mode: 0o700 });
  await writeFile(
    join(home, 'storages/workspace.json'),
    JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: {
        initialized: true,
        workspaceIds: [],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
      tables: { workspaces: {} },
    }),
  );
  await writeFile(
    join(home, '.credentials.yaml'),
    JSON.stringify(syntheticCodexCredentials()),
    { mode: 0o600 },
  );
  await writeFile(
    join(profile, 'package.json'),
    JSON.stringify({
      private: true,
      name: 'bench-42-native',
      dsh: {
        profile: {
          bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
        },
      },
    }),
  );
  await writeFile(
    join(profile, 'cordis.patch.yml'),
    JSON.stringify([
      { id: 'desktop-product-telemetry', disabled: true },
      { id: 'session-title-llm', disabled: true },
      { id: 'harness-dev-context', disabled: true },
      { id: 'workspace-controller', config: { documentsDirectory: workspace } },
      {
        id: 'agent-default-model',
        config: {
          provider: route.provider,
          model: route.model,
          reasoningEffort: route.effort,
        },
      },
      {
        id: 'llm-pi-ai',
        config: {
          providers: {
            [route.provider]: {
              transport: 'sse',
              reasoning: route.effort,
              models: [
                {
                  id: route.model,
                  contextWindow: 272000,
                  input: ['text', 'image'],
                  reasoningEfforts: { high: 'high' },
                },
              ],
            },
          },
        },
      },
    ]),
  );
  const bin = installed.resolve('@deepseek-ai/dsh/lib/bin.js');
  check(bin.startsWith(base + '/'), 'native-cli-outside-install');
  const port = await freePort();
  const origin = 'http://127.0.0.1:' + port;
  const env = await cleanEnv(root, {
    DSH_HOME: home,
    DSH_AGENTS_HOME: join(root, 'agents'),
    ...(await input.wire('native-dsh', {
      checkout: base,
      adapterModule,
      serviceOrigins: [origin],
    })),
  });
  let generation = 0;
  async function start(active: AbortSignal) {
    const attempt = ++generation;
    const child = await launch(
      process.execPath,
      [
        '--import',
        join(base, 'scripts/bench-42-speed/provider-wire.mjs'),
        bin,
        '--profile',
        'bench-42',
        '--no-open',
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--public-url',
        origin,
      ],
      {
        cwd: workspace,
        env,
        logPath: join(
          root,
          attempt === 1 ? 'native.log' : 'native-' + attempt + '.log',
        ),
      },
    );
    try {
      return await ready(child, active);
    } catch (error) {
      await child.close();
      throw error;
    }
  }
  async function ready(
    child: Awaited<ReturnType<typeof launch>>,
    active: AbortSignal,
  ) {
    const ready = AbortSignal.any([active, AbortSignal.timeout(60_000)]);
    let authUrl: URL | undefined;
    while (!authUrl) {
      ready.throwIfAborted();
      check(child.alive(), 'native-host-exited');
      const log = stripVTControlCharacters(await child.output());
      for (const match of log.matchAll(/http:\/\/[^\s]+/gu)) {
        const url = new URL(match[0]);
        if (url.origin === origin && url.searchParams.has('token'))
          authUrl = url;
      }
      if (!authUrl) await delay(100, undefined, { signal: ready });
    }
    return { child, login: authUrl.href };
  }
  let current = await start(signal);
  const target: Target = {
    origin,
    runId: input.runId,
    async open(page, signal) {
      signal.throwIfAborted();
      await page.goto(current.login, { waitUntil: 'domcontentloaded' });
      const proceed = page.getByRole('button', {
        name: /^(继续|Continue)$/u,
      });
      await proceed
        .waitFor({ state: 'visible', timeout: 4000 })
        .catch(() => {});
      if (await proceed.isVisible()) await proceed.click();
    },
  };
  return {
    target,
    identity,
    close: () => current.child.close(),
    async restart(active: AbortSignal) {
      const stoppedPid = current.child.pid;
      const started = performance.now();
      await current.child.close();
      current = await start(active);
      const startedPid = current.child.pid;
      check(
        stoppedPid && startedPid && startedPid !== stoppedPid,
        'native-restart-unconfirmed',
      );
      const backendElapsedMs = performance.now() - started;
      return async () => ({
        target: 'native-dsh' as const,
        stoppedPid,
        startedPid,
        startedAtMs: started,
        backendElapsedMs,
      });
    },
  };
}
