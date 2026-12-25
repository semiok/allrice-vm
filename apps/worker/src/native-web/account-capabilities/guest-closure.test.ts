import { readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { NativeWebModelAdapter } from '../launch.js';
import { setupNativeWebFixture } from '../owner.native.fixture.js';

const install = createRequire(
  new URL(
    '../../../../../packages/dsh-web-composition/package.json',
    import.meta.url,
  ),
);

const roots: string[] = [];
const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  const closed = await Promise.allSettled(
    cleanup
      .splice(0)
      .reverse()
      .map((close) => close()),
  );
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
  for (const result of closed)
    if (result.status === 'rejected') throw result.reason;
});

it(
  'loads the staged rc.2 Guest capabilities on a clean launch and restages them on a retained disk',
  { timeout: 60_000 },
  async () => {
    const cli = join(
      dirname(install.resolve('@deepseek-ai/dsh/package.json')),
      'lib/bin.js',
    );
    const model: NativeWebModelAdapter = {
      origin: 'http://127.0.0.1:9',
      capability: 'q'.repeat(43),
      provider: 'openai-codex',
      model: 'retained-guest-fixture',
      modelInfo: {
        provider: 'openai-codex',
        id: 'retained-guest-fixture',
        name: 'Retained Guest fixture',
        inputModalities: ['text'],
      },
    };
    const first = await setupNativeWebFixture(
      cli,
      roots,
      cleanup,
      undefined,
      {
        accountHost: true,
        accountGoalEnabled: true,
        startupTimeoutMs: 20_000,
      },
      model,
    );
    expect(first.owner.controlReady()).toBe(true);

    const home = first.launch.auth.dshHome;
    const retainedMarker = join(home, 'retained-guest-fixture');
    const moduleDirectory = join(
      home,
      'native-web',
      'account-host',
      'account-capabilities',
    );
    const paths = [
      'guest-control',
      'capability-policy',
      'brand-media/policy',
      'history-projection',
      'mcp/attachment',
      'mcp/call-transport',
      'mcp/history',
      'mcp/registration',
      'mcp/wire',
      'memory-frames',
      'schedule-policy',
      'tool-selection',
      'native-proof',
      'registry',
      'team-history',
      'team-lease',
      'team-lease-wire',
    ].map((module) => join(moduleDirectory, module + '.js'));
    paths.push(join(home, 'native-web', 'model-gateway', 'memory-frames.js'));
    const staged = await Promise.all(
      paths.map((path) => readFile(path, 'utf8')),
    );
    const firstPid = first.child.pid;
    await writeFile(retainedMarker, 'retained');
    await first.owner.close();
    expect(await first.exited).toEqual({ exitCode: 0, timedOut: false });

    // A new Host must stage the current closure even when the old files
    // are already present on disk.
    await Promise.all(
      paths.map((path) =>
        writeFile(path, 'throw Error("stale Guest capability");'),
      ),
    );
    const second = await first.restartRetained(model);
    expect(second.child.pid).not.toBe(firstPid);
    expect(second.launch.auth.dshHome).toBe(home);
    expect(await readFile(retainedMarker, 'utf8')).toBe('retained');
    expect(second.owner.controlReady()).toBe(true);
    expect(
      await Promise.all(paths.map((path) => readFile(path, 'utf8'))),
    ).toEqual(staged);
    await second.owner.close();
    expect(await second.exited).toEqual({ exitCode: 0, timedOut: false });
  },
);
