import { parseArgs } from 'node:util';
import { isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';

export const engines = ['native-dsh', 'allrice'] as const;
export type Engine = (typeof engines)[number];
export type Phase = 'warmup' | 'measure';
export type Case = 'chat-short' | 'chat-normal';
export type Heat = 'warm' | 'cold';

export class BenchError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export function check(value: unknown, code: string): asserts value {
  if (!value) throw new BenchError(code);
}

export function failureCode(error: unknown): string {
  if (error instanceof BenchError) return error.code;
  if (
    error instanceof Error &&
    (error.name === 'TimeoutError' ||
      (error.cause instanceof Error && error.cause.name === 'TimeoutError'))
  )
    return 'timeout';
  if (error instanceof Error && error.name === 'AbortError') return 'aborted';
  return 'unexpected-error';
}

export const route = {
  provider: 'openai-codex',
  model: 'gpt-6.2-sol',
  effort: 'high',
  codec: 'openai-codex-responses',
  transport: 'https-sse',
  upstream: 'https://chatgpt.com/backend-api/codex/responses',
} as const;

export const browserSettings = {
  locale: 'zh-CN',
  timezoneId: 'Asia/Shanghai',
  viewport: { width: 1440, height: 1000 },
  serviceWorkers: 'block' as const,
};

export const idPattern = /^[\w-]{1,160}$/u;
export const tracePattern = /^[0-9a-f]{32}$/u;

export function loopbackOrigin(value: string) {
  const url = new URL(value);
  check(
    (url.protocol === 'http:' || url.protocol === 'https:') &&
      (url.hostname === '127.0.0.1' || url.hostname === 'localhost') &&
      url.port &&
      url.origin === value,
    'isolated-loopback-origin-required',
  );
  return url.origin;
}

function integer(value: string, min: number, max: number) {
  const number = Number(value);
  check(
    /^\d+$/u.test(value) &&
      Number.isSafeInteger(number) &&
      number >= min &&
      number <= max,
    'invalid-numeric-option',
  );
  return number;
}

export function optionsFrom(args: string[]): {
  engine: Engine | 'paired';
  scenario: Case;
  heat: Heat;
  out: string;
  personVmTemplate?: string;
  browser?: string;
  pgBin?: string;
  concurrency: number[];
  seed: number;
  runs: number;
  warmup: number;
  timeoutMs: number;
} {
  const { values } = parseArgs({
    args,
    options: {
      engine: { type: 'string', default: 'paired' },
      case: { type: 'string', default: 'chat-short' },
      heat: { type: 'string', default: 'warm' },
      runs: { type: 'string', default: '3' },
      warmup: { type: 'string', default: '1' },
      concurrency: { type: 'string', default: '1' },
      seed: { type: 'string', default: '42' },
      'timeout-ms': { type: 'string', default: '45000' },
      out: { type: 'string' },
      'person-vm-template': { type: 'string' },
      browser: { type: 'string' },
      'pg-bin': { type: 'string' },
    },
  });
  const { engine, case: scenario, heat, out, browser } = values;
  const personVmTemplate = values['person-vm-template'];
  check(
    engine === 'paired' || engine === 'native-dsh' || engine === 'allrice',
    'invalid-engine',
  );
  check(
    scenario === 'chat-short' || scenario === 'chat-normal',
    'invalid-case',
  );
  check(heat === 'warm' || heat === 'cold', 'invalid-heat');
  check(
    out &&
      [out, personVmTemplate, browser, values['pg-bin']].every(
        (path) => path === undefined || isAbsolute(path),
      ),
    'absolute-path-required',
  );
  const concurrency = values.concurrency
    .split(',')
    .map((value) => integer(value, 1, 8));
  check(
    new Set(concurrency).size === concurrency.length,
    'duplicate-concurrency',
  );
  check(
    engine === 'native-dsh' || (personVmTemplate && values['pg-bin']),
    'person-vm-template-and-pg-bin-required',
  );
  return {
    engine,
    scenario,
    heat,
    out,
    personVmTemplate,
    browser,
    pgBin: values['pg-bin'],
    concurrency,
    seed: integer(values.seed, 0, 2 ** 32 - 1),
    runs: integer(values.runs, 1, 2000),
    warmup: integer(values.warmup, 0, 500),
    timeoutMs: integer(values['timeout-ms'], 1000, 180_000),
  };
}

export type Options = ReturnType<typeof optionsFrom>;

export function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

export type Slot = {
  phase: Phase;
  index: number;
  lane: number;
  trace: string;
};

export function* batches(options: Options) {
  const next = random(options.seed);
  for (const concurrency of options.concurrency) {
    for (const phase of ['warmup', 'measure'] as const) {
      const count = phase === 'warmup' ? options.warmup : options.runs;
      for (let index = 0; index < count; index += concurrency) {
        const width = Math.min(concurrency, count - index);
        const order: readonly Engine[] =
          options.engine !== 'paired'
            ? [options.engine]
            : next() < 0.5
              ? engines
              : [...engines].reverse();
        const slots: Slot[] = Array.from({ length: width }, (_, lane) => ({
          phase,
          index: index + lane,
          lane,
          trace: createHash('sha256')
            .update(
              JSON.stringify([
                options.seed,
                options.scenario,
                concurrency,
                phase,
                index + lane,
              ]),
            )
            .digest('hex')
            .slice(0, 32),
        }));
        yield { concurrency, width, slots, order };
      }
    }
  }
}

export function promptFor(scenario: Case, trace: string) {
  check(tracePattern.test(trace), 'invalid-trace');
  const text =
    scenario === 'chat-short'
      ? '请用简短的一段话说明如何整理一次会议的纪要。'
      : '请用三段话说明如何整理一次会议的纪要，覆盖议题、结论和负责人，并保留需要在下次会议核对的事项。';
  return 'B42-' + trace + ' ' + text;
}
