import { realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '../../apps/web/node_modules/playwright-core';
import { check, loopbackOrigin } from './contracts.ts';
import type { Engine, Probe } from './contracts.ts';
import type { ProviderFixture } from './bench-42-provider-fixture.ts';
import type { RuntimeIdentity } from './runtime-identity.ts';

export const repository = fileURLToPath(new URL('../../', import.meta.url));

export type Target = {
  origin: string;
  runId: string;
  personId?: string;
  /** Open the real application entry using only this owner's synthetic login. */
  open(page: Page, signal: AbortSignal): Promise<void>;
};

export type OwnerInput = {
  root: string;
  evidence: string;
  runId: string;
  sha: string;
  databaseUrl?: string;
  /** Use for subprocesses with the canonical Responses endpoint. */
  wire(engine: Engine, runtime: WireRuntime): Promise<NodeJS.ProcessEnv>;
};

type WireRuntime = {
  checkout: string;
  adapterModule: string;
  serviceOrigins: readonly string[];
};

export type Owner = {
  start(input: OwnerInput, signal: AbortSignal): Promise<void>;
  runtime(): {
    checkout: string;
    identity: RuntimeIdentity;
    guest: Record<string, string>;
  };
  target(engine: Engine): Promise<Target>;
  collectGuestTrace(signal: AbortSignal): Promise<string>;
  restart(signal: AbortSignal): Promise<ConfirmRestart>;
  close(signal: AbortSignal): Promise<{ runId: string; released: true }>;
};

export type ConfirmRestart = (
  signal: AbortSignal,
  readyAtMs: number,
) => Promise<Restart>;
export type Restart = {
  target: 'guest-dsh' | 'native-dsh';
  stoppedPid: number;
  startedPid: number;
  elapsedMs: number;
  stoppedJobId?: string;
  startedJobId?: string;
  exitCode?: number;
};

export async function wireEnvironment(
  root: string,
  engine: Engine,
  provider: ProviderFixture,
  probe: Probe,
  { checkout, adapterModule, serviceOrigins }: WireRuntime,
) {
  const source = await realpath(repository);
  const isolatedCheckout =
    dirname(checkout) === dirname(source) &&
    /^b42-[a-zA-Z0-9]{6}$/u.test(basename(checkout));
  check(
    (isolatedCheckout || (engine === 'native-dsh' && checkout === source)) &&
      adapterModule.startsWith(join(checkout, 'node_modules/.pnpm') + '/') &&
      adapterModule.endsWith(
        '/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js',
      ) &&
      (await realpath(adapterModule)) === adapterModule,
    'wire-adapter-outside-candidate',
  );
  const ackModule =
    engine === 'allrice'
      ? join(checkout, 'apps/worker/dist/native-web/account-host/tasks.js')
      : undefined;
  const file = join(root, engine + '-wire.json');
  await writeFile(
    file,
    JSON.stringify({
      engine,
      probe,
      ackModule,
      adapterModule,
      origin: provider.origin,
      serviceOrigins: serviceOrigins.map(loopbackOrigin),
      token: provider.token,
      log: wireLog(root, engine),
    }),
    { flag: 'wx', mode: 0o600 },
  );
  return { ALLRICE_BENCH_WIRE: file, NODE_EXTRA_CA_CERTS: provider.ca };
}

export function wireLog(root: string, engine: Engine) {
  return join(root, engine + '-wire.jsonl');
}
